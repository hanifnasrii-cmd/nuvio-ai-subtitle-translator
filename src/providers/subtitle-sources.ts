import type { AddonConfig, SubtitleCandidate, SubtitleFormat } from '../types.ts';
import {
  MAX_SUBTITLE_BYTES,
  safeFetchBytes,
  sanitizeUpstreamHeaders,
  validateExternalUrl,
} from '../security/url-validator.ts';
import { decodeSubtitleBytes } from '../subtitles/encoding.ts';
import { detectSubtitleFormat } from '../subtitles/parser.ts';
import { shortHash } from '../security/crypto.ts';

export interface SubtitleQuery {
  type: string; // 'movie' | 'series'
  videoId: string; // e.g. 'tt0133093' or 'tt0944947:1:1'
  videoHash?: string;
  videoSize?: string;
  filename?: string;
}

interface ParsedVideoId {
  imdbId?: string;
  season?: number;
  episode?: number;
  raw: string;
}

export function parseVideoId(videoId: string): ParsedVideoId {
  const parts = videoId.split(':');
  const head = parts[0] ?? '';
  const imdbId = /^tt\d{5,}$/i.test(head) ? head.toLowerCase() : undefined;
  const season = parts.length >= 2 && /^\d+$/.test(parts[1]!) ? Number(parts[1]) : undefined;
  const episode = parts.length >= 3 && /^\d+$/.test(parts[2]!) ? Number(parts[2]) : undefined;
  return { imdbId, season, episode, raw: videoId };
}

function buildExtraSegment(query: SubtitleQuery): string {
  const parts: string[] = [];
  if (query.videoHash) parts.push(`videoHash=${encodeURIComponent(query.videoHash)}`);
  if (query.videoSize) parts.push(`videoSize=${encodeURIComponent(query.videoSize)}`);
  if (query.filename) parts.push(`filename=${encodeURIComponent(query.filename)}`);
  return parts.join('&');
}

