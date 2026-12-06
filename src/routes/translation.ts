import type { Env, SubtitleFormat, TranslationJobDescriptor, TranslationResult } from '../types.ts';
import type { CacheManager } from '../cache/cache-manager.ts';
import type { UsageMonitor } from '../monitoring/usage.ts';
import {
  UpstreamSubtitleError,
  downloadUpstreamSubtitle,
} from '../providers/subtitle-sources.ts';
import { parseSubtitle } from '../subtitles/parser.ts';
import { mimeTypeForFormat } from '../subtitles/serializer.ts';
import { translateSubtitle } from '../engine/translator.ts';
import { SecurityUrlError, validateExternalUrl } from '../security/url-validator.ts';
import { decryptSecretJson, redactSecrets, shortHash } from '../security/crypto.ts';
import { BadRequestError, readBoundedJson } from '../security/rate-limiter.ts';
import { getEncryptionSecret, isAdminAuthorized, jsonResponse, loadConfigById } from './configuration.ts';

export async function executeTranslationJob(params: {
  descriptor: TranslationJobDescriptor;
  env: Env;
  ctx?: ExecutionContext;
  cache: CacheManager;
  usage: UsageMonitor;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  progressive?: boolean;
}): Promise<TranslationResult> {
  const { descriptor, env, ctx, cache, usage, fetchImpl, signal } = params;
  const config = await loadConfigById(env, descriptor.configId);

  const downloaded = await downloadUpstreamSubtitle(descriptor.sourceUrl, {
    headers: descriptor.sourceHeaders,
    sourceLangHint: descriptor.sourceLang,
    fetchImpl,
  });

  const parsed = parseSubtitle(downloaded.text, {
    formatHint: downloaded.format,
    filenameOrUrl: downloaded.finalUrl,
    detectedEncoding: downloaded.encoding,
  });

  return translateSubtitle({
    jobId: descriptor.jobId,
    mediaId: descriptor.videoId || downloaded.contentHash,
    sourceContentHash: downloaded.contentHash,
    sourceLangHint: descriptor.sourceLang,
    parsed,
    config,
    cache,
    usage,
    fetchImpl,
    aiBinding: env.AI,
    signal,
    progressive:
      params.progressive && ctx
        ? {
            enabled: true,
            onBackgroundTask: (p) => ctx.waitUntil(p),
          }
        : undefined,
  });
}

/**
 * Handles GET /translated/{jobId}.{srt|vtt|ass|ssa}
 * Serves validated Bahasa Melayu subtitles directly to Nuvio's player.
 * Uses progressive fast-start on uncached multi-chunk films so Malay appears in seconds
 * while remaining chunks finish translating in the background via ctx.waitUntil.
 */
export async function handleGetTranslatedSubtitle(params: {
  request: Request;
  env: Env;
  ctx?: ExecutionContext;
  cache: CacheManager;
  usage: UsageMonitor;
  jobId: string;
  requestedExt: SubtitleFormat;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  const { request, env, ctx, cache, usage, jobId, fetchImpl } = params;

  const isStatelessToken = /^v1\.[A-Za-z0-9._-]{16,3200}$/.test(jobId);
  if (!isStatelessToken && !/^[a-f0-9A-Za-z_-]{8,64}$/.test(jobId)) {
    return jsonResponse({ error: 'Invalid translation job identifier' }, 400);
  }

  let descriptor: TranslationJobDescriptor | null = null;
  if (isStatelessToken) {
    try {
      const tokenPayload = await decryptSecretJson<{
        u: string;
        p: string;
        s: string;
        t: string;
        f: SubtitleFormat;
        v: string;
        m: string;
        c?: string;
      }>(jobId, getEncryptionSecret(env));
      descriptor = {
        jobId: await shortHash(jobId, 24),
        sourceUrl: tokenPayload.u,
        provider: tokenPayload.p,
        sourceLang: tokenPayload.s,
        targetLanguage: tokenPayload.t,
        format: tokenPayload.f,
        videoId: tokenPayload.v,
        mediaType: tokenPayload.m,
        configId: tokenPayload.c,
        createdAt: Date.now(),
      };
    } catch {
      return jsonResponse({ error: 'Invalid or tampered translation token.' }, 400);
    }
  } else {
    descriptor = await cache.getJobDescriptor(jobId);
  }

  if (!descriptor) {
    return jsonResponse(
      { error: 'Translation job expired or not found. Re-open subtitle list in Nuvio to refresh.' },
      404,
    );
  }

  const config = await loadConfigById(env, descriptor.configId);

  try {
    const result = await executeTranslationJob({
      descriptor,
      env,
      ctx,
      cache,
      usage,
      fetchImpl,
      signal: request.signal,
      progressive: Boolean(ctx),
    });

    const contentType = mimeTypeForFormat(result.format);
    const cacheHeader =
      result.status === 'partially-completed' ? 'no-store' : 'public, max-age=86400';

    return new Response(result.content, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': cacheHeader,
        'X-Translation-Status': result.status,
        'X-Source-Language': result.detectedSourceLanguage,
        'X-Target-Language': descriptor.targetLanguage,
        'X-Cue-Count': String(result.cueCount),
        'X-Translation-Provider': result.providerUsed,
        'X-Translation-Model': result.modelUsed,
        'X-Cache-Key': result.cacheKey,
      },
    });
  } catch (err) {
    const safeMessage = redactSecrets(
      err instanceof Error ? err.message : 'Subtitle translation failed',
      [config.apiKey, config.fallbackProvider?.apiKey, config.subdlApiKey, config.subsourceApiKey],
    );

    if (err instanceof SecurityUrlError) {
      return jsonResponse({ error: safeMessage }, 403);
    }
    if (err instanceof UpstreamSubtitleError) {
      return jsonResponse({ error: safeMessage }, err.statusCode === 404 || err.statusCode === 410 ? 410 : 502);
    }
    if (safeMessage.includes('API key is not configured')) {
      return jsonResponse({ error: safeMessage }, 401);
    }
    return jsonResponse({ error: safeMessage }, 502);
  }
}

