import fs from 'node:fs';
import path from 'node:path';
import type { AIProvider, LLMCompletionRequest, LLMCompletionResponse } from '../src/providers/provider-interface.ts';
import type { Env } from '../src/types.ts';

export function loadFixture(name: string): string {
  return fs.readFileSync(path.resolve('tests/fixtures', name), 'utf8');
}

export class MemoryKVNamespace {
  readonly store = new Map<string, { value: string; expiresAt?: number }>();

  async get(key: string, type?: string): Promise<unknown> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    if (type === 'json') {
      return JSON.parse(entry.value);
    }
    return entry.value;
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    const expiresAt = options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : undefined;
    this.store.set(key, { value, expiresAt });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

export class MemoryR2Bucket {
  readonly objects = new Map<string, string>();

  async get(key: string): Promise<{ text: () => Promise<string> } | null> {
    const val = this.objects.get(key);
    if (val === undefined) return null;
    return { text: async () => val };
  }

  async put(key: string, value: string): Promise<void> {
    this.objects.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

export function createTestEnv(overrides: Partial<Env> = {}): {
  env: Env;
  kv: MemoryKVNamespace;
  r2: MemoryR2Bucket;
} {
  const kv = new MemoryKVNamespace();
  const r2 = new MemoryR2Bucket();
  const env: Env = {
    SUBTITLE_CACHE: kv as unknown as KVNamespace,
    SUBTITLE_BUCKET: r2 as unknown as R2Bucket,
    ADDON_VERSION: '1.0.0',
    DEFAULT_TARGET_LANGUAGE: 'msa',
    DEFAULT_AI_PROVIDER: 'gemini',
    DEFAULT_AI_MODEL: 'gemini-2.5-flash',
    DEFAULT_QUALITY: 'balanced',
    DEFAULT_CHUNK_SIZE: '35',
    DEFAULT_CONTEXT_WINDOW: '4',
    DEFAULT_MAX_CONCURRENCY: '3',
    CACHE_TTL_SECONDS: '86400',
    ENABLE_BACKGROUND_PREWARM: 'false',
    OPENSUBTITLES_V3_ENABLED: 'true',
    AI_API_KEY: 'test-secret-api-key-1234567890',
    CONFIG_ENCRYPTION_SECRET: 'test-encryption-secret-for-unit-tests',
    ADMIN_API_TOKEN: 'super-secret-admin-token',
    ...overrides,
  };
  return { env, kv, r2 };
}

/**
 * Deterministic mock AI provider simulating realistic Malaysian Bahasa Melayu localization,
 * context profile generation, and second-pass QA review without external network flakiness.
 */
export class MockMalayAIProvider implements AIProvider {
  readonly kind: 'gemini' | 'openai-compatible';
  readonly model: string;
  calls: LLMCompletionRequest[] = [];
  private handler: (req: LLMCompletionRequest, callIndex: number) => Promise<string> | string;

  constructor(options?: {
    kind?: 'gemini' | 'openai-compatible';
    model?: string;
    handler?: (req: LLMCompletionRequest, callIndex: number) => Promise<string> | string;
  }) {
    this.kind = options?.kind ?? 'gemini';
    this.model = options?.model ?? 'gemini-2.5-flash';
    this.handler = options?.handler ?? defaultMalayMockHandler;
  }

  async complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const text = await this.handler(request, idx);
    return {
      text,
      promptTokens: Math.ceil((request.systemPrompt.length + request.userPrompt.length) / 4),
      completionTokens: Math.ceil(text.length / 4),
      provider: this.kind,
      model: this.model,
      latencyMs: 12,
    };
  }

  async healthCheck(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    return { ok: true, latencyMs: 5, message: `Mock ${this.model} OK` };
  }
}

export function defaultMalayMockHandler(req: LLMCompletionRequest): string {
  // 1. Context builder call
  if (req.systemPrompt.includes('localization bible')) {
    return JSON.stringify({
      detectedSourceLanguage: 'eng',
      detectedSourceLanguageName: 'English',
      genreTone: 'Crime thriller with sharp sarcasm',
      summary: 'Detective Vance and a junior officer argue urgently before a tense raid.',
      characters: [
        {
          name: 'Detective Vance',
          preferredPronounSelf: 'aku',
          preferredPronounAddress: 'kau',
          formality: 'casual',
          speechStyle: 'Blunt, sarcastic veteran detective',
          relationships: 'Superior to junior officer',
        },
        {
          name: 'Officer',
          preferredPronounSelf: 'saya',
          preferredPronounAddress: 'tuan',
          formality: 'formal',
          speechStyle: 'Respectful and urgent',
          relationships: 'Subordinate to Detective Vance',
        },
      ],
      glossary: {
        'Detective Vance': 'Detektif Vance',
      },
    });
  }

  // 2. Second-pass QA review call
  if (req.systemPrompt.includes('second-pass quality review')) {
    const input = JSON.parse(req.userPrompt) as {
      cues: Array<{ id: number; source: string; draft: string }>;
    };
    return JSON.stringify({
      translations: input.cues.map((c) => ({
        id: c.id,
        text: c.draft
          .replace(/\bnggak\b/gi, 'tak')
          .replace(/\bbanget\b/gi, 'sangat')
          .replace(/\bmobil\b/gi, 'kereta')
          .replace(/\brumah sakit\b/gi, 'hospital')
          .replace(/\bkantor\b/gi, 'pejabat')
          .replace(/\bgimana\b/gi, 'macam mana') || `Terjemahan semula baris ${c.id}`,
      })),
    });
  }

  // 3. Standard chunk translation call
  const payload = JSON.parse(req.userPrompt) as {
    targetCuesToTranslate: Array<{ id: number; text: string }>;
  };

  return JSON.stringify({
    translations: payload.targetCuesToTranslate.map((cue) => ({
      id: cue.id,
      text: localizeMockLine(cue.text, cue.id),
    })),
  });
}

function localizeMockLine(text: string, id: number): string {
  // Preserve ASS override tags like {\an8}{\i1}...{\i0}
  const assLeading = text.match(/^((?:\{[^}]*\})+)/)?.[1] ?? '';
  const assTrailing = text.match(/((?:\{[^}]*\})+)$/)?.[1] ?? '';
  const core = text.slice(assLeading.length, assTrailing ? text.length - assTrailing.length : undefined);

  if (core.includes('pull my leg')) {
    return '[bunyi siren sayup kedengaran]\n<i>Jangan nak bergurau dengan saya, Detektif Vance.</i>';
  }
  if (core.includes('kidding')) {
    return '- Kau ingat aku main-main ke?\n- Wah, hebat betul. Seorang lagi bijak pandai berlencana.';
  }
  if (core.includes('up in smoke')) {
    return 'Tuan, kalau kita tak bergerak sekarang,\nkeseluruhan operasi ni akan musnah begitu saja.';
  }
  if (core.includes('Cross me')) {
    return 'Dengar sini, budak. Kalau kau khianati aku sekali lagi,\nkau akan menyesal seumur hidup.';
  }
  if (core.includes('\\N')) {
    return `${assLeading}Dengar betul-betul, Haris, ini bukan latihan.\\NBergerak sekarang juga!${assTrailing}`;
  }
  if (core.includes('muscle')) {
    return `${assLeading}Tunggu dulu, jangan bergerak langsung!${assTrailing}`;
  }
  if (core.includes('Break a leg')) {
    return 'Semoga berjaya malam ni, kawan!';
  }

  return `${assLeading}Dialog Bahasa Melayu semula jadi untuk baris ${id}.${assTrailing}`;
}
