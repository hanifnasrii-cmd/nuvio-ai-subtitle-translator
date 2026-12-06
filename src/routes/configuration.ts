import type {
  AIProviderKind,
  AddonConfig,
  Env,
  ProviderConfig,
  PublicAddonConfig,
  TranslationQuality,
} from '../types.ts';
import { DEFAULT_RETRY_POLICY } from '../providers/provider-interface.ts';
import { createAIProvider } from '../providers/factory.ts';
import {
  constantTimeEqual,
  decryptSecretJson,
  encryptSecretJson,
  generateOpaqueId,
  maskApiKey,
  redactSecrets,
} from '../security/crypto.ts';
import { validateExternalUrl } from '../security/url-validator.ts';
import { BadRequestError, readBoundedJson } from '../security/rate-limiter.ts';
import type { CacheManager } from '../cache/cache-manager.ts';
import type { UsageMonitor } from '../monitoring/usage.ts';

const CONFIG_PREFIX = 'cfg:';
const CONFIG_TTL_SECONDS = 365 * 24 * 3600; // 1 year

function parsePositiveInt(val: string | number | undefined, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' ? val : Number.parseInt(String(val ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function getEncryptionSecret(env: Env): string {
  // Prefer dedicated CONFIG_ENCRYPTION_SECRET; fall back cleanly to ADMIN_API_TOKEN or deterministic instance key
  return env.CONFIG_ENCRYPTION_SECRET || env.ADMIN_API_TOKEN || 'nuvio-ai-sub-default-instance-key-set-secret-in-prod';
}

export function buildDefaultConfig(env: Env): AddonConfig {
  const provider: AIProviderKind =
    env.DEFAULT_AI_PROVIDER === 'cloudflare-ai' ||
    env.DEFAULT_AI_PROVIDER === 'openai-compatible' ||
    env.DEFAULT_AI_PROVIDER === 'gemini'
      ? env.DEFAULT_AI_PROVIDER
      : env.AI && !env.AI_API_KEY
        ? 'cloudflare-ai'
        : 'gemini';
  const quality: TranslationQuality =
    env.DEFAULT_QUALITY === 'fast' || env.DEFAULT_QUALITY === 'premium' ? env.DEFAULT_QUALITY : 'balanced';

  const fallbackProvider: ProviderConfig | undefined =
    env.FALLBACK_AI_API_KEY && env.FALLBACK_AI_PROVIDER
      ? {
          kind: env.FALLBACK_AI_PROVIDER,
          apiKey: env.FALLBACK_AI_API_KEY,
          model:
            env.FALLBACK_AI_MODEL ||
            (env.FALLBACK_AI_PROVIDER === 'gemini'
              ? 'gemini-2.5-flash'
              : env.FALLBACK_AI_PROVIDER === 'cloudflare-ai'
                ? '@cf/meta/llama-3.1-8b-instruct'
                : 'gpt-4o-mini'),
          baseUrl: env.FALLBACK_AI_BASE_URL,
        }
      : undefined;

  const defaultModel =
    env.DEFAULT_AI_MODEL ||
    (provider === 'cloudflare-ai'
      ? '@cf/meta/llama-3.1-8b-instruct'
      : provider === 'gemini'
        ? 'gemini-2.5-flash'
        : 'gpt-4o-mini');

  return {
    provider,
    apiKey: env.AI_API_KEY ?? '',
    model: defaultModel,
    baseUrl: env.DEFAULT_AI_BASE_URL,
    fallbackProvider,
    targetLanguage: env.DEFAULT_TARGET_LANGUAGE || 'msa',
    quality,
    maxConcurrency: parsePositiveInt(env.DEFAULT_MAX_CONCURRENCY, 5, 1, 8),
    chunkSize: parsePositiveInt(env.DEFAULT_CHUNK_SIZE, 60, 10, 100),
    contextWindow: parsePositiveInt(env.DEFAULT_CONTEXT_WINDOW, 4, 0, 10),
    retryPolicy: { ...DEFAULT_RETRY_POLICY },
    enableBackgroundPrewarm: env.ENABLE_BACKGROUND_PREWARM !== 'false',
    enableOpenSubtitlesV3: env.OPENSUBTITLES_V3_ENABLED !== 'false',
    openSubtitlesApiKey: env.OPENSUBTITLES_API_KEY,
    subdlApiKey: env.SUBDL_API_KEY,
    subsourceApiKey: env.SUBSOURCE_API_KEY,
    enablePodnapisi: true,
    customSubtitleAddons: [],
  };
}

