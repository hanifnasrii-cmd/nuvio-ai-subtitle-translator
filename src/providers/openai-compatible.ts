import type { ProviderConfig } from '../types.ts';
import {
  type AIProvider,
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  ProviderError,
  isRetryableHttpStatus,
  parseRetryAfterMs,
} from './provider-interface.ts';
import { redactSecrets } from '../security/crypto.ts';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  error?: {
    message?: string;
    type?: string;
  };
}

export class OpenAICompatibleProvider implements AIProvider {
  readonly kind = 'openai-compatible' as const;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly customFetch?: typeof fetch;

  constructor(config: ProviderConfig, fetchImpl?: typeof fetch) {
    this.apiKey = config.apiKey;
    this.model = config.model || 'gpt-4o-mini';
    const inferredBase = inferBaseUrlFromKey(config.apiKey);
    this.baseUrl = (config.baseUrl || inferredBase || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
    this.customFetch = fetchImpl;
  }

  async complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse> {
    if (!this.apiKey) {
      throw new ProviderError('OpenAI-compatible API key is not configured', {
        provider: this.kind,
        statusCode: 401,
        retryable: false,
      });
    }

    const startedAt = Date.now();
    const endpoint = this.baseUrl.endsWith('/chat/completions')
      ? this.baseUrl
      : `${this.baseUrl}/chat/completions`;

    const body: Record<string, unknown> = {
      model: this.model,
      temperature: request.temperature ?? 0.25,
      messages: [
        { role: 'system', content: request.systemPrompt },
        { role: 'user', content: request.userPrompt },
      ],
    };

    if (request.maxOutputTokens) {
      body.max_tokens = request.maxOutputTokens;
    }

    if (request.jsonMode) {
      body.response_format = { type: 'json_object' };
    }

    let response: Response;
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      };
      const fn = this.customFetch;
      response = await (fn ? fn(endpoint, init) : globalThis.fetch(endpoint, init));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      throw new ProviderError(redactSecrets(`OpenAI-compatible request failed: ${msg}`, [this.apiKey]), {
        provider: this.kind,
        retryable: true,
      });
    }

    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      let errDetail = `HTTP ${response.status}`;
      try {
        const parsed = (await response.json()) as OpenAIChatResponse;
        if (parsed.error?.message) errDetail = parsed.error.message;
      } catch {
        // Ignore non-JSON error body
      }
      throw new ProviderError(
        redactSecrets(`OpenAI-compatible error (${response.status}): ${errDetail}`, [this.apiKey]),
        {
          provider: this.kind,
          statusCode: response.status,
          retryable: isRetryableHttpStatus(response.status),
          retryAfterMs,
        },
      );
    }

    const data = (await response.json()) as OpenAIChatResponse;
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) {
      throw new ProviderError('OpenAI-compatible provider returned empty completion', {
        provider: this.kind,
        retryable: true,
      });
    }

    return {
      text,
      promptTokens: data.usage?.prompt_tokens ?? estimateTokenCount(request.systemPrompt + request.userPrompt),
      completionTokens: data.usage?.completion_tokens ?? estimateTokenCount(text),
      provider: this.kind,
      model: this.model,
      latencyMs,
    };
  }

  async healthCheck(signal?: AbortSignal): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const startedAt = Date.now();
    try {
      const res = await this.complete({
        systemPrompt: 'Respond with valid JSON only: {"ok":true}',
        userPrompt: 'Ping',
        maxOutputTokens: 20,
        temperature: 0,
        jsonMode: true,
        signal,
      });
      return {
        ok: true,
        latencyMs: res.latencyMs,
        message: `Connected to ${this.model} (${res.latencyMs}ms)`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: redactSecrets(err instanceof Error ? err.message : 'Connection failed', [this.apiKey]),
      };
    }
  }
}

export function estimateTokenCount(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.8));
}

function inferBaseUrlFromKey(apiKey: string): string | undefined {
  const key = apiKey.trim();
  if (key.startsWith('github_pat_') || key.startsWith('ghp_') || key.startsWith('gho_')) {
    return 'https://models.github.ai/inference';
  }
  if (key.startsWith('gsk_')) {
    return 'https://api.groq.com/openai/v1';
  }
  if (key.startsWith('sk-or-')) {
    return 'https://openrouter.ai/api/v1';
  }
  return undefined;
}
