import type { ProviderConfig } from '../types.ts';
import {
  type AIProvider,
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  ProviderError,
} from './provider-interface.ts';
import { estimateTokenCount } from './openai-compatible.ts';

export const DEFAULT_CLOUDFLARE_AI_MODEL = '@cf/meta/llama-3.1-8b-instruct';

interface WorkersAiBinding {
  run(
    model: string,
    inputs: Record<string, unknown>,
  ): Promise<{ response?: string; choices?: Array<{ message?: { content?: string } }> } | string>;
}

/**
 * Built-in Cloudflare Workers AI provider (10,000 free neurons/day, no API key or credit card required).
 */
export class CloudflareWorkersAIProvider implements AIProvider {
  readonly kind = 'cloudflare-ai' as const;
  readonly model: string;
  private readonly aiBinding?: WorkersAiBinding;

  constructor(config: ProviderConfig, aiBinding?: unknown) {
    this.model = config.model || DEFAULT_CLOUDFLARE_AI_MODEL;
    this.aiBinding = aiBinding as WorkersAiBinding | undefined;
  }

  async complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse> {
    if (!this.aiBinding || typeof this.aiBinding.run !== 'function') {
      throw new ProviderError(
        'Cloudflare Workers AI binding (env.AI) is not attached. Redeploy with [ai] binding = "AI" in wrangler.toml.',
        { provider: this.kind, statusCode: 503, retryable: false },
      );
    }

    const startedAt = Date.now();
    try {
      const inputs: Record<string, unknown> = {
        messages: [
          { role: 'system', content: request.systemPrompt },
          { role: 'user', content: request.userPrompt },
        ],
        temperature: request.temperature ?? 0.25,
        max_tokens: Math.min(request.maxOutputTokens ?? 2048, 4096),
      };

      const raw = await this.aiBinding.run(this.model, inputs);
      const latencyMs = Date.now() - startedAt;

      const text =
        typeof raw === 'string'
          ? raw.trim()
          : (raw?.response ?? raw?.choices?.[0]?.message?.content ?? '').trim();

      if (!text) {
        throw new ProviderError('Cloudflare Workers AI returned empty completion', {
          provider: this.kind,
          retryable: true,
        });
      }

      return {
        text,
        promptTokens: estimateTokenCount(request.systemPrompt + request.userPrompt),
        completionTokens: estimateTokenCount(text),
        provider: this.kind,
        model: this.model,
        latencyMs,
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      const msg = err instanceof Error ? err.message : 'Cloudflare Workers AI error';
      throw new ProviderError(`Cloudflare AI error: ${msg}`, {
        provider: this.kind,
        retryable: /429|rate|timeout|temporar|50\d/i.test(msg),
      });
    }
  }

  async healthCheck(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const startedAt = Date.now();
    try {
      const res = await this.complete({
        systemPrompt: 'Respond with valid JSON only: {"ok":true}',
        userPrompt: 'Ping',
        maxOutputTokens: 20,
        temperature: 0,
        jsonMode: true,
      });
      return {
        ok: true,
        latencyMs: res.latencyMs,
        message: `Connected to Cloudflare Workers AI FREE (${this.model}, ${res.latencyMs}ms)`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: err instanceof Error ? err.message : 'Cloudflare AI test failed',
      };
    }
  }
}
