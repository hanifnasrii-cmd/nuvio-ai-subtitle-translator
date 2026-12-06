import type { TranslationStatus, UsageSnapshot } from '../types.ts';

/**
 * Token usage, cost estimation, cache-status breakdown, and provider request monitoring.
 * Prices are USD per 1,000,000 tokens (conservative published rates).
 */

const MODEL_PRICING_PER_MILLION: Record<string, { input: number; output: number }> = {
  'gemini-2.5-flash': { input: 0.15, output: 0.6 },
  'gemini-2.5-pro': { input: 1.25, output: 10.0 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4o': { input: 2.5, output: 10.0 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4.1': { input: 2.0, output: 8.0 },
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'claude-3-5-haiku': { input: 0.8, output: 4.0 },
};

const DEFAULT_PRICING = { input: 0.3, output: 1.2 };

export function estimateCostUsd(model: string, promptTokens: number, completionTokens: number): number {
  const lower = model.toLowerCase();
  let pricing = DEFAULT_PRICING;
  for (const [key, value] of Object.entries(MODEL_PRICING_PER_MILLION)) {
    if (lower.includes(key)) {
      pricing = value;
      break;
    }
  }
  const cost = (promptTokens / 1_000_000) * pricing.input + (completionTokens / 1_000_000) * pricing.output;
  return Number(cost.toFixed(6));
}

const USAGE_KV_KEY = 'metrics:usage';

function emptyUsage(): UsageSnapshot {
  return {
    totalRequests: 0,
    cacheHits: 0,
    newTranslations: 0,
    inProgress: 0,
    partialCompletions: 0,
    failedTranslations: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    estimatedCostUsd: 0,
    providerRequests: {},
    providerErrors: {},
    lastUpdatedAt: new Date().toISOString(),
  };
}

export class UsageMonitor {
  private readonly kv: KVNamespace;

  constructor(kv: KVNamespace) {
    this.kv = kv;
  }

  async getSnapshot(): Promise<UsageSnapshot> {
    const stored = await this.kv.get<UsageSnapshot>(USAGE_KV_KEY, 'json');
    return stored ?? emptyUsage();
  }

  async recordTranslationEvent(event: {
    status: TranslationStatus;
    promptTokens?: number;
    completionTokens?: number;
    estimatedCostUsd?: number;
    providerKey?: string;
    providerError?: boolean;
  }): Promise<void> {
    try {
      const current = await this.getSnapshot();
      current.totalRequests += 1;

      switch (event.status) {
        case 'cache-hit':
          current.cacheHits += 1;
          break;
        case 'new-translation':
          current.newTranslations += 1;
          break;
        case 'in-progress':
          current.inProgress += 1;
          break;
        case 'partially-completed':
          current.partialCompletions += 1;
          break;
        case 'failed':
          current.failedTranslations += 1;
          break;
      }

      if (event.promptTokens) current.totalPromptTokens += event.promptTokens;
      if (event.completionTokens) current.totalCompletionTokens += event.completionTokens;
      if (event.estimatedCostUsd) {
        current.estimatedCostUsd = Number((current.estimatedCostUsd + event.estimatedCostUsd).toFixed(6));
      }

      if (event.providerKey) {
        current.providerRequests[event.providerKey] =
          (current.providerRequests[event.providerKey] ?? 0) + 1;
        if (event.providerError) {
          current.providerErrors[event.providerKey] =
            (current.providerErrors[event.providerKey] ?? 0) + 1;
        }
      }

      current.lastUpdatedAt = new Date().toISOString();
      await this.kv.put(USAGE_KV_KEY, JSON.stringify(current));
    } catch {
      // Telemetry must never break subtitle delivery
    }
  }
}