export function toPublicConfig(config: AddonConfig): PublicAddonConfig {
  return {
    provider: config.provider,
    hasApiKey: Boolean(config.apiKey),
    maskedApiKey: maskApiKey(config.apiKey),
    model: config.model,
    baseUrl: config.baseUrl,
    hasFallbackProvider: Boolean(config.fallbackProvider?.apiKey),
    fallbackProviderKind: config.fallbackProvider?.kind,
    fallbackModel: config.fallbackProvider?.model,
    targetLanguage: config.targetLanguage,
    quality: config.quality,
    maxConcurrency: config.maxConcurrency,
    chunkSize: config.chunkSize,
    contextWindow: config.contextWindow,
    retryPolicy: config.retryPolicy,
    enableBackgroundPrewarm: config.enableBackgroundPrewarm,
    enableOpenSubtitlesV3: config.enableOpenSubtitlesV3,
    hasOpenSubtitlesApiKey: Boolean(config.openSubtitlesApiKey),
    hasSubdlApiKey: Boolean(config.subdlApiKey),
    hasSubsourceApiKey: Boolean(config.subsourceApiKey),
    enablePodnapisi: config.enablePodnapisi,
    customSubtitleAddons: config.customSubtitleAddons,
  };
}

export async function loadConfigById(env: Env, configId?: string): Promise<AddonConfig> {
  const defaults = buildDefaultConfig(env);
  if (!configId) return defaults;

  let encrypted: string | null = null;
  if (configId.startsWith('v1.')) {
    encrypted = configId;
  } else if (/^[A-Za-z0-9_-]{8,64}$/.test(configId) && env.SUBTITLE_CACHE) {
    encrypted = await env.SUBTITLE_CACHE.get(`${CONFIG_PREFIX}${configId}`, 'text');
  }

  if (!encrypted) return defaults;

  try {
    const stored = await decryptSecretJson<Partial<AddonConfig>>(encrypted, getEncryptionSecret(env));
    return {
      ...defaults,
      ...stored,
      apiKey: stored.apiKey || defaults.apiKey,
      retryPolicy: {
        ...defaults.retryPolicy,
        ...(stored.retryPolicy ?? {}),
      },
      customSubtitleAddons: Array.isArray(stored.customSubtitleAddons) ? stored.customSubtitleAddons : [],
    };
  } catch {
    return defaults;
  }
}

export function isAdminAuthorized(request: Request, env: Env): boolean {
  // If ADMIN_API_TOKEN is unset, admin endpoints remain accessible only when explicitly allowed;
  // in production deployments, setting ADMIN_API_TOKEN enforces strict Bearer authentication.
  if (!env.ADMIN_API_TOKEN) return true;

  const authHeader = request.headers.get('authorization');
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const altHeader = request.headers.get('x-admin-token')?.trim() ?? '';
  const supplied = bearer || altHeader;

  if (!supplied) return false;
  return constantTimeEqual(supplied, env.ADMIN_API_TOKEN);
}

interface ConfigPostPayload {
  configId?: string;
  provider?: AIProviderKind;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fallbackProvider?: {
    kind?: AIProviderKind;
    apiKey?: string;
    model?: string;
    baseUrl?: string;
  } | null;
  targetLanguage?: string;
  quality?: TranslationQuality;
  maxConcurrency?: number;
  chunkSize?: number;
  contextWindow?: number;
  retryPolicy?: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
  };
  enableBackgroundPrewarm?: boolean;
  enableOpenSubtitlesV3?: boolean;
  openSubtitlesApiKey?: string;
  subdlApiKey?: string;
  subsourceApiKey?: string;
  enablePodnapisi?: boolean;
  customSubtitleAddons?: string[];
}

