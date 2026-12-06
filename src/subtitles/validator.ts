import type { ParsedSubtitle, SubtitleCue } from '../types.ts';

export interface SubtitleValidationIssue {
  cueIndex: number;
  code:
    | 'COUNT_MISMATCH'
    | 'INDEX_MISMATCH'
    | 'ID_MISMATCH'
    | 'TIMESTAMP_MISMATCH'
    | 'EMPTY_TRANSLATION'
    | 'BROKEN_TAGS'
    | 'INVALID_TIMING_ORDER';
  message: string;
}

export interface SubtitleValidationReport {
  valid: boolean;
  cueCount: number;
  issues: SubtitleValidationIssue[];
}

/**
 * Strictly validates that translated subtitles retain exact cue counts, cue IDs,
 * timestamps, styling tag balance, and non-empty dialogue.
 */
export function validateTranslatedSubtitles(
  source: ParsedSubtitle,
  translatedCues: SubtitleCue[],
): SubtitleValidationReport {
  const issues: SubtitleValidationIssue[] = [];

  if (source.cues.length !== translatedCues.length) {
    issues.push({
      cueIndex: 0,
      code: 'COUNT_MISMATCH',
      message: `Expected ${source.cues.length} cues but received ${translatedCues.length}`,
    });
    return { valid: false, cueCount: translatedCues.length, issues };
  }

  for (let i = 0; i < source.cues.length; i++) {
    const src = source.cues[i]!;
    const tgt = translatedCues[i]!;

    if (src.index !== tgt.index) {
      issues.push({
        cueIndex: src.index,
        code: 'INDEX_MISMATCH',
        message: `Cue index mismatch: expected ${src.index}, got ${tgt.index}`,
      });
    }

    if (src.id !== tgt.id) {
      issues.push({
        cueIndex: src.index,
        code: 'ID_MISMATCH',
        message: `Cue ID mismatch at index ${src.index}: expected "${src.id}", got "${tgt.id}"`,
      });
    }

    if (src.startTime !== tgt.startTime || src.endTime !== tgt.endTime) {
      issues.push({
        cueIndex: src.index,
        code: 'TIMESTAMP_MISMATCH',
        message: `Timestamp mutated at cue ${src.index}: expected ${src.startTime} --> ${src.endTime}, got ${tgt.startTime} --> ${tgt.endTime}`,
      });
    }

    if (tgt.startMs >= 0 && tgt.endMs >= 0 && tgt.endMs < tgt.startMs) {
      issues.push({
        cueIndex: src.index,
        code: 'INVALID_TIMING_ORDER',
        message: `Cue ${src.index} ends (${tgt.endTime}) before it starts (${tgt.startTime})`,
      });
    }

    const srcHasVisibleText = stripSubtitleMarkup(src.text).trim().length > 0;
    const tgtHasVisibleText = stripSubtitleMarkup(tgt.text).trim().length > 0;
    if (srcHasVisibleText && !tgtHasVisibleText) {
      issues.push({
        cueIndex: src.index,
        code: 'EMPTY_TRANSLATION',
        message: `Cue ${src.index} became empty after translation`,
      });
    }

    if (source.format === 'ass' || source.format === 'ssa') {
      const openBraces = (tgt.text.match(/\{/g) ?? []).length;
      const closeBraces = (tgt.text.match(/\}/g) ?? []).length;
      if (openBraces !== closeBraces) {
        issues.push({
          cueIndex: src.index,
          code: 'BROKEN_TAGS',
          message: `Unbalanced ASS override braces in cue ${src.index}`,
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    cueCount: translatedCues.length,
    issues,
  };
}

export function stripSubtitleMarkup(text: string): string {
  return text
    .replace(/\{[^}]*\}/g, '') // ASS/SSA override tags
    .replace(/<[^>]+>/g, '') // SRT/VTT HTML tags
    .replace(/\\N|\\n|\\h/g, ' ');
}
