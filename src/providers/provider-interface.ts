import type { AIProviderKind, RetryPolicy } from '../types.ts';

export interface LLMCompletionRequest {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxOutputTokens?: number;
  jsonMode?: boolean;
  signal?: AbortSignal;
}

export interface LLMCompletionResponse {
  text: string;
  promptTokens: number;
  completionTokens: number;
  provider: AIProviderKind;
  model: string;
  latencyMs: number;
}

export interface AIProvider {
  readonly kind: AIProviderKind;
  readonly model: string;
  complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse>;
  healthCheck(signal?: AbortSignal): Promise<{ ok: boolean; latencyMs: number; message: string }>;
}

export class ProviderError extends Error {
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly provider: AIProviderKind;

  constructor(
    message: string,
    options: {
      provider: AIProviderKind;
      statusCode?: number;
      retryable: boolean;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.name = 'ProviderError';
    this.provider = options.provider;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 3,
  baseDelayMs: 750,
  maxDelayMs: 12_000,
  timeoutMs: 45_000,
};

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 30_000);
  }
  const dateMs = Date.parse(headerValue);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(delta, 30_000);
  }
  return undefined;
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Extracts valid JSON from an LLM response that may be wrapped in markdown fences
 * or preceded by stray whitespace.
 */
export function extractJsonPayload<T>(raw: string): T {
  const trimmed = raw.trim();

  // Direct parse first
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Strip ```json ... ``` fences
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim()) as T;
    }

    // Extract outermost {...} or [...]
    const firstObj = trimmed.indexOf('{');
    const lastObj = trimmed.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      return JSON.parse(trimmed.slice(firstObj, lastObj + 1)) as T;
    }

    const firstArr = trimmed.indexOf('[');
    const lastArr = trimmed.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      return JSON.parse(trimmed.slice(firstArr, lastArr + 1)) as T;
    }

    throw new Error('Model response did not contain valid JSON');
  }
}
