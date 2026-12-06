import type { CharacterProfile, ContextProfile, SubtitleCue } from '../types.ts';
import type { ResilientProviderRouter } from '../providers/factory.ts';
import { extractJsonPayload } from '../providers/provider-interface.ts';
import type { CacheManager } from '../cache/cache-manager.ts';
import { detectSourceLanguageHeuristic } from './localization.ts';
import { stripSubtitleMarkup } from '../subtitles/validator.ts';

interface RawContextResponse {
  detectedSourceLanguage?: string;
  detectedSourceLanguageName?: string;
  genreTone?: string;
  summary?: string;
  characters?: Array<{
    name?: string;
    aliases?: string[];
    preferredPronounSelf?: string;
    preferredPronounAddress?: string;
    formality?: 'casual' | 'polite' | 'formal' | 'mixed';
    speechStyle?: string;
    relationships?: string;
  }>;
  glossary?: Record<string, string>;
}

/**
 * Selects a balanced representative sample of cues from beginning, middle, and late acts
 * so character names, relationships, and recurring terminology are captured across the full episode/film.
 */
function sampleRepresentativeCues(cues: SubtitleCue[], maxSamples = 65): SubtitleCue[] {
  if (cues.length <= maxSamples) return cues;
  const head = cues.slice(0, 30);
  const midStart = Math.floor(cues.length * 0.45);
  const mid = cues.slice(midStart, midStart + 20);
  const tailStart = Math.max(midStart + 20, cues.length - 15);
  const tail = cues.slice(tailStart);
  return [...head, ...mid, ...tail];
}

export interface ContextBuildResult {
  profile: ContextProfile;
  fromCache: boolean;
  promptTokens: number;
  completionTokens: number;
}

/**
 * Loads or constructs a persistent movie/episode Character & Context Profile.
 * Reuses cached episode profiles across multiple subtitle variants of the same mediaId.
 */
export async function getOrBuildContextProfile(params: {
  mediaId: string;
  cues: SubtitleCue[];
  targetLanguage: string;
  providerRouter: ResilientProviderRouter;
  cache: CacheManager;
  signal?: AbortSignal;
}): Promise<ContextBuildResult> {
  const existing = await params.cache.getContextProfile(params.mediaId);
  if (existing) {
    return {
      profile: existing,
      fromCache: true,
      promptTokens: 0,
      completionTokens: 0,
    };
  }

  const heuristic = detectSourceLanguageHeuristic(params.cues);
  const sampled = sampleRepresentativeCues(params.cues);

  const sampleLines = sampled
    .map((c) => {
      const clean = stripSubtitleMarkup(c.text).replace(/\n/g, ' / ');
      const prefix = c.speaker ? `[${c.speaker}] ` : '';
      return `#${c.index}: ${prefix}${clean}`;
    })
    .join('\n');

  const systemPrompt = `You are a lead subtitle localization analyst preparing a Malaysian Bahasa Melayu localization bible for a film or TV episode.
Analyze the dialogue excerpt and return ONLY a valid JSON object:
{
  "detectedSourceLanguage": "ISO 639-2 code e.g. eng, kor, jpn, zho, ara, spa, fra",
  "detectedSourceLanguageName": "Human-readable language name",
  "genreTone": "Brief genre and emotional tone",
  "summary": "2-sentence narrative/scene context",
  "characters": [
    {
      "name": "Character name",
      "aliases": ["Nickname"],
      "preferredPronounSelf": "aku | saya | patik | beta",
      "preferredPronounAddress": "kau | awak | tuan | puan | abang | kakak",
      "formality": "casual | polite | formal | mixed",
      "speechStyle": "Short description of speech pattern, sarcasm, slang, or authority",
      "relationships": "Key relationships with other speakers"
    }
  ],
  "glossary": {
    "Source term or recurring expression": "Consistent Malaysian Bahasa Melayu equivalent"
  }
}
Keep character entries focused on speakers/names actually evidenced in the dialogue (max 12 characters, max 20 glossary entries). Use strictly Malaysian Bahasa Melayu pronouns (NEVER Indonesian gue/lo).`;

  const userPrompt = `Media ID: ${params.mediaId}
Target language: ${params.targetLanguage}
Heuristic language hint: ${heuristic.name} (${heuristic.code})

Dialogue sample:
${sampleLines}`;

  try {
    const response = await params.providerRouter.complete({
      systemPrompt,
      userPrompt,
      temperature: 0.15,
      maxOutputTokens: 1400,
      jsonMode: true,
      signal: params.signal,
    });

    const parsed = extractJsonPayload<RawContextResponse>(response.text);
    const characters: CharacterProfile[] = (parsed.characters ?? [])
      .filter((c) => c.name && c.name.trim().length > 0)
      .slice(0, 12)
      .map((c) => ({
        name: c.name!.trim(),
        aliases: Array.isArray(c.aliases) ? c.aliases.filter(Boolean).slice(0, 5) : undefined,
        preferredPronounSelf: c.preferredPronounSelf?.trim() || 'saya',
        preferredPronounAddress: c.preferredPronounAddress?.trim() || 'awak',
        formality: c.formality ?? 'mixed',
        speechStyle: c.speechStyle?.trim() || 'Natural conversational Malaysian dialogue',
        relationships: c.relationships?.trim(),
      }));

    const profile: ContextProfile = {
      mediaId: params.mediaId,
      detectedSourceLanguage: (parsed.detectedSourceLanguage || heuristic.code).toLowerCase(),
      detectedSourceLanguageName: parsed.detectedSourceLanguageName || heuristic.name,
      genreTone: parsed.genreTone?.trim() || 'General drama / conversational',
      summary: parsed.summary?.trim() || 'Episodic dialogue localization.',
      characters,
      glossary: parsed.glossary && typeof parsed.glossary === 'object' ? parsed.glossary : {},
      createdAt: new Date().toISOString(),
    };

    await params.cache.putContextProfile(params.mediaId, profile);

    return {
      profile,
      fromCache: false,
      promptTokens: response.promptTokens,
      completionTokens: response.completionTokens,
    };
  } catch {
    // Graceful fallback profile if context extraction fails so translation still succeeds
    const fallbackProfile: ContextProfile = {
      mediaId: params.mediaId,
      detectedSourceLanguage: heuristic.code,
      detectedSourceLanguageName: heuristic.name,
      genreTone: 'Conversational drama',
      summary: 'Context inferred from dialogue chunks.',
      characters: [],
      glossary: {},
      createdAt: new Date().toISOString(),
    };
    return {
      profile: fallbackProfile,
      fromCache: false,
      promptTokens: 0,
      completionTokens: 0,
    };
  }
}