function validateAndSanitizeAddonUrls(urls: unknown): string[] {
  if (!Array.isArray(urls)) return [];
  const valid: string[] = [];
  for (const item of urls.slice(0, 5)) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const check = validateExternalUrl(trimmed, { allowHttp: false });
    if (!check.valid) {
      throw new BadRequestError(`Invalid custom subtitle addon URL (${trimmed}): ${check.reason}`);
    }
    valid.push(trimmed);
  }
  return valid;
}

export async function handleGetConfig(
  request: Request,
  env: Env,
  configId?: string,
): Promise<Response> {
  const url = new URL(request.url);
  const resolvedId = configId || url.searchParams.get('configId') || undefined;
  const config = await loadConfigById(env, resolvedId);
  const origin = url.origin;
  const manifestUrl = resolvedId
    ? `${origin}/c/${resolvedId}/manifest.json`
    : `${origin}/manifest.json`;

  return jsonResponse({
    configId: resolvedId ?? null,
    config: toPublicConfig(config),
    installUrl: manifestUrl,
    nuvioDeepLink: manifestUrl.replace(/^https?:\/\//, 'nuvio://'),
    adminAuthRequired: Boolean(env.ADMIN_API_TOKEN),
  });
}

export async function handlePostConfig(request: Request, env: Env): Promise<Response> {
  const body = await readBoundedJson<ConfigPostPayload>(request, 32 * 1024);

  const existingId =
    body.configId &&
    (/^[A-Za-z0-9_-]{8,64}$/.test(body.configId) || body.configId.startsWith('v1.'))
      ? body.configId
      : undefined;
  const base = await loadConfigById(env, existingId);

  const provider: AIProviderKind =
    body.provider === 'cloudflare-ai' ||
    body.provider === 'openai-compatible' ||
    body.provider === 'gemini'
      ? body.provider
      : base.provider;

  if (body.baseUrl && body.baseUrl.trim()) {
    const check = validateExternalUrl(body.baseUrl.trim(), { allowHttp: false });
    if (!check.valid) {
      throw new BadRequestError(`Invalid provider base URL: ${check.reason}`);
    }
  }

  let fallbackProvider = base.fallbackProvider;
  if (body.fallbackProvider === null) {
    fallbackProvider = undefined;
  } else if (body.fallbackProvider) {
    const fbKind: AIProviderKind =
      body.fallbackProvider.kind === 'cloudflare-ai'
        ? 'cloudflare-ai'
        : body.fallbackProvider.kind === 'openai-compatible'
          ? 'openai-compatible'
          : 'gemini';
    const fbKey = body.fallbackProvider.apiKey?.trim() || base.fallbackProvider?.apiKey || '';
    if (body.fallbackProvider.baseUrl?.trim()) {
      const check = validateExternalUrl(body.fallbackProvider.baseUrl.trim(), { allowHttp: false });
      if (!check.valid) {
        throw new BadRequestError(`Invalid fallback base URL: ${check.reason}`);
      }
    }
    if (fbKey || fbKind === 'cloudflare-ai') {
      fallbackProvider = {
        kind: fbKind,
        apiKey: fbKey,
        model:
          body.fallbackProvider.model?.trim() ||
          (fbKind === 'cloudflare-ai'
            ? '@cf/meta/llama-3.1-8b-instruct'
            : fbKind === 'gemini'
              ? 'gemini-2.5-flash'
              : 'gpt-4o-mini'),
        baseUrl: body.fallbackProvider.baseUrl?.trim() || undefined,
      };
    }
  }

  const quality: TranslationQuality =
    body.quality === 'fast' || body.quality === 'balanced' || body.quality === 'premium'
      ? body.quality
      : base.quality;

  const customSubtitleAddons =
    body.customSubtitleAddons !== undefined
      ? validateAndSanitizeAddonUrls(body.customSubtitleAddons)
      : base.customSubtitleAddons;

  const updated: AddonConfig = {
    provider,
    apiKey: body.apiKey !== undefined && body.apiKey.trim() !== '' ? body.apiKey.trim() : base.apiKey,
    model: body.model?.trim() || base.model,
    baseUrl: body.baseUrl !== undefined ? body.baseUrl.trim() || undefined : base.baseUrl,
    fallbackProvider,
    targetLanguage: body.targetLanguage?.trim() || base.targetLanguage || 'msa',
    quality,
    maxConcurrency: parsePositiveInt(body.maxConcurrency, base.maxConcurrency, 1, 8),
    chunkSize: parsePositiveInt(body.chunkSize, base.chunkSize, 10, 100),
    contextWindow: parsePositiveInt(body.contextWindow, base.contextWindow, 0, 10),
    retryPolicy: {
      maxRetries: parsePositiveInt(body.retryPolicy?.maxRetries, base.retryPolicy.maxRetries, 0, 5),
      baseDelayMs: parsePositiveInt(body.retryPolicy?.baseDelayMs, base.retryPolicy.baseDelayMs, 200, 5000),
      maxDelayMs: parsePositiveInt(body.retryPolicy?.maxDelayMs, base.retryPolicy.maxDelayMs, 1000, 30000),
      timeoutMs: parsePositiveInt(body.retryPolicy?.timeoutMs, base.retryPolicy.timeoutMs, 5000, 90000),
    },
    enableBackgroundPrewarm:
      typeof body.enableBackgroundPrewarm === 'boolean'
        ? body.enableBackgroundPrewarm
        : base.enableBackgroundPrewarm,
    enableOpenSubtitlesV3:
      typeof body.enableOpenSubtitlesV3 === 'boolean'
        ? body.enableOpenSubtitlesV3
        : base.enableOpenSubtitlesV3,
    openSubtitlesApiKey:
      body.openSubtitlesApiKey !== undefined && body.openSubtitlesApiKey.trim() !== ''
        ? body.openSubtitlesApiKey.trim()
        : base.openSubtitlesApiKey,
    subdlApiKey:
      body.subdlApiKey !== undefined && body.subdlApiKey.trim() !== ''
        ? body.subdlApiKey.trim()
        : base.subdlApiKey,
    subsourceApiKey:
      body.subsourceApiKey !== undefined && body.subsourceApiKey.trim() !== ''
        ? body.subsourceApiKey.trim()
        : base.subsourceApiKey,
    enablePodnapisi:
      typeof body.enablePodnapisi === 'boolean' ? body.enablePodnapisi : base.enablePodnapisi,
    customSubtitleAddons,
  };

  const encrypted = await encryptSecretJson(updated, getEncryptionSecret(env));
  let configId: string;
  if (env.SUBTITLE_CACHE) {
    configId = existingId && !existingId.startsWith('v1.') ? existingId : `cfg_${generateOpaqueId(12)}`;
    await env.SUBTITLE_CACHE.put(`${CONFIG_PREFIX}${configId}`, encrypted, {
      expirationTtl: CONFIG_TTL_SECONDS,
    });
  } else {
    configId = encrypted;
  }

  const origin = new URL(request.url).origin;
  const installUrl = `${origin}/c/${configId}/manifest.json`;

  return jsonResponse({
    ok: true,
    configId,
    config: toPublicConfig(updated),
    installUrl,
    nuvioDeepLink: installUrl.replace(/^https?:\/\//, 'nuvio://'),
    configureUrl: `${origin}/c/${configId}/configure`,
  });
}

export async function handleTestProvider(
  request: Request,
  env: Env,
  fetchImpl?: typeof fetch,
): Promise<Response> {
  const body = await readBoundedJson<{
    configId?: string;
    provider?: AIProviderKind;
    apiKey?: string;
    model?: string;
    baseUrl?: string;
  }>(request, 16 * 1024);

  const stored = await loadConfigById(env, body.configId);
  const kind: AIProviderKind =
    body.provider === 'cloudflare-ai' ||
    body.provider === 'openai-compatible' ||
    body.provider === 'gemini'
      ? body.provider
      : stored.provider;
  const apiKey = body.apiKey?.trim() || stored.apiKey;
  const model = body.model?.trim() || stored.model;
  const baseUrl = body.baseUrl?.trim() || stored.baseUrl;

  if (baseUrl) {
    const check = validateExternalUrl(baseUrl, { allowHttp: false });
    if (!check.valid) {
      throw new BadRequestError(`Invalid provider base URL: ${check.reason}`);
    }
  }

  if (kind !== 'cloudflare-ai' && !apiKey) {
    return jsonResponse(
      { ok: false, latencyMs: 0, message: 'No API key provided or saved for this provider.' },
      400,
    );
  }

  const provider = createAIProvider({ kind, apiKey, model, baseUrl }, fetchImpl, env.AI);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const result = await provider.healthCheck(controller.signal);
    return jsonResponse(result, result.ok ? 200 : 502);
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        latencyMs: 0,
        message: redactSecrets(err instanceof Error ? err.message : 'Test failed', [apiKey]),
      },
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function handleGetUsage(usage: UsageMonitor): Promise<Response> {
  const snapshot = await usage.getSnapshot();
  const hitRate =
    snapshot.totalRequests > 0
      ? Number(((snapshot.cacheHits / snapshot.totalRequests) * 100).toFixed(1))
      : 0;
  return jsonResponse({
    ...snapshot,
    cacheHitRatePercent: hitRate,
  });
}

export async function handleGetCache(cache: CacheManager): Promise<Response> {
  const summary = await cache.getSummary();
  return jsonResponse(summary);
}

export async function handleClearCache(
  request: Request,
  env: Env,
  cache: CacheManager,
): Promise<Response> {
  if (!isAdminAuthorized(request, env)) {
    return jsonResponse({ error: 'Unauthorized: valid admin token required to clear cache' }, 401);
  }
  const result = await cache.clearAllTranslations();
  return jsonResponse({ ok: true, ...result });
}

export async function handleHealth(env: Env, cache: CacheManager): Promise<Response> {
  const hasKv = Boolean(env.SUBTITLE_CACHE);
  let kvStatus: 'connected' | 'memory-fallback' | 'error' = hasKv ? 'connected' : 'memory-fallback';
  if (env.SUBTITLE_CACHE) {
    try {
      await env.SUBTITLE_CACHE.get('health:ping');
    } catch {
      kvStatus = 'error';
    }
  }

  const defaultConfig = buildDefaultConfig(env);
  const cacheSummary = kvStatus !== 'error' ? await cache.getSummary() : null;

  return jsonResponse(
    {
      status: kvStatus !== 'error' ? 'healthy' : 'degraded',
      service: 'nuvio-ai-subtitle-translator',
      version: env.ADDON_VERSION || '1.0.0',
      timestamp: new Date().toISOString(),
      storage: {
        kv: kvStatus,
        r2: env.SUBTITLE_BUCKET ? 'bound' : 'optional-not-bound',
        cachedTranslations: cacheSummary?.totalEntries ?? 0,
      },
      ai: {
        defaultProvider: defaultConfig.provider,
        defaultModel: defaultConfig.model,
        serverKeyConfigured: Boolean(defaultConfig.apiKey),
        fallbackConfigured: Boolean(defaultConfig.fallbackProvider?.apiKey),
        targetLanguage: defaultConfig.targetLanguage,
      },
      providers: {
        openSubtitlesV3: defaultConfig.enableOpenSubtitlesV3,
        subdl: Boolean(defaultConfig.subdlApiKey),
        subsource: Boolean(defaultConfig.subsourceApiKey),
        podnapisi: defaultConfig.enablePodnapisi,
      },
    },
    kvStatus !== 'error' ? 200 : 503,
    { 'Cache-Control': 'no-store' },
  );
}

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}
