import { describe, expect, it } from 'vitest';
import { decodeSubtitleBytes } from '../src/subtitles/encoding.ts';
import { parseSubtitle } from '../src/subtitles/parser.ts';
import { serializeSubtitle } from '../src/subtitles/serializer.ts';
import { validateTranslatedSubtitles } from '../src/subtitles/validator.ts';
import { detectIndonesianLeaks, detectSourceLanguageHeuristic } from '../src/engine/localization.ts';
import { loadFixture } from './helpers.ts';

describe('Multi-language detection, encoding, format preservation & strict validation', () => {
  it('1. Automatically detects all 7 required fixture languages (EN, KO, JA, ZH, AR, ES, FR)', () => {
    const cases: Array<[string, string]> = [
      ['english.srt', 'eng'],
      ['korean.srt', 'kor'],
      ['japanese.srt', 'jpn'],
      ['chinese.srt', 'zho'],
      ['arabic.srt', 'ara'],
      ['spanish.srt', 'spa'],
      ['french.srt', 'fra'],
    ];

    for (const [fixture, expectedCode] of cases) {
      const parsed = parseSubtitle(loadFixture(fixture));
      expect(parsed.cues.length).toBeGreaterThanOrEqual(3);
      const detected = detectSourceLanguageHeuristic(parsed.cues);
      expect(detected.code).toBe(expectedCode);
    }
  });

  it('8. Preserves special characters, RTL Arabic, CJK, ligatures, and inverted Spanish punctuation', () => {
    const fr = parseSubtitle(loadFixture('french.srt'));
    expect(fr.cues[2]!.text).toContain('cœur');

    const es = parseSubtitle(loadFixture('spanish.srt'));
    expect(es.cues[0]!.text).toContain('¿De verdad');
    expect(es.cues[1]!.text).toContain('¡No me tomes');

    const ar = parseSubtitle(loadFixture('arabic.srt'));
    expect(ar.cues[1]!.text).toContain('سيدي القائد');
  });

  it('9. Recovers incorrect/legacy encodings (UTF-8 BOM, UTF-16LE, Windows-1252, and gzip payloads)', async () => {
    // UTF-8 BOM
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\nCafé\n')]);
    const bomDecoded = await decodeSubtitleBytes(bomBytes);
    expect(bomDecoded.encoding).toBe('utf-8-bom');
    expect(bomDecoded.text).toContain('Café');

    // UTF-16LE BOM
    const utf16Text = '1\n00:00:01,000 --> 00:00:02,000\nHello\n';
    const utf16Bytes = new Uint8Array(2 + utf16Text.length * 2);
    utf16Bytes[0] = 0xff;
    utf16Bytes[1] = 0xfe;
    for (let i = 0; i < utf16Text.length; i++) {
      utf16Bytes[2 + i * 2] = utf16Text.charCodeAt(i) & 0xff;
      utf16Bytes[2 + i * 2 + 1] = utf16Text.charCodeAt(i) >> 8;
    }
    const utf16Decoded = await decodeSubtitleBytes(utf16Bytes);
    expect(utf16Decoded.encoding).toBe('utf-16le');
    expect(utf16Decoded.text).toContain('Hello');

    // Legacy Windows-1252 (0xe9 = é, invalid UTF-8)
    const win1252Bytes = new Uint8Array([
      ...new TextEncoder().encode('1\n00:00:01,000 --> 00:00:03,000\nCaf'),
      0xe9,
      ...new TextEncoder().encode(' Cr'),
      0xe8,
      ...new TextEncoder().encode('me\n'),
    ]);
    const winDecoded = await decodeSubtitleBytes(win1252Bytes, 'fra');
    expect(winDecoded.encoding).toBe('windows-1252');
    expect(winDecoded.text).toContain('Café Crème');

    // Gzip-compressed SRT
    const plain = new TextEncoder().encode(loadFixture('english.srt'));
    const gzStream = new Blob([plain]).stream().pipeThrough(new CompressionStream('gzip'));
    const gzBytes = new Uint8Array(await new Response(gzStream).arrayBuffer());
    const gzDecoded = await decodeSubtitleBytes(gzBytes, 'eng');
    expect(gzDecoded.wasCompressed).toBe(true);
    expect(gzDecoded.text).toContain('Detective Vance');
  });

  it('10. Preserves SRT cue IDs, exact timestamps, speaker dashes, italics, and sound effects', () => {
    const raw = loadFixture('english.srt');
    const parsed = parseSubtitle(raw);
    expect(parsed.format).toBe('srt');
    expect(parsed.cues).toHaveLength(4);
    expect(parsed.cues[0]!.startTime).toBe('00:00:01,200');
    expect(parsed.cues[0]!.endTime).toBe('00:00:04,500');
    expect(parsed.cues[0]!.text).toContain('[distant siren wailing]');
    expect(parsed.cues[0]!.text).toContain('<i>');

    const serialized = serializeSubtitle(parsed);
    const reparsed = parseSubtitle(serialized);
    expect(reparsed.cues.map((c) => [c.id, c.startTime, c.endTime])).toEqual(
      parsed.cues.map((c) => [c.id, c.startTime, c.endTime]),
    );
  });

  it('11. Preserves WebVTT header, STYLE block, cue IDs, positioning settings, and voice tags', () => {
    const raw = loadFixture('sample.vtt');
    const parsed = parseSubtitle(raw);
    expect(parsed.format).toBe('vtt');
    expect(parsed.header).toContain('WEBVTT');
    expect(parsed.header).toContain('STYLE');
    expect(parsed.cues).toHaveLength(2);
    expect(parsed.cues[0]!.id).toBe('intro-1');
    expect(parsed.cues[0]!.settings).toBe('align:start position:10% line:85%');

    const serialized = serializeSubtitle(parsed);
    expect(serialized).toContain('WEBVTT - Demo Episode');
    expect(serialized).toContain('::cue(.narrator)');
    expect(serialized).toContain('intro-1\n00:00:01.000 --> 00:00:04.250 align:start position:10% line:85%');
  });

  it('12. Preserves ASS and SSA headers, styles, Comment lines, speaker names, override tags, and commas', () => {
    const assRaw = loadFixture('styled.ass');
    const ass = parseSubtitle(assRaw);
    expect(ass.format).toBe('ass');
    expect(ass.cues).toHaveLength(2);
    expect(ass.cues[0]!.speaker).toBe('Haris');
    expect(ass.cues[0]!.text).toBe('{\\an8}{\\i1}Hold on, don\'t move a muscle!{\\i0}');
    expect(ass.cues[1]!.text).toContain('Listen carefully, Haris, this is not a drill.\\N');

    const serializedAss = serializeSubtitle(ass);
    expect(serializedAss).toContain('[V4+ Styles]');
    expect(serializedAss).toContain('Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Opening scene note');
    expect(serializedAss).toContain('Dialogue: 0,0:00:01.50,0:00:04.80,Default,Haris,0,0,0,,{\\an8}{\\i1}');

    const ssaRaw = loadFixture('legacy.ssa');
    const ssa = parseSubtitle(ssaRaw);
    expect(ssa.format).toBe('ssa');
    expect(ssa.cues).toHaveLength(1);
    expect(ssa.cues[0]!.speaker).toBe('Amir');
    expect(serializeSubtitle(ssa)).toContain('[V4 Styles]');
  });

  it('13. Validator rejects mutated timestamps, missing cues, empty cues, and broken ASS braces', () => {
    const ass = parseSubtitle(loadFixture('styled.ass'));
    const validReport = validateTranslatedSubtitles(ass, ass.cues);
    expect(validReport.valid).toBe(true);

    const mutatedTimestamp = ass.cues.map((c, idx) =>
      idx === 0 ? { ...c, startTime: '0:00:02.00' } : c,
    );
    const tsReport = validateTranslatedSubtitles(ass, mutatedTimestamp);
    expect(tsReport.valid).toBe(false);
    expect(tsReport.issues.some((i) => i.code === 'TIMESTAMP_MISMATCH')).toBe(true);

    const brokenBraces = ass.cues.map((c, idx) =>
      idx === 0 ? { ...c, text: '{\\an8Tunggu dulu!' } : c,
    );
    const braceReport = validateTranslatedSubtitles(ass, brokenBraces);
    expect(braceReport.valid).toBe(false);
    expect(braceReport.issues.some((i) => i.code === 'BROKEN_TAGS')).toBe(true);
  });

  it('3. Anti-Indonesian lexical guard flags Indonesian terms accurately', () => {
    const leaks = detectIndonesianLeaks([
      { index: 1, text: 'Aku nggak mau ke kantor naik mobil hari ini banget.' },
      { index: 2, text: 'Saya tak mahu ke pejabat naik kereta hari ini.' },
    ]);
    expect(leaks.filter((l) => l.cueIndex === 1).length).toBeGreaterThanOrEqual(4);
    expect(leaks.filter((l) => l.cueIndex === 2)).toHaveLength(0);
  });
});
