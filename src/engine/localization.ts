import type { ContextProfile, SubtitleCue, SubtitleFormat } from '../types.ts';
import { stripSubtitleMarkup } from '../subtitles/validator.ts';

/**
 * Incrementing PROMPT_VERSION automatically invalidates older cached translations
 * whenever Malaysian localization instructions or output contracts evolve.
 */
export const PROMPT_VERSION = 'my-loc-v2.0';

export interface IndonesianLeakMatch {
  cueIndex: number;
  term: string;
  suggestion: string;
}

/**
 * High-precision detector for Indonesian colloquialisms / lexical items that must NOT
 * appear in Malaysian Bahasa Melayu subtitles.
 */
export const INDONESIAN_LEXICON_GUARDS: Array<{ pattern: RegExp; term: string; suggestion: string }> = [
  { pattern: /\b(nggak|enggak|gak)\b/i, term: 'nggak/gak', suggestion: 'tak / tidak' },
  { pattern: /\bbanget\b/i, term: 'banget', suggestion: 'sangat / betul' },
  { pattern: /\b(kayak|kayaknya)\b/i, term: 'kayak/kayaknya', suggestion: 'macam / rasanya' },
  { pattern: /\bgimana\b/i, term: 'gimana', suggestion: 'macam mana / bagaimana' },
  { pattern: /\b(gue|gw|gua)\b/i, term: 'gue/gua', suggestion: 'aku / saya' },
  { pattern: /\b(elo|elu|loe)\b/i, term: 'elo/loe', suggestion: 'kau / awak' },
  { pattern: /\bngomong(in|nya)?\b/i, term: 'ngomong', suggestion: 'cakap / berbual' },
  { pattern: /\bbikin\b/i, term: 'bikin', suggestion: 'buat' },
  { pattern: /\brumah sakit\b/i, term: 'rumah sakit', suggestion: 'hospital' },
  { pattern: /\bkantor\b/i, term: 'kantor', suggestion: 'pejabat' },
  { pattern: /\bmobil\b/i, term: 'mobil', suggestion: 'kereta' },
  { pattern: /\budah\b/i, term: 'udah', suggestion: 'dah / sudah' },
  { pattern: /\bdoang\b/i, term: 'doang', suggestion: 'je / sahaja' },
  { pattern: /\bbeneran\b/i, term: 'beneran', suggestion: 'betul-betul / serius ke' },
  { pattern: /\bcowok\b/i, term: 'cowok', suggestion: 'lelaki / teman lelaki' },
  { pattern: /\bcewek\b/i, term: 'cewek', suggestion: 'perempuan / teman wanita' },
  { pattern: /\bngapain\b/i, term: 'ngapain', suggestion: 'buat apa' },
  { pattern: /\bkok\b/i, term: 'kok', suggestion: 'kenapa / pula' },
  { pattern: /\bsih\b/i, term: 'sih', suggestion: 'ni / lah / pun' },
  { pattern: /\bdong\b/i, term: 'dong', suggestion: 'lah' },
  { pattern: /\bdeh\b/i, term: 'deh', suggestion: 'lah / sajalah' },
  { pattern: /\bkanapa\b/i, term: 'kanapa', suggestion: 'kenapa' },
  { pattern: /\bcuman\b/i, term: 'cuman', suggestion: 'cuma' },
  { pattern: /\bkalian\b/i, term: 'kalian', suggestion: 'korang / kamu semua' },
  { pattern: /\bpakai celana\b/i, term: 'celana', suggestion: 'seluar' },
  { pattern: /\bpolisi\b/i, term: 'polisi', suggestion: 'polis' },
  { pattern: /\btelepon\b/i, term: 'telepon', suggestion: 'telefon' },
  { pattern: /\bapartemen\b/i, term: 'apartemen', suggestion: 'pangsapuri / apartmen' },
];

export function detectIndonesianLeaks(cues: Array<{ index: number; text: string }>): IndonesianLeakMatch[] {
  const matches: IndonesianLeakMatch[] = [];
  for (const cue of cues) {
    const clean = stripSubtitleMarkup(cue.text);
    for (const guard of INDONESIAN_LEXICON_GUARDS) {
      if (guard.pattern.test(clean)) {
        matches.push({
          cueIndex: cue.index,
          term: guard.term,
          suggestion: guard.suggestion,
        });
      }
    }
  }
  return matches;
}

/**
 * Fast, deterministic source-language heuristic from subtitle cues.
 * Handles script-distinct languages immediately and common Latin languages via stopword frequency.
 */