function guessFormatFromUrl(url: string): SubtitleFormat {
  const clean = url.split(/[?#]/)[0]!.toLowerCase();
  if (clean.endsWith('.vtt') || clean.endsWith('.webvtt')) return 'vtt';
  if (clean.endsWith('.ass')) return 'ass';
  if (clean.endsWith('.ssa')) return 'ssa';
  return 'srt';
}

function normalizeLangTag(raw?: string): string {
  const clean = (raw ?? 'und').trim().toLowerCase();
  if (!clean) return 'und';
  const map: Record<string, string> = {
    english: 'eng',
    en: 'eng',
    eng: 'eng',
    korean: 'kor',
    ko: 'kor',
    kor: 'kor',
    japanese: 'jpn',
    ja: 'jpn',
    jpn: 'jpn',
    chinese: 'zho',
    zh: 'zho',
    chi: 'zho',
    zho: 'zho',
    arabic: 'ara',
    ar: 'ara',
    ara: 'ara',
    spanish: 'spa',
    es: 'spa',
    spa: 'spa',
    french: 'fra',
    fr: 'fra',
    fre: 'fra',
    fra: 'fra',
    german: 'deu',
    de: 'deu',
    ger: 'deu',
    deu: 'deu',
    italian: 'ita',
    it: 'ita',
    ita: 'ita',
    turkish: 'tur',
    tr: 'tur',
    tur: 'tur',
    thai: 'tha',
    th: 'tha',
    tha: 'tha',
    hindi: 'hin',
    hi: 'hin',
    hin: 'hin',
    portuguese: 'por',
    pt: 'por',
    por: 'por',
    malay: 'msa',
    ms: 'msa',
    may: 'msa',
    msa: 'msa',
    indonesian: 'ind',
    id: 'ind',
    ind: 'ind',
  };
  return map[clean] ?? clean.slice(0, 8);
}

/**
 * Queries a Stremio/Nuvio-protocol compatible subtitle addon endpoint.
 * Used for both OpenSubtitles v3 and user-configured custom subtitle addons.
 */
async function queryStremioCompatibleAddon(
  manifestOrBaseUrl: string,
  providerLabel: string,
  query: SubtitleQuery,
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number,
): Promise<SubtitleCandidate[]> {
  const cleanBase = manifestOrBaseUrl
    .trim()
    .replace(/\/manifest\.json(\?.*)?$/i, '')
    .replace(/\/+$/, '');

  const encodedType = encodeURIComponent(query.type === 'tv' ? 'series' : query.type);
  const encodedId = encodeURIComponent(query.videoId);
  const extra = buildExtraSegment(query);
  const url = extra
    ? `${cleanBase}/subtitles/${encodedType}/${encodedId}/${extra}.json`
    : `${cleanBase}/subtitles/${encodedType}/${encodedId}.json`;

  const check = validateExternalUrl(url);
  if (!check.valid) return [];

  try {
    const res = await safeFetchBytes(url, {
      timeoutMs,
      maxBytes: 2 * 1024 * 1024,
      headers: sanitizeUpstreamHeaders(),
      fetchImpl,
    });
    if (res.status < 200 || res.status >= 300) return [];
    const data = JSON.parse(new TextDecoder().decode(res.bytes)) as {
      subtitles?: Array<{
        id?: string;
        url?: string;
        lang?: string;
        language?: string;
        label?: string;
        headers?: Record<string, string>;
      }>;
    };

    const list = Array.isArray(data.subtitles) ? data.subtitles : [];
    const results: SubtitleCandidate[] = [];
    const perLangRank = new Map<string, number>();

    for (let i = 0; i < list.length; i++) {
      const item = list[i]!;
      if (!item.url) continue;
      const urlCheck = validateExternalUrl(item.url);
      if (!urlCheck.valid) continue;

      const sourceLang = normalizeLangTag(item.lang ?? item.language);
      // Skip already-Malay tracks (no need to AI-translate Malay into Malay)
      if (sourceLang === 'msa') continue;

      const langIdx = perLangRank.get(sourceLang) ?? 0;
      perLangRank.set(sourceLang, langIdx + 1);
      if (langIdx >= 4) continue;

      // Prioritize English first, followed by major source languages, using within-language rank
      const langBonus = sourceLang === 'eng' ? 50 : ['kor', 'jpn', 'zho', 'ara', 'spa', 'fra'].includes(sourceLang) ? 30 : 20;
      const hashBonus = query.videoHash ? 15 : 0;

      results.push({
        id: item.id || `${providerLabel}-${i}`,
        url: item.url,
        provider: providerLabel,
        sourceLang,
        format: guessFormatFromUrl(item.url),
        label: item.label,
        headers: item.headers,
        score: 100 + langBonus + hashBonus - langIdx * 5,
      });
    }

    return results;
  } catch {
    return [];
  }
}

/**
 * Queries SubDL official API v1 when SUBDL_API_KEY is configured.
 */
async function querySubDl(
  apiKey: string,
  query: SubtitleQuery,
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number,
): Promise<SubtitleCandidate[]> {
  const parsed = parseVideoId(query.videoId);
  if (!parsed.imdbId) return [];

  const params = new URLSearchParams({
    api_key: apiKey,
    imdb_id: parsed.imdbId,
    type: query.type === 'series' ? 'tv' : 'movie',
    subs_per_page: '10',
  });
  if (parsed.season !== undefined) params.set('season_number', String(parsed.season));
  if (parsed.episode !== undefined) params.set('episode_number', String(parsed.episode));

  const url = `https://api.subdl.com/api/v1/subtitles?${params.toString()}`;
  try {
    const res = await safeFetchBytes(url, {
      timeoutMs,
      maxBytes: 1024 * 1024,
      headers: sanitizeUpstreamHeaders(),
      fetchImpl,
    });
    if (res.status < 200 || res.status >= 300) return [];
    const data = JSON.parse(new TextDecoder().decode(res.bytes)) as {
      status?: boolean;
      subtitles?: Array<{
        url?: string;
        language?: string;
        lang?: string;
        release_name?: string;
        sd_id?: number;
      }>;
    };
    if (!data.status || !Array.isArray(data.subtitles)) return [];

    return data.subtitles
      .map((item, idx): SubtitleCandidate | null => {
        if (!item.url) return null;
        const fullUrl = item.url.startsWith('http')
          ? item.url
          : `https://dl.subdl.com${item.url.startsWith('/') ? '' : '/'}${item.url}`;
        if (!validateExternalUrl(fullUrl).valid) return null;
        const sourceLang = normalizeLangTag(item.language ?? item.lang);
        if (sourceLang === 'msa') return null;
        return {
          id: `subdl-${item.sd_id ?? idx}`,
          url: fullUrl,
          provider: 'SubDL',
          sourceLang,
          format: guessFormatFromUrl(item.release_name ?? fullUrl),
          label: item.release_name,
          score: 115 + (sourceLang === 'eng' ? 30 : 15) - idx,
        };
      })
      .filter((x): x is SubtitleCandidate => x !== null);
  } catch {
    return [];
  }
}

/**
 * Queries Podnapisi public XML API for IMDb-backed subtitles.
 */
async function queryPodnapisi(
  query: SubtitleQuery,
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number,
): Promise<SubtitleCandidate[]> {
  const parsed = parseVideoId(query.videoId);
  if (!parsed.imdbId) return [];

  const params = new URLSearchParams({
    sXML: '1',
    sI: parsed.imdbId.replace(/^tt/i, ''),
  });
  if (parsed.season !== undefined) params.set('sTS', String(parsed.season));
  if (parsed.episode !== undefined) params.set('sTE', String(parsed.episode));

  const url = `https://www.podnapisi.net/subtitles/search/old?${params.toString()}`;
  try {
    const res = await safeFetchBytes(url, {
      timeoutMs,
      maxBytes: 1024 * 1024,
      headers: sanitizeUpstreamHeaders(),
      fetchImpl,
    });
    if (res.status < 200 || res.status >= 300) return [];
    const xml = new TextDecoder().decode(res.bytes);
    const subtitleBlocks = xml.match(/<subtitle>[\s\S]*?<\/subtitle>/gi) ?? [];

    const results: SubtitleCandidate[] = [];
    for (let i = 0; i < Math.min(subtitleBlocks.length, 8); i++) {
      const block = subtitleBlocks[i]!;
      const pid = block.match(/<pid>([^<]+)<\/pid>/i)?.[1]?.trim();
      const lang = block.match(/<language>([^<]+)<\/language>/i)?.[1]?.trim();
      const release = block.match(/<release>([^<]*)<\/release>/i)?.[1]?.trim();
      if (!pid) continue;

      const sourceLang = normalizeLangTag(lang);
      if (sourceLang === 'msa') continue;

      const downloadUrl = `https://www.podnapisi.net/subtitles/${encodeURIComponent(pid)}/download`;
      results.push({
        id: `podnapisi-${pid}`,
        url: downloadUrl,
        provider: 'Podnapisi',
        sourceLang,
        format: 'srt',
        label: release || undefined,
        score: 95 + (sourceLang === 'eng' ? 25 : 10) - i,
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Queries SubSource API when SUBSOURCE_API_KEY is configured.
 */
async function querySubSource(
  apiKey: string,
  query: SubtitleQuery,
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number,
): Promise<SubtitleCandidate[]> {
  const parsed = parseVideoId(query.videoId);
  if (!parsed.imdbId) return [];

  const searchUrl = `https://api.subsource.net/api/v1/movies/search?imdb=${encodeURIComponent(parsed.imdbId)}`;
  try {
    const res = await safeFetchBytes(searchUrl, {
      timeoutMs,
      maxBytes: 512 * 1024,
      headers: {
        ...sanitizeUpstreamHeaders(),
        'X-API-Key': apiKey,
      },
      fetchImpl,
    });
    if (res.status < 200 || res.status >= 300) return [];
    const data = JSON.parse(new TextDecoder().decode(res.bytes)) as {
      data?: Array<{ movieId?: string | number; subtitles?: Array<{ id?: string; url?: string; language?: string; release?: string }> }>;
    };
    const movie = data.data?.[0];
    const subs = movie?.subtitles ?? [];
    return subs
      .slice(0, 8)
      .map((s, idx): SubtitleCandidate | null => {
        if (!s.url || !validateExternalUrl(s.url).valid) return null;
        const sourceLang = normalizeLangTag(s.language);
        if (sourceLang === 'msa') return null;
        return {
          id: `subsource-${s.id ?? idx}`,
          url: s.url,
          provider: 'SubSource',
          sourceLang,
          format: guessFormatFromUrl(s.url),
          label: s.release,
          headers: { 'X-API-Key': apiKey },
          score: 110 + (sourceLang === 'eng' ? 25 : 10) - idx,
        };
      })
      .filter((x): x is SubtitleCandidate => x !== null);
  } catch {
    return [];
  }
}

/**
 * Queries all configured subtitle providers concurrently within a strict time budget
 * so Nuvio's 10-second subtitle discovery timeout is always respected.
 */
export async function discoverSubtitles(
  query: SubtitleQuery,
  config: AddonConfig,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number; maxCandidates?: number },
): Promise<SubtitleCandidate[]> {
  const fetchImpl = options?.fetchImpl;
  const timeoutMs = options?.timeoutMs ?? 4_800;
  const maxCandidates = options?.maxCandidates ?? 8;

  const tasks: Array<Promise<SubtitleCandidate[]>> = [];

  if (config.enableOpenSubtitlesV3) {
    tasks.push(
      queryStremioCompatibleAddon(
        'https://opensubtitles-v3.strem.io',
        'OpenSubtitles',
        query,
        fetchImpl,
        timeoutMs,
      ),
    );
  }

  if (config.subdlApiKey) {
    tasks.push(querySubDl(config.subdlApiKey, query, fetchImpl, timeoutMs));
  }

  if (config.subsourceApiKey) {
    tasks.push(querySubSource(config.subsourceApiKey, query, fetchImpl, timeoutMs));
  }

  if (config.enablePodnapisi) {
    tasks.push(queryPodnapisi(query, fetchImpl, timeoutMs));
  }

  // User-configured compatible Nuvio/Stremio subtitle addons (e.g., SubSense, Community Subtitles, etc.)
  for (let i = 0; i < config.customSubtitleAddons.slice(0, 5).length; i++) {
    const addonUrl = config.customSubtitleAddons[i]!;
    let label = `Addon-${i + 1}`;
    try {
      label = new URL(addonUrl).hostname.replace(/^www\./, '').split('.')[0] ?? label;
    } catch {
      continue;
    }
    tasks.push(queryStremioCompatibleAddon(addonUrl, label, query, fetchImpl, timeoutMs));
  }

  if (tasks.length === 0) return [];

  const settled = await Promise.allSettled(tasks);
  const combined: SubtitleCandidate[] = [];
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      combined.push(...result.value);
    }
  }

  // Deduplicate by normalized URL, then rank by score and diversify across providers & source languages
  const seenUrls = new Set<string>();
  const unique = combined
    .sort((a, b) => b.score - a.score)
    .filter((c) => {
      if (seenUrls.has(c.url)) return false;
      seenUrls.add(c.url);
      return true;
    });

  // Select diverse candidates: prioritize top English + top non-English original languages + distinct providers
  const selected: SubtitleCandidate[] = [];
  const perLangCount = new Map<string, number>();

  for (const candidate of unique) {
    if (selected.length >= maxCandidates) break;
    const langCount = perLangCount.get(candidate.sourceLang) ?? 0;
    const cap = candidate.sourceLang === 'eng' ? 3 : 2;
    if (langCount >= cap) continue;
    perLangCount.set(candidate.sourceLang, langCount + 1);
    selected.push(candidate);
  }

  // Fill remaining slots if needed
  for (const candidate of unique) {
    if (selected.length >= maxCandidates) break;
    if (!selected.includes(candidate)) {
      selected.push(candidate);
    }
  }

  return selected;
}

/**
 * Extracts the first subtitle file (.srt, .vtt, .ass, .ssa) from a ZIP archive
 * using Web Standard DecompressionStream('deflate-raw'). Zero dependencies.
 */
async function extractSubtitleFromZip(zipBytes: Uint8Array): Promise<{ bytes: Uint8Array; filename: string } | null> {
  if (zipBytes.length < 30 || zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b || zipBytes[2] !== 0x03 || zipBytes[3] !== 0x04) {
    return null;
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  let offset = 0;

  while (offset + 30 <= zipBytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;

    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);

    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (dataStart > zipBytes.length) break;

    const filename = new TextDecoder().decode(zipBytes.subarray(nameStart, nameStart + nameLen));

    // If data descriptor bit is set and compressedSize is 0, find next local header or central directory
    let entryEnd = dataStart + compressedSize;
    if ((flags & 0x08) !== 0 && compressedSize === 0) {
      entryEnd = zipBytes.length;
      for (let p = dataStart; p + 4 <= zipBytes.length; p++) {
        if (
          zipBytes[p] === 0x50 &&
          zipBytes[p + 1] === 0x4b &&
          (zipBytes[p + 2] === 0x03 || zipBytes[p + 2] === 0x01 || zipBytes[p + 2] === 0x07)
        ) {
          entryEnd = p;
          break;
        }
      }
    }

    if (/\.(srt|vtt|ass|ssa)$/i.test(filename) && entryEnd <= zipBytes.length) {
      const slice = zipBytes.subarray(dataStart, entryEnd);
      if (method === 0) {
        return { bytes: slice, filename };
      }
      if (method === 8) {
        const stream = new Blob([new Uint8Array(slice)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        const buf = await new Response(stream).arrayBuffer();
        return { bytes: new Uint8Array(buf), filename };
      }
    }

    if (entryEnd <= offset) break;
    offset = entryEnd;
  }

  return null;
}

export interface DownloadedSubtitle {
  text: string;
  format: SubtitleFormat;
  encoding: string;
  contentHash: string;
  finalUrl: string;
}

/**
 * Safely downloads, decompresses (gzip/zip), decodes (charset detection), and hashes a subtitle file.
 */
export async function downloadUpstreamSubtitle(
  sourceUrl: string,
  options?: {
    headers?: Record<string, string>;
    sourceLangHint?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<DownloadedSubtitle> {
  const res = await safeFetchBytes(sourceUrl, {
    headers: sanitizeUpstreamHeaders(options?.headers),
    timeoutMs: options?.timeoutMs ?? 15_000,
    maxBytes: MAX_SUBTITLE_BYTES,
    fetchImpl: options?.fetchImpl,
  });

  if (res.status === 404 || res.status === 410) {
    throw new UpstreamSubtitleError(`Upstream subtitle URL expired or unavailable (HTTP ${res.status})`, res.status);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new UpstreamSubtitleError(`Upstream subtitle provider returned HTTP ${res.status}`, res.status);
  }
  if (res.bytes.byteLength === 0) {
    throw new UpstreamSubtitleError('Upstream subtitle provider returned an empty file', 502);
  }

  let subtitleBytes = res.bytes;
  let filenameHint = res.finalUrl;

  // Handle ZIP-packaged subtitles (common from SubDL and Podnapisi)
  if (subtitleBytes.length >= 4 && subtitleBytes[0] === 0x50 && subtitleBytes[1] === 0x4b) {
    const extracted = await extractSubtitleFromZip(subtitleBytes);
    if (!extracted) {
      throw new UpstreamSubtitleError('ZIP archive did not contain a supported subtitle file (.srt/.vtt/.ass/.ssa)', 422);
    }
    subtitleBytes = extracted.bytes;
    filenameHint = extracted.filename;
  }

  const decoded = await decodeSubtitleBytes(
    subtitleBytes,
    options?.sourceLangHint,
    res.headers.get('content-type'),
  );

  // Reject HTML error pages disguised as 200 OK
  const sample = decoded.text.trimStart().slice(0, 200).toLowerCase();
  if (sample.startsWith('<!doctype html') || sample.startsWith('<html')) {
    throw new UpstreamSubtitleError('Upstream subtitle URL returned an HTML error page instead of subtitles', 502);
  }

  const format = detectSubtitleFormat(decoded.text, filenameHint);
  const contentHash = await shortHash(decoded.text, 32);

  return {
    text: decoded.text,
    format,
    encoding: decoded.encoding,
    contentHash,
    finalUrl: res.finalUrl,
  };
}

export class UpstreamSubtitleError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'UpstreamSubtitleError';
    this.statusCode = statusCode;
  }
}
