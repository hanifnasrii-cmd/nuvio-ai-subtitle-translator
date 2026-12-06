import type { ContextProfile, SubtitleCue, SubtitleFormat, TranslationQuality } from '../types.ts';
import type { ResilientProviderRouter } from '../providers/factory.ts';
import { extractJsonPayload } from '../providers/provider-interface.ts';
import { detectIndonesianLeaks, targetLanguageDisplayName } from './localization.ts';
import { stripSubtitleMarkup } from '../subtitles/validator.ts';

export interface ChunkQaFinding {
  cueIndex: number;
  severity: 'hard' | 'soft';
  reason: string;
}

export interface ChunkReviewResult {
  translations: Map<number, string>;
  reviewedByLlm: boolean;
  findings: ChunkQaFinding[];
  promptTokens: number;
  completionTokens: number;
}

const NON_LATIN_SCRIPTS = /[\uAC00-\uD7AF\u3040-\u30FF\u4E00-\u9FFF\u0600-\u06FF\u0E00-\u0E7F\u0900-\u097F\u0400-\u04FF]/;

/**
 * Deterministic fast QA scan executed on every translated chunk before deciding
 * whether a second-pass LLM localization review is needed.
 */
export function auditTranslatedChunk(
  sourceCues: SubtitleCue[],
  translatedMap: Map<number, string>,
  format: SubtitleFormat,
  targetLanguage: string,
): ChunkQaFinding[] {
  const findings: ChunkQaFinding[] = [];
  const isMalay = /^(msa|may|ms|ms-my)$/i.test(targetLanguage);

  for (const src of sourceCues) {
    const srcClean = stripSubtitleMarkup(src.text).trim();
    const translated = translatedMap.get(src.index);

    if (translated === undefined) {
      findings.push({
        cueIndex: src.index,
        severity: 'hard',
        reason: 'Missing cue translation',
      });
      continue;
    }

    const tgtClean = stripSubtitleMarkup(translated).trim();
    if (srcClean.length > 0 && tgtClean.length === 0) {
      findings.push({
        cueIndex: src.index,
        severity: 'hard',
        reason: 'Empty translated text',
      });
      continue;
    }

    // Check for untranslated non-Latin scripts leaking into Malay output
    if (isMalay && NON_LATIN_SCRIPTS.test(tgtClean)) {
      findings.push({
        cueIndex: src.index,
        severity: 'hard',
        reason: 'Untranslated non-Latin script remained in Malay subtitle',
      });
    }

    // Check for long verbatim untranslated English/European sentences (ignoring short proper nouns/numbers)
    if (
      isMalay &&
      srcClean.length >= 24 &&
      srcClean.toLowerCase() === tgtClean.toLowerCase() &&
      /[a-zA-Z]{4,}\s+[a-zA-Z]{4,}/.test(srcClean)
    ) {
      findings.push({
        cueIndex: src.index,
        severity: 'hard',
        reason: 'Cue appears untranslated (identical to source text)',
      });
    }

    // Check ASS/SSA override tag balance
    if (format === 'ass' || format === 'ssa') {
      const open = (translated.match(/\{/g) ?? []).length;
      const close = (translated.match(/\}/g) ?? []).length;
      if (open !== close) {
        findings.push({
          cueIndex: src.index,
          severity: 'hard',
          reason: 'Unbalanced ASS override braces',
        });
      }
    }
  }

  // Malaysian anti-Indonesian lexical guard
  if (isMalay) {
    const pairs = sourceCues.map((c) => ({
      index: c.index,
      text: translatedMap.get(c.index) ?? '',
    }));
    const indonesianLeaks = detectIndonesianLeaks(pairs);
    for (const leak of indonesianLeaks) {
      findings.push({
        cueIndex: leak.cueIndex,
        severity: 'soft',
        reason: `Indonesian term "${leak.term}" detected (use Malaysian "${leak.suggestion}")`,
      });
    }
  }

  return findings;
}

interface ReviewLlmOutput {
  translations?: Array<{ id?: number | string; text?: string }>;
}