export function detectSourceLanguageHeuristic(cues: SubtitleCue[]): { code: string; name: string } {
  const sample = cues
    .slice(0, 60)
    .map((c) => stripSubtitleMarkup(c.text))
    .join(' ');

  if (!sample.trim()) return { code: 'und', name: 'Unknown' };

  const count = (re: RegExp) => (sample.match(re) ?? []).length;

  const hangul = count(/[\uAC00-\uD7AF\u1100-\u11FF]/g);
  const kana = count(/[\u3040-\u309F\u30A0-\u30FF]/g);
  const cjk = count(/[\u4E00-\u9FFF]/g);
  const arabic = count(/[\u0600-\u06FF]/g);
  const thai = count(/[\u0E00-\u0E7F]/g);
  const devanagari = count(/[\u0900-\u097F]/g);
  const cyrillic = count(/[\u0400-\u04FF]/g);

  if (hangul >= 8) return { code: 'kor', name: 'Korean' };
  if (kana >= 6) return { code: 'jpn', name: 'Japanese' };
  if (cjk >= 8 && kana < 4) return { code: 'zho', name: 'Chinese' };
  if (arabic >= 8) return { code: 'ara', name: 'Arabic' };
  if (thai >= 8) return { code: 'tha', name: 'Thai' };
  if (devanagari >= 8) return { code: 'hin', name: 'Hindi' };
  if (cyrillic >= 8) return { code: 'rus', name: 'Russian' };

  const lower = ` ${sample.toLowerCase()} `;
  const scoreWords = (words: string[]) =>
    words.reduce((acc, w) => acc + (lower.match(new RegExp(`\\b${w}\\b`, 'g'))?.length ?? 0), 0);

  const scores: Array<{ code: string; name: string; score: number }> = [
    { code: 'eng', name: 'English', score: scoreWords(['the', 'you', 'and', 'that', 'have', 'what', 'this', 'with', 'not', 'are', 'was', 'for', 'just']) },
    { code: 'spa', name: 'Spanish', score: scoreWords(['que', 'los', 'las', 'por', 'para', 'una', 'con', 'pero', 'como', 'estoy', 'esta', 'eso', 'gracias']) + count(/[¿¡ñ]/g) * 3 },
    { code: 'fra', name: 'French', score: scoreWords(['les', 'des', 'est', 'une', 'que', 'pas', 'pour', 'dans', 'vous', 'nous', 'mais', 'avec', 'suis']) + count(/[çœéèêà]/g) * 2 },
    { code: 'deu', name: 'German', score: scoreWords(['der', 'die', 'das', 'und', 'nicht', 'ich', 'ist', 'sie', 'ein', 'wir', 'aber', 'was']) + count(/[äöüß]/g) * 3 },
    { code: 'ita', name: 'Italian', score: scoreWords(['che', 'non', 'per', 'una', 'sono', 'con', 'questo', 'anche', 'come', 'tutto', 'cosa']) },
    { code: 'por', name: 'Portuguese', score: scoreWords(['que', 'não', 'uma', 'para', 'com', 'você', 'isso', 'está', 'mas', 'como']) + count(/[ãõç]/g) * 3 },
    { code: 'tur', name: 'Turkish', score: scoreWords(['bir', 'ben', 'sen', 'ama', 'için', 'değil', 'evet', 'hayır', 'ne', 'bu']) + count(/[ğışçöü]/g) * 2 },
  ];

  scores.sort((a, b) => b.score - a.score);
  if (scores[0] && scores[0].score >= 3) {
    return { code: scores[0].code, name: scores[0].name };
  }

  return { code: 'eng', name: 'English' };
}

export function targetLanguageDisplayName(code: string): string {
  const clean = code.trim().toLowerCase();
  if (clean === 'msa' || clean === 'may' || clean === 'ms' || clean === 'ms-my') {
    return 'Bahasa Melayu (Malaysia)';
  }
  return code;
}

