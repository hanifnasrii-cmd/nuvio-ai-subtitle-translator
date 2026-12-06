import type { AddonConfig, ProviderConfig, RetryPolicy } from '../types.ts';
import {
  type AIProvider,
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  ProviderError,
} from './provider-interface.ts';
import { CloudflareWorkersAIProvider } from './cloudflare-ai.ts';
import { GeminiProvider } from './gemini.ts';
import { OpenAICompatibleProvider } from './openai-compatible.ts';

export function createAIProvider(
  config: ProviderConfig,
  fetchImpl?: typeof fetch,
  aiBinding?: unknown,
): AIProvider {
  switch (config.kind) {
    case 'cloudflare-ai':
      return new CloudflareWorkersAIProvider(config, aiBinding);
    case 'gemini':
      return new GeminiProvider(config, fetchImpl);
    case 'openai-compatible':
      return new OpenAICompatibleProvider(config, fetchImpl);
  }
}

interface BreakerState {
  failures: number;
  openUntil: number;
}

const FAILURE_THRESHOLD = 4;
const COOLDOWN_MS = 30_000;

/**
 * Per-provider circuit breaker + retry with exponential backoff + explicit fallback provider orchestration.
 * Never silently downgrades to an unconfigured or low-quality engine.
 */
export class ResilientProviderRouter {
  private readonly primary: AIProvider;
  private readonly fallback?: AIProvider;
  private readonly retryPolicy: RetryPolicy;
  private readonly breakers = new Map<string, BreakerState>();
  private readonly onProviderEvent?: (event: {
    providerKey: string;
    ok: boolean;
  }) => void;

  constructor(
    primary: AIProvider,
    options: {
      fallback?: AIProvider;
      retryPolicy: RetryPolicy;
      onProviderEvent?: (event: { providerKey: string; ok: boolean }) => void;
    },
  ) {
    this.primary = primary;
    this.fallback = options.fallback;
    this.retryPolicy = options.retryPolicy;
    this.onProviderEvent = options.onProviderEvent;
  }

  static fromConfig(
    config: AddonConfig,
    options?: {
      fetchImpl?: typeof fetch;
      aiBinding?: unknown;
      onProviderEvent?: (event: { providerKey: string; ok: boolean }) => void;
    },
  ): ResilientProviderRouter {
    const primary = createAIProvider(
      {
        kind: config.provider,
        apiKey: config.apiKey,
        model: config.model,
        baseUrl: config.baseUrl,
      },
      options?.fetchImpl,
      options?.aiBinding,
    );

    const fallback =
      config.fallbackProvider &&
      (config.fallbackProvider.kind === 'cloudflare-ai' || config.fallbackProvider.apiKey)
        ? createAIProvider(config.fallbackProvider, options?.fetchImpl, options?.aiBinding)
        : undefined;

    return new ResilientProviderRouter(primary, {
      fallback,
      retryPolicy: config.retryPolicy,
      onProviderEvent: options?.onProviderEvent,
    });
  }

  async complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse> {
    const primaryKey = `${this.primary.kind}:${this.primary.model}`;

    if (!this.isBreakerOpen(primaryKey)) {
      try {
        const res = await this.executeWithRetry(this.primary, primaryKey, request);
        this.recordSuccess(primaryKey);
        return res;
      } catch (err) {
        this.recordFailure(primaryKey);
        if (!this.fallback) {
          throw err;
        }
        // Only fall back to configured secondary LLM provider
      }
    } else if (!this.fallback) {
      throw new ProviderError(`Circuit breaker open for ${primaryKey}; try again shortly`, {
        provider: this.primary.kind,
        retryable: true,
      });
    }

    const fallbackKey = `${this.fallback!.kind}:${this.fallback!.model}`;
    if (this.isBreakerOpen(fallbackKey)) {
      throw new ProviderError('Both primary and fallback AI providers are temporarily unavailable', {
        provider: this.fallback!.kind,
        retryable: true,
      });
    }

    try {
      const res = await this.executeWithRetry(this.fallback!, fallbackKey, request);
      this.recordSuccess(fallbackKey);
      return res;
    } catch (err) {
      this.recordFailure(fallbackKey);
      throw err;
    }
  }

  private async executeWithRetry(
    provider: AIProvider,
    providerKey: string,
    request: LLMCompletionRequest,
  ): Promise<LLMCompletionResponse> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.retryPolicy.maxRetries; attempt++) {
      if (request.signal?.aborted) {
        throw new Error('Translation job was cancelled');
      }

      const timeoutController = new AbortController();
      const timeoutId = setTimeout(() => timeoutController.abort(), this.retryPolicy.timeoutMs);

      const onParentAbort = () => timeoutController.abort();
      request.signal?.addEventListener('abort', onParentAbort, { once: true });

      try {
        const result = await provider.complete({
          ...request,
          signal: timeoutController.signal,
        });
        this.onProviderEvent?.({ providerKey, ok: true });
        return result;
      } catch (err) {
        lastError = err;
        this.onProviderEvent?.({ providerKey, ok: false });

        const isCancelledByCaller = Boolean(request.signal?.aborted);
        if (isCancelledByCaller) {
          throw new Error('Translation job was cancelled');
        }

        const retryable = err instanceof ProviderError ? err.retryable : true;
        if (!retryable || attempt === this.retryPolicy.maxRetries) {
          throw err;
        }

        const retryAfterMs = err instanceof ProviderError ? err.retryAfterMs : undefined;
        const backoff = Math.min(
          this.retryPolicy.maxDelayMs,
          this.retryPolicy.baseDelayMs * Math.pow(2, attempt),
        );
        const jitter = Math.floor(Math.random() * 250);
        const waitMs = retryAfterMs ?? backoff + jitter;
        await sleep(waitMs, request.signal);
      } finally {
        clearTimeout(timeoutId);
        request.signal?.removeEventListener('abort', onParentAbort);
      }
    }

    throw lastError instanceof Error ? lastError : new Error('AI provider failed after retries');
  }

  private isBreakerOpen(key: string): boolean {
    const state = this.breakers.get(key);
    if (!state) return false;
    if (Date.now() >= state.openUntil) {
      this.breakers.delete(key);
      return false;
    }
    return state.failures >= FAILURE_THRESHOLD;
  }

  private recordSuccess(key: string): void {
    this.breakers.delete(key);
  }

  private recordFailure(key: string): void {
    const current = this.breakers.get(key) ?? { failures: 0, openUntil: 0 };
    current.failures += 1;
    if (current.failures >= FAILURE_THRESHOLD) {
      current.openUntil = Date.now() + COOLDOWN_MS;
    }
    this.breakers.set(key, current);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Translation job was cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Translation job was cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