/**
 * Second-pass localization review.
 * - `premium`: always runs full editorial polish pass
 * - `balanced`: runs second pass whenever hard or soft QA findings exist
 * - `fast`: runs second pass only when hard failures (missing/empty/untranslated/broken tags) occur
 */
export async function reviewTranslatedChunk(params: {
  sourceCues: SubtitleCue[];
  draftTranslations: Map<number, string>;
  profile: ContextProfile;
  format: SubtitleFormat;
  targetLanguage: string;
  quality: TranslationQuality;
  providerRouter: ResilientProviderRouter;
  signal?: AbortSignal;
}): Promise<ChunkReviewResult> {
  const findings = auditTranslatedChunk(
    params.sourceCues,
    params.draftTranslations,
    params.format,
    params.targetLanguage,
  );

  const hasHard = findings.some((f) => f.severity === 'hard');
  const hasSoft = findings.some((f) => f.severity === 'soft');

  const shouldRunSecondPass =
    params.quality === 'premium' ||
    (params.quality === 'balanced' && (hasHard || hasSoft)) ||
    (params.quality === 'fast' && hasHard);

  if (!shouldRunSecondPass) {
    return {
      translations: params.draftTranslations,
      reviewedByLlm: false,
      findings,
      promptTokens: 0,
      completionTokens: 0,
    };
  }

  const systemPrompt = `You are a senior Malaysian Bahasa Melayu subtitle QA editor performing a second-pass quality review.
Target language: ${targetLanguageDisplayName(params.targetLanguage)}.

Review the draft translations against the source lines and fix:
1. Meaning inaccuracies, missed sarcasm/idioms, or awkward literal phrasing.
2. Any Indonesian vocabulary or grammar — replace strictly with natural Malaysian Bahasa Melayu.
3. Missing dialogue, untranslated text, or empty cues.
4. Character name, pronoun (aku/kau vs saya/awak vs tuan/puan), and formality inconsistencies.
5. Broken punctuation, line breaks, or subtitle markup tags (${params.format.toUpperCase()}).

Return ONLY valid JSON:
{"translations":[{"id":<exact integer cue index>,"text":"<final polished subtitle text>"}]}
Include EVERY cue id from the input list without merging or skipping any cue.`;

  const items = params.sourceCues.map((src) => ({
    id: src.index,
    speaker: src.speaker || undefined,
    source: src.text,
    draft: params.draftTranslations.get(src.index) ?? '',
  }));

  const userPrompt = JSON.stringify({
    contextTone: params.profile.genreTone,
    characters: params.profile.characters.map((c) => ({
      name: c.name,
      self: c.preferredPronounSelf,
      address: c.preferredPronounAddress,
      formality: c.formality,
    })),
    flaggedIssues: findings,
    cues: items,
  });

  try {
    const response = await params.providerRouter.complete({
      systemPrompt,
      userPrompt,
      temperature: 0.15,
      maxOutputTokens: Math.min(8192, Math.max(1500, params.sourceCues.length * 110)),
      jsonMode: true,
      signal: params.signal,
    });

    const parsed = extractJsonPayload<ReviewLlmOutput>(response.text);
    const merged = new Map(params.draftTranslations);

    for (const item of parsed.translations ?? []) {
      const id = Number(item.id);
      if (Number.isInteger(id) && typeof item.text === 'string' && item.text.trim().length > 0) {
        merged.set(id, item.text);
      }
    }

    return {
      translations: merged,
      reviewedByLlm: true,
      findings,
      promptTokens: response.promptTokens,
      completionTokens: response.completionTokens,
    };
  } catch {
    // If QA review fails transiently, return draft translations if no hard errors remain
    if (!hasHard) {
      return {
        translations: params.draftTranslations,
        reviewedByLlm: false,
        findings,
        promptTokens: 0,
        completionTokens: 0,
      };
    }
    throw new Error('Second-pass QA review failed while resolving untranslated or missing cues');
  }
}
