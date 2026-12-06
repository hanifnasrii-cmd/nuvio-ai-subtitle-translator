import type { AssLineRecord, ParsedSubtitle, SubtitleCue, SubtitleFormat } from '../types.ts';

/**
 * Full-fidelity parser for SRT, WebVTT, ASS, and SSA subtitles.
 * Strictly preserves exact timestamps, cue IDs, styling/positioning metadata,
 * ASS/SSA headers and non-dialogue lines, speaker names, and sound effects.
 */

export function detectSubtitleFormat(text: string, filenameOrUrl?: string): SubtitleFormat {
  const trimmed = text.trimStart();

  if (/^WEBVTT(?:\s|$|\n)/i.test(trimmed)) {
    return 'vtt';
  }
  if (/^\[Script Info\]/im.test(trimmed) || /^Dialogue:\s*\d+,/im.test(trimmed)) {
    if (/^\[V4 Styles\]/im.test(trimmed) && !/^\[V4\+ Styles\]/im.test(trimmed)) {
      return 'ssa';
    }
    return 'ass';
  }

  if (filenameOrUrl) {
    const clean = filenameOrUrl.split(/[?#]/)[0]!.toLowerCase();
    if (clean.endsWith('.vtt') || clean.endsWith('.webvtt')) return 'vtt';
    if (clean.endsWith('.ass')) return 'ass';
    if (clean.endsWith('.ssa')) return 'ssa';
    if (clean.endsWith('.srt')) return 'srt';
  }

  return 'srt';
}

export function parseTimestampToMs(raw: string): number {
  const clean = raw.trim();

  // SRT / VTT: HH:MM:SS,mmm or HH:MM:SS.mmm or MM:SS.mmm
  const hms = clean.match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (hms) {
    const h = Number(hms[1]);
    const m = Number(hms[2]);
    const s = Number(hms[3]);
    const msStr = hms[4]!.padEnd(3, '0');
    return ((h * 60 + m) * 60 + s) * 1000 + Number(msStr);
  }

  const msOnly = clean.match(/^(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (msOnly) {
    const m = Number(msOnly[1]);
    const s = Number(msOnly[2]);
    const msStr = msOnly[3]!.padEnd(3, '0');
    return (m * 60 + s) * 1000 + Number(msStr);
  }

  // ASS / SSA: H:MM:SS.cc (centiseconds)
  const ass = clean.match(/^(\d+):(\d{2}):(\d{2})\.(\d{1,2})$/);
  if (ass) {
    const h = Number(ass[1]);
    const m = Number(ass[2]);
    const s = Number(ass[3]);
    const cs = Number(ass[4]!.padEnd(2, '0'));
    return ((h * 60 + m) * 60 + s) * 1000 + cs * 10;
  }

  return -1;
}

export function parseSubtitle(
  rawText: string,
  options?: { formatHint?: SubtitleFormat; filenameOrUrl?: string; detectedEncoding?: string },
): ParsedSubtitle {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const format = options?.formatHint ?? detectSubtitleFormat(normalized, options?.filenameOrUrl);
  const detectedEncoding = options?.detectedEncoding ?? 'utf-8';

  switch (format) {
    case 'vtt':
      return parseVtt(normalized, detectedEncoding);
    case 'ass':
    case 'ssa':
      return parseAss(normalized, format, detectedEncoding);
    case 'srt':
    default:
      return parseSrt(normalized, detectedEncoding);
  }
}

const SRT_TIMING_RE =
  /^(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})(.*)$/;

function parseSrt(text: string, detectedEncoding: string): ParsedSubtitle {
  const lines = text.split('\n');
  const cues: SubtitleCue[] = [];
  let i = 0;

  while (i < lines.length) {
    // Skip blank lines
    while (i < lines.length && lines[i]!.trim() === '') i++;
    if (i >= lines.length) break;

    let cueId = '';
    let timingLineIndex = i;

    if (!SRT_TIMING_RE.test(lines[i]!.trim())) {
      // Potentially a cue sequence number or identifier
      if (i + 1 < lines.length && SRT_TIMING_RE.test(lines[i + 1]!.trim())) {
        cueId = lines[i]!.trim();
        timingLineIndex = i + 1;
      } else {
        i++;
        continue;
      }
    }

    const timingMatch = lines[timingLineIndex]!.trim().match(SRT_TIMING_RE);
    if (!timingMatch) {
      i = timingLineIndex + 1;
      continue;
    }

    const startTime = timingMatch[1]!;
    const endTime = timingMatch[2]!;
    const settings = timingMatch[3]?.trim() || undefined;

    const textLines: string[] = [];
    let j = timingLineIndex + 1;
    while (j < lines.length && lines[j]!.trim() !== '') {
      // Guard against malformed SRT missing blank line between cues
      if (
        j + 1 < lines.length &&
        /^\d+$/.test(lines[j]!.trim()) &&
        SRT_TIMING_RE.test(lines[j + 1]!.trim())
      ) {
        break;
      }
      if (SRT_TIMING_RE.test(lines[j]!.trim())) {
        break;
      }
      textLines.push(lines[j]!);
      j++;
    }

    const index = cues.length + 1;
    cues.push({
      index,
      id: cueId || String(index),
      startTime,
      endTime,
      startMs: parseTimestampToMs(startTime),
      endMs: parseTimestampToMs(endTime),
      settings,
      text: textLines.join('\n'),
    });

    i = j;
  }

  return {
    format: 'srt',
    header: '',
    cues,
    detectedEncoding,
  };
}

const VTT_TIMING_RE =
  /^((?:\d{1,2}:)?\d{2}:\d{2}\.\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}\.\d{1,3})(.*)$/;

function parseVtt(text: string, detectedEncoding: string): ParsedSubtitle {
  const blocks = text.split(/\n{2,}/);
  const headerBlocks: string[] = [];
  const cues: SubtitleCue[] = [];
  let seenFirstCue = false;

  for (const rawBlock of blocks) {
    const block = rawBlock.trimEnd();
    if (!block.trim()) continue;

    const lines = block.split('\n');
    const firstTrimmed = lines[0]!.trim();

    // Header / metadata blocks (WEBVTT, STYLE, REGION, NOTE)
    if (
      !seenFirstCue &&
      (/^WEBVTT/i.test(firstTrimmed) ||
        /^STYLE\b/i.test(firstTrimmed) ||
        /^REGION\b/i.test(firstTrimmed) ||
        /^NOTE\b/i.test(firstTrimmed))
    ) {
      headerBlocks.push(block);
      continue;
    }

    if (/^NOTE\b/i.test(firstTrimmed) || /^STYLE\b/i.test(firstTrimmed)) {
      // Skip mid-file comments without losing cue alignment
      continue;
    }

    let cueId = '';
    let timingIdx = -1;

    if (VTT_TIMING_RE.test(firstTrimmed)) {
      timingIdx = 0;
    } else if (lines.length >= 2 && VTT_TIMING_RE.test(lines[1]!.trim())) {
      cueId = firstTrimmed;
      timingIdx = 1;
    } else {
      if (!seenFirstCue) {
        headerBlocks.push(block);
      }
      continue;
    }

    const match = lines[timingIdx]!.trim().match(VTT_TIMING_RE);
    if (!match) continue;

    seenFirstCue = true;
    const startTime = match[1]!;
    const endTime = match[2]!;
    const settings = match[3]?.trim() || undefined;
    const cueText = lines.slice(timingIdx + 1).join('\n');

    const index = cues.length + 1;
    cues.push({
      index,
      id: cueId || String(index),
      startTime,
      endTime,
      startMs: parseTimestampToMs(startTime),
      endMs: parseTimestampToMs(endTime),
      settings,
      text: cueText,
    });
  }

  return {
    format: 'vtt',
    header: headerBlocks.length > 0 ? headerBlocks.join('\n\n') : 'WEBVTT',
    cues,
    detectedEncoding,
  };
}

function parseAss(text: string, format: 'ass' | 'ssa', detectedEncoding: string): ParsedSubtitle {
  const lines = text.split('\n');
  const assLines: AssLineRecord[] = [];
  const cues: SubtitleCue[] = [];

  // Default ASS Events column order: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
  let fieldNames = [
    'layer',
    'start',
    'end',
    'style',
    'name',
    'marginl',
    'marginr',
    'marginv',
    'effect',
    'text',
  ];
  let inEventsSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[Events\]/i.test(trimmed)) {
      inEventsSection = true;
      assLines.push({ kind: 'raw', line });
      continue;
    }
    if (/^\[.+\]$/.test(trimmed)) {
      inEventsSection = false;
      assLines.push({ kind: 'raw', line });
      continue;
    }

    if (inEventsSection && /^Format:/i.test(trimmed)) {
      fieldNames = trimmed
        .slice('Format:'.length)
        .split(',')
        .map((f) => f.trim().toLowerCase());
      assLines.push({ kind: 'raw', line });
      continue;
    }

    if (inEventsSection && /^Dialogue:/i.test(trimmed)) {
      const colonIdx = line.indexOf(':');
      const descriptor = line.slice(0, colonIdx + 1);
      const rest = line.slice(colonIdx + 1);
      const leadingSpace = rest.startsWith(' ') ? ' ' : '';
      const payload = leadingSpace ? rest.slice(1) : rest;

      const textColIdx = fieldNames.indexOf('text');
      const expectedPrefixCols = textColIdx >= 0 ? textColIdx : 9;

      // Split strictly into expectedPrefixCols commas so commas inside dialogue Text are preserved intact
      const parts: string[] = [];
      let cursor = 0;
      for (let col = 0; col < expectedPrefixCols; col++) {
        const comma = payload.indexOf(',', cursor);
        if (comma === -1) break;
        parts.push(payload.slice(cursor, comma));
        cursor = comma + 1;
      }

      if (parts.length === expectedPrefixCols) {
        const dialogueText = payload.slice(cursor);
        const startIdx = fieldNames.indexOf('start');
        const endIdx = fieldNames.indexOf('end');
        const styleIdx = fieldNames.indexOf('style');
        const nameIdx = fieldNames.indexOf('name');

        const startTime = (startIdx >= 0 ? parts[startIdx] : parts[1])?.trim() ?? '0:00:00.00';
        const endTime = (endIdx >= 0 ? parts[endIdx] : parts[2])?.trim() ?? '0:00:00.00';
        const style = styleIdx >= 0 ? parts[styleIdx]?.trim() : undefined;
        const speaker = nameIdx >= 0 ? parts[nameIdx]?.trim() || undefined : undefined;
        const assPrefix = `${descriptor}${leadingSpace}${parts.join(',')},`;

        const index = cues.length + 1;
        cues.push({
          index,
          id: String(index),
          startTime,
          endTime,
          startMs: parseTimestampToMs(startTime),
          endMs: parseTimestampToMs(endTime),
          assPrefix,
          style,
          speaker,
          text: dialogueText,
        });
        assLines.push({ kind: 'dialogue', cueIndex: index });
        continue;
      }
    }

    assLines.push({ kind: 'raw', line });
  }

  return {
    format,
    header: '',
    assLines,
    cues,
    detectedEncoding,
  };
}