/**
 * Handles GET /api/jobs/{jobId} for inspecting real-time job progress and status.
 */
export async function handleGetJobStatus(cache: CacheManager, jobId: string): Promise<Response> {
  if (!/^[a-f0-9A-Za-z_-]{8,64}$/.test(jobId)) {
    return jsonResponse({ error: 'Invalid job ID' }, 400);
  }
  const state = await cache.getJobState(jobId);
  if (!state) {
    return jsonResponse({ error: 'Job not found' }, 404);
  }
  return jsonResponse(state);
}

/**
 * Handles POST /api/translate for authenticated direct subtitle translation
 * (e.g., native Nuvio fork integration or authorized API clients).
 * Strictly enforces authentication, SSRF URL validation, and bounded payload size.
 */
export async function handleDirectTranslate(params: {
  request: Request;
  env: Env;
  cache: CacheManager;
  usage: UsageMonitor;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  const { request, env, cache, usage, fetchImpl } = params;

  const body = await readBoundedJson<{
    sourceUrl?: string;
    subtitleContent?: string;
    format?: SubtitleFormat;
    sourceLang?: string;
    mediaId?: string;
    configId?: string;
    headers?: Record<string, string>;
  }>(request, 512 * 1024);

  // Require either a valid user configId OR admin authorization so this never acts as an open proxy
  if (!body.configId && !isAdminAuthorized(request, env)) {
    return jsonResponse({ error: 'Unauthorized: provide a valid configId or admin token' }, 401);
  }

  if (!body.sourceUrl && !body.subtitleContent) {
    throw new BadRequestError('Provide either sourceUrl or subtitleContent');
  }

  const config = await loadConfigById(env, body.configId);

  if (body.sourceUrl) {
    const check = validateExternalUrl(body.sourceUrl);
    if (!check.valid) {
      return jsonResponse({ error: `Blocked URL: ${check.reason}` }, 403);
    }

    const jobId = await shortHash(`direct|${body.sourceUrl}|${config.targetLanguage}|${config.model}`, 24);
    const descriptor: TranslationJobDescriptor = {
      jobId,
      sourceUrl: body.sourceUrl,
      sourceHeaders: body.headers,
      provider: 'Direct',
      sourceLang: body.sourceLang || 'und',
      targetLanguage: config.targetLanguage,
      format: body.format || 'srt',
      videoId: body.mediaId || jobId,
      mediaType: 'movie',
      configId: body.configId,
      createdAt: Date.now(),
    };

    await cache.putJobDescriptor(descriptor);
    const result = await executeTranslationJob({
      descriptor,
      env,
      cache,
      usage,
      fetchImpl,
      signal: request.signal,
    });

    const origin = new URL(request.url).origin;
    return jsonResponse({
      jobId,
      downloadUrl: `${origin}/translated/${jobId}.${result.format}`,
      ...result,
    });
  }

  // Direct content translation (for native Nuvio selected-track content handoff)
  const content = body.subtitleContent!;
  const contentHash = await shortHash(content, 32);
  const parsed = parseSubtitle(content, { formatHint: body.format });
  const jobId = await shortHash(`inline|${contentHash}|${config.targetLanguage}|${config.model}`, 24);

  const result = await translateSubtitle({
    jobId,
    mediaId: body.mediaId || contentHash,
    sourceContentHash: contentHash,
    sourceLangHint: body.sourceLang,
    parsed,
    config,
    cache,
    usage,
    fetchImpl,
    aiBinding: env.AI,
    signal: request.signal,
  });

  return jsonResponse({
    jobId,
    ...result,
  });
}
