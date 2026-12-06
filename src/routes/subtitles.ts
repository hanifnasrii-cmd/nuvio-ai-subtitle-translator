import type { Env, NuvioSubtitleItem, TranslationJobDescriptor } from '../types.ts';
import type { CacheManager } from '../cache/cache-manager.ts';
import type { UsageMonitor } from '../monitoring/usage.ts';
import { discoverSubtitles, type SubtitleQuery } from '../providers/subtitle-sources.ts';
import { encryptSecretJson, shortHash } from '../security/crypto.ts';
import { getEncryptionSecret, jsonResponse, loadConfigById } from './configuration.ts';
import { executeTranslationJob } from './translation.ts';

function parseExtraSegment(rawExtra?: string): {
  videoHash?: string;
  videoSize?: string;
  filename?: string;
} {
  if (!rawExtra) return {};
  const result: { videoHash?: string; videoSize?: string; filename?: string } = {};
  for (const part of rawExtra.split('&')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = decodeURIComponent(part.slice(0, eqIdx)).trim();
    const value = decodeURIComponent(part.slice(eqIdx + 1)).trim();
    if (!value) continue;
    if (key === 'videoHash') result.videoHash = value;
    else if (key === 'videoSize') result.videoSize = value;
    else if (key === 'filename') result.filename = value;
  }
  return result;
}

/**
 * Formats a clean Malaysian Bahasa Melayu track label for Nuvio's subtitle picker.
 * Deliberately never includes the word "Indonesia" because NuvioMobile/NuvioTV
 * reclassify tracks containing "indonesia" from Malay (ms) to Indonesian (id).
 */
function formatTrackLabel(params: {
  provider: string;
  sourceLang: string;
  cached: boolean;
  progressText?: string;
  releaseLabel?: string;
}): string {
  const srcTag = params.sourceLang.toUpperCase();
  const statusTag = params.cached
    ? '100% Ready'
    : params.progressText
      ? `Translating ${params.progressText}`
      : 'AI';
  const cleanRelease = params.releaseLabel
    ?.replace(/indonesia(n)?/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);

  if (cleanRelease) {
    return `BM (${statusTag} · ${params.provider} ${srcTag}) · ${cleanRelease}`;
  }
  return `BM (${statusTag} · ${params.provider} ${srcTag})`;
}

export interface SubtitlesRouteParams {
  request: Request;
  env: Env;
  ctx?: ExecutionContext;
  cache: CacheManager;
  usage: UsageMonitor;
  type: string;
  videoId: string;
  extra?: string;
  configId?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Handles GET /subtitles/{type}/{videoId}[/{extra}].json
 * and GET /c/{configId}/subtitles/{type}/{videoId}[/{extra}].json
 */
export async function handleSubtitlesRequest(params: SubtitlesRouteParams): Promise<Response> {
  const { request, env, ctx, cache, usage, configId, fetchImpl } = params;
  const decodedType = decodeURIComponent(params.type).toLowerCase();
  const decodedVideoId = decodeURIComponent(params.videoId);
  const extras = parseExtraSegment(params.extra);

  if (!decodedVideoId || decodedVideoId.length > 256) {
    return jsonResponse({ subtitles: [] }, 200);
  }

  const config = await loadConfigById(env, configId);
  const query: SubtitleQuery = {
    type: decodedType === 'tv' ? 'series' : decodedType,
    videoId: decodedVideoId,
    ...extras,
  };

  const candidates = await discoverSubtitles(query, config, {
    fetchImpl,
    timeoutMs: 4_800,
    maxCandidates: 8,
  });

  if (candidates.length === 0) {
    return jsonResponse({ subtitles: [] }, 200, {
      'Cache-Control': 'public, max-age=120',
    });
  }

  const origin = new URL(request.url).origin;
  const subtitles: NuvioSubtitleItem[] = [];
  let firstUncachedDescriptor: TranslationJobDescriptor | null = null;

  for (const candidate of candidates) {
    const jobSeed = [
      candidate.url,
      candidate.provider,
      candidate.sourceLang,
      config.targetLanguage,
      config.model,
      config.quality,
      configId ?? 'default',
    ].join('|');

    const jobId = await shortHash(jobSeed, 24);
    const descriptor: TranslationJobDescriptor = {
      jobId,
      sourceUrl: candidate.url,
      sourceHeaders: candidate.headers,
      provider: candidate.provider,
      sourceLang: candidate.sourceLang,
      targetLanguage: config.targetLanguage,
      format: candidate.format,
      videoId: decodedVideoId,
      mediaType: query.type,
      label: candidate.label,
      configId,
      createdAt: Date.now(),
    };

    await cache.putJobDescriptor(descriptor);

    const existingState = await cache.getJobState(jobId);
    const isCached = Boolean(
      existingState?.cacheKey && (await cache.hasTranslation(existingState.cacheKey)),
    );

    if (!isCached && !firstUncachedDescriptor) {
      firstUncachedDescriptor = descriptor;
    }

    const urlJobToken = env.SUBTITLE_CACHE
      ? jobId
      : await encryptSecretJson(
          {
            u: candidate.url,
            p: candidate.provider,
            s: candidate.sourceLang,
            t: config.targetLanguage,
            f: candidate.format,
            v: decodedVideoId,
            m: query.type,
            c: configId,
          },
          getEncryptionSecret(env),
        );

    const progressText =
      !isCached &&
      existingState &&
      existingState.totalChunks > 0 &&
      (existingState.status === 'in-progress' || existingState.status === 'partially-completed')
        ? `${existingState.completedChunks}/${existingState.totalChunks}`
        : undefined;

    const ext = candidate.format;
    subtitles.push({
      id: `nuvio-ai-ms-${jobId.slice(0, 12)}`,
      url: `${origin}/translated/${urlJobToken}.${ext}`,
      lang: config.targetLanguage || 'msa',
      label: formatTrackLabel({
        provider: candidate.provider,
        sourceLang: candidate.sourceLang,
        cached: isCached,
        progressText,
        releaseLabel: candidate.label,
      }),
    });
  }

  // Background pre-warm the #1 best-matched subtitle so when the user taps Bahasa Melayu
  // seconds later in Nuvio, translation is already complete or nearly done.
  if (
    ctx &&
    config.enableBackgroundPrewarm &&
    (config.apiKey || (config.provider === 'cloudflare-ai' && env.AI)) &&
    firstUncachedDescriptor
  ) {
    const descriptorToWarm = firstUncachedDescriptor;
    ctx.waitUntil(
      executeTranslationJob({
        descriptor: descriptorToWarm,
        env,
        cache,
        usage,
        fetchImpl,
      }).catch(() => {
        // Background pre-warm failure is silent; on-demand fetch will retry cleanly
      }),
    );
  }

  return jsonResponse({ subtitles }, 200, {
    'Cache-Control': 'public, max-age=180',
  });
}
