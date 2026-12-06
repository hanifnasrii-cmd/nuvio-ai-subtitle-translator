import type { ProviderConfig } from '../types.ts';
import {
  type AIProvider,
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  ProviderError,
  isRetryableHttpStatus,
  parseRetryAfterMs,
} from './provider-interface.ts';
import { estimateTokenCount } from './openai-compatible.ts';
import { redactSecrets } from '../security/crypto.ts';

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const VERTEX_EXPRESS_BASE_URL = 'https://aiplatform.googleapis.com/v1/publishers/google';

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

/**
 * Movie & TV subtitles routinely include fictional conflict, thriller threats,
 * and colloquial profanity; BLOCK_NONE prevents false-positive blocks on cinema dialogue.
 */
const CINEMA_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
];

export class GeminiProvider implements AIProvider {
  readonly kind = 'gemini' as const;
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly isVertexExpressKey: boolean;
  private readonly customFetch?: typeof fetch;

  constructor(config: ProviderConfig, fetchImpl?: typeof fetch) {
    this.apiKey = config.apiKey;
    this.model = config.model || 'gemini-2.5-flash';
    this.isVertexExpressKey = this.apiKey.startsWith('AQ.');
    const defaultBase = this.isVertexExpressKey ? VERTEX_EXPRESS_BASE_URL : DEFAULT_GEMINI_BASE_URL;
    this.baseUrl = (config.baseUrl || defaultBase).replace(/\/+$/, '');
    this.customFetch = fetchImpl;
  }

  async complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse> {
    if (!this.apiKey) {
      throw new ProviderError('Google Gemini API key is not configured', {
        provider: this.kind,
        statusCode: 401,
        retryable: false,
      });
    }

    const startedAt = Date.now();
    const modelPath = this.model.startsWith('models/') ? this.model : `models/${this.model}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    let endpoint = `${this.baseUrl}/${modelPath}:generateContent`;
    if (this.isVertexExpressKey) {
      endpoint = `${endpoint}?key=${encodeURIComponent(this.apiKey)}`;
    } else {
      headers['x-goog-api-key'] = this.apiKey;
    }

    const generationConfig: Record<string, unknown> = {
      temperature: request.temperature ?? 0.25,
    };
    if (request.maxOutputTokens) {
      generationConfig.maxOutputTokens = request.maxOutputTokens;
    }
    if (request.jsonMode) {
      generationConfig.responseMimeType = 'application/json';
    }
    // Disable reasoning overhead on Gemini 2.5 Flash so subtitle batches return in 2-3s without truncating JSON
    if (/gemini-2\.5-flash/i.test(this.model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const payload = {
      systemInstruction: {
        parts: [{ text: request.systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: request.userPrompt }],
        },
      ],
      generationConfig,
      safetySettings: CINEMA_SAFETY_SETTINGS,
    };

    let response: Response;
    try {
      const init: RequestInit = {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: request.signal,
      };
      // Invoke globalThis.fetch unbound so Cloudflare Workers workerd never throws Illegal invocation
      const fn = this.customFetch;
      response = await (fn ? fn(endpoint, init) : globalThis.fetch(endpoint, init));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      throw new ProviderError(redactSecrets(`Gemini request failed: ${msg}`, [this.apiKey]), {
        provider: this.kind,
        retryable: true,
      });
    }

    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      let errDetail = `HTTP ${response.status}`;
      try {
        const parsed = (await response.json()) as GeminiResponse;
        if (parsed.error?.message) errDetail = parsed.error.message;
      } catch {
        // Ignore non-JSON error body
      }
      throw new ProviderError(
        redactSecrets(`Gemini error (${response.status}): ${errDetail}`, [this.apiKey]),
        {
          provider: this.kind,
          statusCode: response.status,
          retryable: isRetryableHttpStatus(response.status),
          retryAfterMs,
        },
      );
    }

    const data = (await response.json()) as GeminiResponse;
    const candidate = data.candidates?.[0];
    const text = candidate?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('')
      .trim();

    if (!text) {
      throw new ProviderError(
        `Gemini returned empty completion (finishReason=${candidate?.finishReason ?? 'unknown'})`,
        {
          provider: this.kind,
          retryable: candidate?.finishReason !== 'SAFETY',
        },
      );
    }

    return {
      text,
      promptTokens:
        data.usageMetadata?.promptTokenCount ?? estimateTokenCount(request.systemPrompt + request.userPrompt),
      completionTokens: data.usageMetadata?.candidatesTokenCount ?? estimateTokenCount(text),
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
        message: `Connected to Gemini ${this.model} (${res.latencyMs}ms)`,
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
