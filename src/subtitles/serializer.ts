import type { ParsedSubtitle, SubtitleCue } from '../types.ts';

/**
 * Exact format-preserving serializer for SRT, WebVTT, ASS, and SSA subtitles.
 */

export function serializeSubtitle(parsed: ParsedSubtitle, cues: SubtitleCue[] = parsed.cues): string {
  switch (parsed.format) {
    case 'vtt':
      return serializeVtt(parsed.header, cues);
    case 'ass':
    case 'ssa':
      return serializeAss(parsed, cues);
    case 'srt':
    default:
      return serializeSrt(cues);
  }
}

function serializeSrt(cues: SubtitleCue[]): string {
  return (
    cues
      .map((cue) => {
        const idLine = cue.id || String(cue.index);
        const settings = cue.settings ? ` ${cue.settings}` : '';
        const timingLine = `${cue.startTime} --> ${cue.endTime}${settings}`;
        return `${idLine}\n${timingLine}\n${cue.text}`;
      })
      .join('\n\n') + '\n'
  );
}

function serializeVtt(header: string, cues: SubtitleCue[]): string {
  const cleanHeader = header.trim() || 'WEBVTT';
  const body = cues
    .map((cue) => {
      const settings = cue.settings ? ` ${cue.settings}` : '';
      const timingLine = `${cue.startTime} --> ${cue.endTime}${settings}`;
      const hasExplicitId = cue.id && cue.id !== String(cue.index);
      return hasExplicitId ? `${cue.id}\n${timingLine}\n${cue.text}` : `${timingLine}\n${cue.text}`;
    })
    .join('\n\n');

  return `${cleanHeader}\n\n${body}\n`;
}

function serializeAss(parsed: ParsedSubtitle, cues: SubtitleCue[]): string {
  const cueByIndex = new Map<number, SubtitleCue>();
  for (const cue of cues) {
    cueByIndex.set(cue.index, cue);
  }

  if (!parsed.assLines || parsed.assLines.length === 0) {
    return serializeSrt(cues);
  }

  const outputLines = parsed.assLines.map((record) => {
    if (record.kind === 'raw') {
      return record.line;
    }
    const cue = cueByIndex.get(record.cueIndex);
    if (!cue) {
      throw new Error(`Missing translated ASS/SSA cue index ${record.cueIndex}`);
    }
    // ASS dialogue text must stay single-line; convert literal newlines to \N
    const safeText = cue.text.replace(/\r?\n/g, '\\N');
    return `${cue.assPrefix ?? `Dialogue: 0,${cue.startTime},${cue.endTime},Default,,0,0,0,,`}${safeText}`;
  });

  return outputLines.join('\n');
}

export function mimeTypeForFormat(format: ParsedSubtitle['format']): string {
  switch (format) {
    case 'vtt':
      return 'text/vtt; charset=utf-8';
    case 'ass':
    case 'ssa':
      return 'text/x-ssa; charset=utf-8';
    case 'srt':
    default:
      return 'application/x-subrip; charset=utf-8';
  }
}
