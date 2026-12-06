import type { Env, SubtitleFormat } from './types.ts';
import { CacheManager } from './cache/cache-manager.ts';
import { UsageMonitor } from './monitoring/usage.ts';
import { handleLogo, handleManifest } from './routes/manifest.ts';
import { handleSubtitlesRequest } from './routes/subtitles.ts';
import {
  handleDirectTranslate,
  handleGetJobStatus,
  handleGetTranslatedSubtitle,
} from './routes/translation.ts';
import {
  handleClearCache,
  handleGetCache,
  handleGetConfig,
  handleGetUsage,
  handleHealth,
  handlePostConfig,
  handleTestProvider,
  jsonResponse,
} from './routes/configuration.ts';
import { renderConfigurePage } from './routes/ui.ts';
import {
  BadRequestError,
  PayloadTooLargeError,
  checkRateLimit,
  getClientIdentifier,
} from './security/rate-limiter.ts';

export interface WorkerRuntimeOptions {
  fetchImpl?: typeof fetch;
}

const fallbackMemoryStore = new Map<string, { value: string; expiresAt?: number }>();
const fallbackMemoryKv = {
  async get(key: string, type?: string): Promise<unknown> {
    const entry = fallbackMemoryStore.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      fallbackMemoryStore.delete(key);
      return null;
    }
    return type === 'json' ? JSON.parse(entry.value) : entry.value;
  },
  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    const expiresAt = options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : undefined;
    fallbackMemoryStore.set(key, { value, expiresAt });
  },
  async delete(key: string): Promise<void> {
    fallbackMemoryStore.delete(key);
  },
} as unknown as KVNamespace;

const CONFIG_ID_SEG = '(?:[A-Za-z0-9_-]{8,64}|v1\\.[A-Za-z0-9._-]{16,1600})';
const SCOPED_CONFIGURE_RE = new RegExp(`^\\/c\\/(${CONFIG_ID_SEG})\\/configure$`);
const SCOPED_MANIFEST_RE = new RegExp(`^\\/c\\/(${CONFIG_ID_SEG})\\/manifest\\.json$`);
const SUBTITLE_ROUTE_RE = new RegExp(
  `^(?:\\/c\\/(${CONFIG_ID_SEG}))?\\/subtitles\\/([^/]+)\\/([^/]+?)(?:\\/([^/]+))?\\.json$`,
);

export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: WorkerRuntimeOptions,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/{2,}/g, '/');
  const method = request.method.toUpperCase();

  const kv = env.SUBTITLE_CACHE ?? fallbackMemoryKv;
  const ttlSeconds = Number.parseInt(env.CACHE_TTL_SECONDS || '', 10) || 30 * 24 * 3600;
  const cache = new CacheManager(kv, {
    r2: env.SUBTITLE_BUCKET,
    ttlSeconds,
  });
  const usage = new UsageMonitor(kv);

  try {
    // Public lightweight static & health routes
    if (method === 'GET' && path === '/health') {
      return handleHealth(env, cache);
    }

    if (method === 'GET' && path === '/logo.svg') {
      return handleLogo();
    }

    if (method === 'GET' && (path === '/' || path === '/configure')) {
      return renderConfigurePage();
    }

    const scopedConfigure = path.match(SCOPED_CONFIGURE_RE);
    if (method === 'GET' && scopedConfigure) {
      return renderConfigurePage(scopedConfigure[1]);
    }

    // Nuvio Addon Manifest (root & encrypted config-scoped)
    if (method === 'GET' && path === '/manifest.json') {
      return handleManifest(request, env);
    }

    const scopedManifest = path.match(SCOPED_MANIFEST_RE);
    if (method === 'GET' && scopedManifest) {
      return handleManifest(request, env, scopedManifest[1]);
    }

    // Rate-limit API, subtitle discovery, and translation routes
    const clientIp = getClientIdentifier(request);
    const rate = await checkRateLimit(kv, clientIp, 120, 60);
    if (!rate.allowed) {
      return jsonResponse(
        { error: 'Rate limit exceeded. Please wait before sending additional requests.' },
        429,
        { 'Retry-After': String(Math.max(1, Math.ceil((rate.resetAt - Date.now()) / 1000))) },
      );
    }

    // Nuvio Subtitles resource:
    //   GET /subtitles/{type}/{videoId}.json
    //   GET /subtitles/{type}/{videoId}/{extra}.json
    //   GET /c/{configId}/subtitles/{type}/{videoId}[/{extra}].json
    const subtitleMatch = path.match(SUBTITLE_ROUTE_RE);
    if (method === 'GET' && subtitleMatch) {
      const [, configId, type, videoId, extra] = subtitleMatch;
      return handleSubtitlesRequest({
        request,
        env,
        ctx,
        cache,
        usage,
        configId,
        type: type!,
        videoId: videoId!,
        extra,
        fetchImpl: options?.fetchImpl,
      });
    }

    // Translated subtitle delivery: GET /translated/{jobId}.{srt|vtt|ass|ssa}
    const translatedMatch = path.match(/^\/translated\/([A-Za-z0-9._-]+)\.(srt|vtt|ass|ssa)$/i);
    if (method === 'GET' && translatedMatch) {
      const [, jobId, ext] = translatedMatch;
      return handleGetTranslatedSubtitle({
        request,
        env,
        ctx,
        cache,
        usage,
        jobId: jobId!,
        requestedExt: ext!.toLowerCase() as SubtitleFormat,
        fetchImpl: options?.fetchImpl,
      });
    }

    // Configuration & monitoring APIs
    if (method === 'GET' && path === '/api/config') {
      return handleGetConfig(request, env);
    }
    if (method === 'POST' && path === '/api/config') {
      return handlePostConfig(request, env);
    }
    if (method === 'POST' && path === '/api/test-provider') {
      return handleTestProvider(request, env, options?.fetchImpl);
    }
    if (method === 'GET' && path === '/api/usage') {
      return handleGetUsage(usage);
    }
    if (method === 'GET' && path === '/api/cache') {
      return handleGetCache(cache);
    }
    if (method === 'DELETE' && path === '/api/cache') {
      return handleClearCache(request, env, cache);
    }

    const jobStatusMatch = path.match(/^\/api\/jobs\/([A-Za-z0-9_-]+)$/);
    if (method === 'GET' && jobStatusMatch) {
      return handleGetJobStatus(cache, jobStatusMatch[1]!);
    }

    if (method === 'POST' && path === '/api/translate') {
      return handleDirectTranslate({
        request,
        env,
        cache,
        usage,
        fetchImpl: options?.fetchImpl,
      });
    }

    return jsonResponse({ error: 'Not found' }, 404);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ error: err.message }, 413);
    }
    if (err instanceof BadRequestError) {
      return jsonResponse({ error: err.message }, 400);
    }
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
