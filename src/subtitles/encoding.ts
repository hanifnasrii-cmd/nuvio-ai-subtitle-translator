/**
 * Smart subtitle byte decoding & character encoding detection.
 * Handles gzip-compressed payloads, UTF-8/UTF-16 BOMs, strict UTF-8 validation,
 * and automatic legacy codepage fallback (Windows-1252, Windows-1256, Shift-JIS, EUC-KR, GB18030, etc.).
 */

export interface DecodedSubtitleText {
  text: string;
  encoding: string;
  wasCompressed: boolean;
}

function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

function tryDecode(bytes: Uint8Array, encoding: string, fatal = true): string | null {
  try {
    return new TextDecoder(encoding, { fatal }).decode(bytes);
  } catch {
    return null;
  }
}

/** Language hint -> prioritized legacy encodings when UTF-8 fails */
function candidateEncodingsForLanguage(langHint?: string): string[] {
  const lang = (langHint ?? '').toLowerCase();
  const base: string[] = [];

  if (/^(ar|ara|fa|per|ur|urd)/.test(lang)) {
    base.push('windows-1256', 'iso-8859-6');
  } else if (/^(ja|jpn)/.test(lang)) {
    base.push('shift_jis', 'euc-jp');
  } else if (/^(ko|kor)/.test(lang)) {
    base.push('euc-kr');
  } else if (/^(zh|zho|chi|cmn)/.test(lang)) {
    base.push('gb18030', 'big5');
  } else if (/^(tr|tur)/.test(lang)) {
    base.push('windows-1254');
  } else if (/^(th|tha)/.test(lang)) {
    base.push('windows-874');
  } else if (/^(ru|rus|uk|ukr|bg|bul)/.test(lang)) {
    base.push('windows-1251');
  } else if (/^(he|heb)/.test(lang)) {
    base.push('windows-1255');
  } else if (/^(el|gre|ell)/.test(lang)) {
    base.push('windows-1253');
  } else if (/^(pl|pol|cs|ces|cze|hu|hun|ro|ron)/.test(lang)) {
    base.push('windows-1250');
  }

  for (const fallback of ['windows-1252', 'windows-1256', 'shift_jis', 'euc-kr', 'gb18030', 'iso-8859-1']) {
    if (!base.includes(fallback)) base.push(fallback);
  }
  return base;
}

/** Score decoded string: lower penalty = cleaner text */
function scoreDecodedText(text: string): number {
  let score = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) score += 20; // replacement char
    else if (code < 0x09 || (code > 0x0d && code < 0x20)) score += 10; // stray control chars
  }
  // Reward recognizable subtitle structure (timestamps or ASS headers)
  if (/\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(text) || /^\[Script Info\]/im.test(text)) {
    score -= 50;
  }
  return score;
}

/**
 * Decodes raw subtitle bytes into clean UTF-8 JavaScript string with normalized LF line endings.
 */
export async function decodeSubtitleBytes(
  rawBytes: Uint8Array,
  langHint?: string,
  contentType?: string | null,
): Promise<DecodedSubtitleText> {
  let bytes = rawBytes;
  let wasCompressed = false;

  if (isGzip(bytes)) {
    bytes = await gunzipBytes(bytes);
    wasCompressed = true;
  }

  if (bytes.length === 0) {
    return { text: '', encoding: 'utf-8', wasCompressed };
  }

  // 1. Check explicit BOMs
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = new TextDecoder('utf-8').decode(bytes.subarray(3));
    return { text: normalizeLineEndings(text), encoding: 'utf-8-bom', wasCompressed };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
    return { text: normalizeLineEndings(text), encoding: 'utf-16le', wasCompressed };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
    return { text: normalizeLineEndings(text), encoding: 'utf-16be', wasCompressed };
  }

  // 2. Check charset declared in Content-Type header (if non-UTF-8 and valid)
  const charsetMatch = contentType?.match(/charset=([^\s;]+)/i);
  const headerCharset = charsetMatch?.[1]?.replace(/['"]/g, '').toLowerCase();

  // 3. Try strict UTF-8 first (covers >90% of modern subtitle files)
  const strictUtf8 = tryDecode(bytes, 'utf-8', true);
  if (strictUtf8 !== null) {
    return { text: normalizeLineEndings(strictUtf8), encoding: 'utf-8', wasCompressed };
  }

  // 4. Try header charset if provided
  const candidates = candidateEncodingsForLanguage(langHint);
  if (headerCharset && headerCharset !== 'utf-8' && headerCharset !== 'utf8') {
    candidates.unshift(headerCharset);
  }

  let bestText: string | null = null;
  let bestEncoding = 'windows-1252';
  let bestScore = Number.POSITIVE_INFINITY;

  for (const enc of candidates) {
    const decoded = tryDecode(bytes, enc, true) ?? tryDecode(bytes, enc, false);
    if (decoded === null) continue;
    const score = scoreDecodedText(decoded);
    if (score < bestScore) {
      bestScore = score;
      bestText = decoded;
      bestEncoding = enc;
      // If a language-matched encoding decodes with zero errors, accept immediately
      if (score <= -50) break;
    }
  }

  const finalText = bestText ?? new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  return {
    text: normalizeLineEndings(finalText),
    encoding: bestText ? bestEncoding : 'utf-8-lossy',
    wasCompressed,
  };
}

function normalizeLineEndings(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}