export function buildLocalizationSystemPrompt(
  targetLanguage: string,
  format: SubtitleFormat,
  profile: ContextProfile,
): string {
  const isMalay = /^(msa|may|ms|ms-my)$/i.test(targetLanguage);

  const characterSection =
    profile.characters.length > 0
      ? profile.characters
          .map(
            (c) =>
              `- ${c.name}${c.aliases?.length ? ` (aliases: ${c.aliases.join(', ')})` : ''}: self="${c.preferredPronounSelf}", address="${c.preferredPronounAddress}", formality=${c.formality}, style="${c.speechStyle}"${c.relationships ? `, relationships="${c.relationships}"` : ''}`,
          )
          .join('\n')
      : '- Infer consistent Malaysian pronouns and speech registers from character relationships in context.';

  const glossaryEntries = Object.entries(profile.glossary);
  const glossarySection =
    glossaryEntries.length > 0
      ? glossaryEntries.map(([src, dst]) => `- "${src}" -> "${dst}"`).join('\n')
      : '- Keep proper nouns consistent across all cues.';

  const formatRules =
    format === 'ass' || format === 'ssa'
      ? `FORMAT RULES (ASS/SSA):
- Preserve ALL ASS override tags in curly braces exactly (e.g., {\\an8}, {\\i1}, {\\i0}, {\\pos(x,y)}, {\\c&H...&}).
- Preserve explicit line breaks \\N where natural. Never insert raw newlines inside ASS text.`
      : format === 'vtt'
        ? `FORMAT RULES (WebVTT):
- Preserve WebVTT inline tags (<v Speaker>, <i>, <b>, <c.color>) cleanly.
- Preserve line breaks for two-speaker dialogue (e.g., "- Line 1\\n- Line 2").`
        : `FORMAT RULES (SRT):
- Preserve inline styling tags (<i>, <b>, <font ...>) and speaker dashes (- ) accurately.
- Keep subtitle lines concise and readable (normally 1-2 lines per cue).`;

  const malayRules = isMalay
    ? `MALAYSIAN BAHASA MELAYU LOCALIZATION RULES (STRICT):
1. Write natural, idiomatic **Bahasa Melayu (Malaysia)** as used in Netflix Malaysia / Astro / Malaysian theatrical subtitles — NEVER robotic word-for-word machine translation.
2. STRICTLY FORBIDDEN INDONESIAN VOCABULARY & GRAMMAR: NEVER use "nggak/gak", "banget", "kayak/kayaknya", "gimana", "gue/lo/elu", "ngomong", "bikin", "rumah sakit", "kantor", "mobil", "udah", "doang", "beneran", "cowok/cewek", "ngapain", "sih", "dong", "deh", "kok", "kalian", "polisi", "telepon", "apartemen". Use natural Malaysian equivalents ("tak/tidak", "sangat/betul", "macam/rasanya", "macam mana", "aku/kau" or "saya/awak", "cakap", "buat", "hospital", "pejabat", "kereta", "dah/sudah", "je/sahaja", "betul ke", "lelaki/perempuan", "buat apa", "korang/kamu semua", "polis", "telefon", "apartmen").
3. PRONOUNS & HIERARCHY:
   - Close friends / peers / rivals / heated arguments: "aku / kau" (or "aku / engkau").
   - Polite acquaintances / romantic leads / coworkers: "saya / awak".
   - Formal / superiors / elders / officers / strangers of higher status: "saya / tuan / puan / encik / cik", "pak cik / mak cik", "abang / kakak / adik".
   - Maintain strict character pronoun consistency using the Character Profile below. Never randomly flip a character from "aku/kau" to "saya/anda" mid-scene without a narrative reason.
4. SUBTEXT, IDIOMS, SLANG, HUMOR & EMOTION:
   - Translate intent, sarcasm, threats, insults, jokes, and cultural idioms into equivalent Malaysian expressions that carry the same emotional punch.
   - Use subtle natural spoken Malaysian rhythm ("dah", "tak", "nak", "ni", "tu", "ke", "kan", "lah") where spoken dialogue calls for it, without making formal scenes overly slangy.
5. SOUND EFFECTS & SPEAKER LABELS:
   - Translate meaningful sound cues cleanly in brackets/parentheses (e.g., "[music swells]" -> "[muzik memuncak]", "(sighs)" -> "(mengeluh)").
   - Keep speaker dashes ("- ") intact when two speakers share one cue.`
    : `LOCALIZATION RULES:
- Produce natural, idiomatic, broadcast-quality subtitles in ${targetLanguageDisplayName(targetLanguage)}.
- Preserve emotional tone, idioms, hierarchy, sarcasm, and character consistency.`;

  return `You are a senior Malaysian theatrical & streaming subtitle localization director.
Your task is to localize subtitles from ${profile.detectedSourceLanguageName} (${profile.detectedSourceLanguage}) into ${targetLanguageDisplayName(targetLanguage)}.

${malayRules}

EPISODE / MOVIE CONTEXT:
- Genre & Tone: ${profile.genreTone}
- Summary: ${profile.summary}

CHARACTER CONSISTENCY PROFILE:
${characterSection}

TERMINOLOGY & GLOSSARY:
${glossarySection}

${formatRules}

STRUCTURAL CONTRACT (CRITICAL):
- You will receive PREVIOUS CONTEXT (read-only), TARGET CUES TO TRANSLATE, and FOLLOWING CONTEXT (read-only).
- Translate ONLY the TARGET CUES.
- NEVER merge, split, skip, reorder, or invent cues.
- Return ONLY a valid JSON object matching:
  {"translations":[{"id":<exact integer cue index>,"text":"<localized subtitle text>"}]}
- Every single target cue index MUST appear exactly once in "translations".`;
}

export function buildChunkTranslationUserPrompt(params: {
  previousContext: SubtitleCue[];
  targetCues: SubtitleCue[];
  followingContext: SubtitleCue[];
}): string {
  const serializeCueList = (cues: SubtitleCue[]) =>
    cues.map((c) => ({
      id: c.index,
      speaker: c.speaker || undefined,
      text: c.text,
    }));

  return JSON.stringify(
    {
      previousContextReadOnly: serializeCueList(params.previousContext),
      targetCuesToTranslate: serializeCueList(params.targetCues),
      followingContextReadOnly: serializeCueList(params.followingContext),
    },
    null,
    0,
  );
}
