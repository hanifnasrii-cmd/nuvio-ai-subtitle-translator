import { describe, expect, it } from 'vitest';
import { CacheManager } from '../src/cache/cache-manager.ts';
import { UsageMonitor } from '../src/monitoring/usage.ts';
import { ResilientProviderRouter } from '../src/providers/factory.ts';
import { ProviderError } from '../src/providers/provider-interface.ts';
import { parseSubtitle } from '../src/subtitles/parser.ts';
import { translateSubtitle } from '../src/engine/translator.ts';
import { buildDefaultConfig } from '../src/routes/configuration.ts';
import { shortHash } from '../src/security/crypto.ts';
import {
  MockMalayAIProvider,
  createTestEnv,
  defaultMalayMockHandler,
  loadFixture,
} from './helpers.ts';

describe('AI Translation Engine: context, Malaysian localization, caching, concurrency, failover & checkpoints', () => {
  it('2, 3, 4, 5. Translates English idioms/sarcasm/hierarchy into natural Malaysian BM with persistent character profile & auto second-pass QA', async () => {
    const { env } = createTestEnv();
    const cache = new CacheManager(env.SUBTITLE_CACHE!, { r2: env.SUBTITLE_BUCKET });
    const usage = new UsageMonitor(env.SUBTITLE_CACHE!);
    const config = buildDefaultConfig(env);

    // First draft deliberately injects Indonesianisms so the second-pass QA editor MUST activate & clean them
    let draftCount = 0;
    const mockProvider = new MockMalayAIProvider({
      handler: (req) => {
        if (req.systemPrompt.includes('localization bible') || req.systemPrompt.includes('second-pass')) {
          return defaultMalayMockHandler(req);
        }
        draftCount++;
        const payload = JSON.parse(req.userPrompt) as {
          targetCuesToTranslate: Array<{ id: number; text: string }>;
        };
        return JSON.stringify({
          translations: payload.targetCuesToTranslate.map((c) => ({
            id: c.id,
            text:
              c.id === 1
                ? '[bunyi siren sayup]\n<i>Aku nggak mau ke kantor naik mobil banget, Detektif Vance.</i>'
                : defaultMalayMockHandler(req) && `Dialog semula jadi ${c.id}`,
          })),
        });
      },
    });

    const router = new ResilientProviderRouter(mockProvider, { retryPolicy: config.retryPolicy });
    const raw = loadFixture('english.srt');
    const parsed = parseSubtitle(raw);
    const contentHash = await shortHash(raw, 32);

    const result = await translateSubtitle({
      jobId: 'job-en-qa-1',
      mediaId: 'tt0133093',
      sourceContentHash: contentHash,
      parsed,
      config,
      cache,
      usage,
      providerRouter: router,
    });

    expect(draftCount).toBe(1);
    expect(result.status).toBe('new-translation');
    expect(result.chunksReviewed).toBe(1); // Second-pass QA automatically triggered!
    expect(result.content).not.toMatch(/\b(nggak|banget|kantor|mobil)\b/i);
    expect(result.content).toContain('tak');
    expect(result.content).toContain('pejabat');
    expect(result.content).toContain('kereta');

    // Persistent Character & Context profile stored for episode reuse
    const storedProfile = await cache.getContextProfile('tt0133093');
    expect(storedProfile).not.toBeNull();
    expect(storedProfile?.characters.some((c) => c.name === 'Detective Vance')).toBe(true);
  });

  it('6, 7. Handles large subtitle files (240 cues / long episode) across concurrent overlapping chunks with exact timestamp parity', async () => {
    const { env } = createTestEnv({
      DEFAULT_CHUNK_SIZE: '30',
      DEFAULT_CONTEXT_WINDOW: '3',
      DEFAULT_MAX_CONCURRENCY: '4',
    });
    const cache = new CacheManager(env.SUBTITLE_CACHE!, { r2: env.SUBTITLE_BUCKET });
    const usage = new UsageMonitor(env.SUBTITLE_CACHE!);
    const config = buildDefaultConfig(env);

    // Generate a 240-cue ~40-minute episode SRT
    const lines: string[] = [];
    for (let i = 1; i <= 240; i++) {
      const startSec = i * 10;
      const endSec = startSec + 4;
      const fmt = (s: number) => {
        const hh = String(Math.floor(s / 3600)).padStart(2, '0');
        const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
        const ss = String(s % 60).padStart(2, '0');
        return `${hh}:${mm}:${ss},000`;
      };
      lines.push(`${i}\n${fmt(startSec)} --> ${fmt(endSec)}\nEpisode dialogue line number ${i}.`);
    }
    const largeSrt = lines.join('\n\n') + '\n';
    const parsed = parseSubtitle(largeSrt);
    expect(parsed.cues).toHaveLength(240);

    const mockProvider = new MockMalayAIProvider();
    const router = new ResilientProviderRouter(mockProvider, { retryPolicy: config.retryPolicy });

    const result = await translateSubtitle({
      jobId: 'job-large-episode',
      mediaId: 'tt0944947:1:1',
      sourceContentHash: await shortHash(largeSrt, 32),
      parsed,
      config,
      cache,
      usage,
      providerRouter: router,
    });

    expect(result.cueCount).toBe(240);
    expect(result.chunksProcessed).toBe(8); // 240 / 30

    // Verify overlapping context was passed to interior chunks
    const chunkCalls = mockProvider.calls.filter((c) => c.userPrompt.includes('previousContextReadOnly'));
    expect(chunkCalls).toHaveLength(8);
    const secondChunkPayload = JSON.parse(chunkCalls[1]!.userPrompt) as {
      previousContextReadOnly: unknown[];
      followingContextReadOnly: unknown[];
    };
    expect(secondChunkPayload.previousContextReadOnly.length).toBe(3);
    expect(secondChunkPayload.followingContextReadOnly.length).toBe(3);

    // Verify exact cue count & timestamps after serialization
    const reparsed = parseSubtitle(result.content);
    expect(reparsed.cues).toHaveLength(240);
    expect(reparsed.cues[0]!.startTime).toBe(parsed.cues[0]!.startTime);
    expect(reparsed.cues[239]!.endTime).toBe(parsed.cues[239]!.endTime);
  });

  it('14. Reuses cached translation on identical content and invalidates when model or quality changes', async () => {
    const { env } = createTestEnv();
    const cache = new CacheManager(env.SUBTITLE_CACHE!);
    const usage = new UsageMonitor(env.SUBTITLE_CACHE!);
    const config = buildDefaultConfig(env);
    const mockProvider = new MockMalayAIProvider();
    const router = new ResilientProviderRouter(mockProvider, { retryPolicy: config.retryPolicy });

    const raw = loadFixture('korean.srt');
    const parsed = parseSubtitle(raw);
    const contentHash = await shortHash(raw, 32);

    const first = await translateSubtitle({
      jobId: 'job-cache-1',
      mediaId: 'tt10919420:1:1',
      sourceContentHash: contentHash,
      parsed,
      config,
      cache,
      usage,
      providerRouter: router,
    });
    expect(first.status).toBe('new-translation');
    const callsAfterFirst = mockProvider.calls.length;

    // Identical request => cache-hit, zero additional LLM calls
    const second = await translateSubtitle({
      jobId: 'job-cache-2',
      mediaId: 'tt10919420:1:1',
      sourceContentHash: contentHash,
      parsed,
      config,
      cache,
      usage,
      providerRouter: router,
    });
    expect(second.status).toBe('cache-hit');
    expect(mockProvider.calls.length).toBe(callsAfterFirst);
    expect(second.content).toBe(first.content);

    // Changing model invalidates cache key and runs new translation
    const changedModelConfig = { ...config, model: 'gemini-2.5-pro' };
    const third = await translateSubtitle({
      jobId: 'job-cache-3',
      mediaId: 'tt10919420:1:1',
      sourceContentHash: contentHash,
      parsed,
      config: changedModelConfig,
      cache,
      usage,
      providerRouter: router,
    });
    expect(third.status).toBe('new-translation');
    expect(third.cacheKey).not.toBe(first.cacheKey);
    expect(mockProvider.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('15, 19. Deduplicates concurrent identical translation requests so only one AI run executes', async () => {
    const { env } = createTestEnv();
    const cache = new CacheManager(env.SUBTITLE_CACHE!);
    const usage = new UsageMonitor(env.SUBTITLE_CACHE!);
    const config = buildDefaultConfig(env);

    let translationCalls = 0;
    const slowProvider = new MockMalayAIProvider({
      handler: async (req) => {
        if (req.userPrompt.includes('targetCuesToTranslate')) {
          translationCalls++;
          await new Promise((r) => setTimeout(r, 60));
        }
        return defaultMalayMockHandler(req);
      },
    });
    const router = new ResilientProviderRouter(slowProvider, { retryPolicy: config.retryPolicy });

    const raw = loadFixture('japanese.srt');
    const parsed = parseSubtitle(raw);
    const contentHash = await shortHash(raw, 32);

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        translateSubtitle({
          jobId: `job-dedupe-${n}`,
          mediaId: 'tt9999999',
          sourceContentHash: contentHash,
          parsed,
          config,
          cache,
          usage,
          providerRouter: router,
        }),
      ),
    );

    expect(translationCalls).toBe(1);
    for (const r of results) {
      expect(r.content).toBe(results[0]!.content);
    }
  });

  it('16, 17. Retries transient 429/503 errors with backoff and falls back to configured secondary AI provider', async () => {
    const { env } = createTestEnv();
    const cache = new CacheManager(env.SUBTITLE_CACHE!);
    const usage = new UsageMonitor(env.SUBTITLE_CACHE!);
    const config = {
      ...buildDefaultConfig(env),
      retryPolicy: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50, timeoutMs: 5000 },
    };

    // 1) Transient 429 succeeds on retry
    let primaryAttempts = 0;
    const flakyPrimary = new MockMalayAIProvider({
      handler: (req) => {
        if (req.userPrompt.includes('targetCuesToTranslate')) {
          primaryAttempts++;
          if (primaryAttempts <= 2) {
            throw new ProviderError('Rate limited', {
              provider: 'gemini',
              statusCode: 429,
              retryable: true,
              retryAfterMs: 10,
            });
          }
        }
        return defaultMalayMockHandler(req);
      },
    });

    const retryRouter = new ResilientProviderRouter(flakyPrimary, { retryPolicy: config.retryPolicy });
    const parsedEs = parseSubtitle(loadFixture('spanish.srt'));
    const retryRes = await translateSubtitle({
      jobId: 'job-retry',
      mediaId: 'tt1111111',
      sourceContentHash: await shortHash(loadFixture('spanish.srt'), 32),
      parsed: parsedEs,
      config,
      cache,
      usage,
      providerRouter: retryRouter,
    });
    expect(primaryAttempts).toBe(3);
    expect(retryRes.status).toBe('new-translation');

    // 2) Permanent failure on primary fails over cleanly to configured fallback OpenAI-compatible provider
    const deadPrimary = new MockMalayAIProvider({
      kind: 'gemini',
      model: 'gemini-2.5-flash',
      handler: () => {
        throw new ProviderError('Service unavailable', {
          provider: 'gemini',
          statusCode: 503,
          retryable: false,
        });
      },
    });
    const fallbackProvider = new MockMalayAIProvider({
      kind: 'openai-compatible',
      model: 'gpt-4o-mini',
    });

    const failoverRouter = new ResilientProviderRouter(deadPrimary, {
      fallback: fallbackProvider,
      retryPolicy: config.retryPolicy,
    });

    const parsedFr = parseSubtitle(loadFixture('french.srt'));
    const failoverRes = await translateSubtitle({
      jobId: 'job-failover',
      mediaId: 'tt2222222',
      sourceContentHash: await shortHash(loadFixture('french.srt'), 32),
      parsed: parsedFr,
      config,
      cache,
      usage,
      providerRouter: failoverRouter,
    });

    expect(failoverRes.providerUsed).toBe('openai-compatible');
    expect(failoverRes.modelUsed).toBe('gpt-4o-mini');
    expect(failoverRes.cueCount).toBe(3);
  });

  it('Resumes interrupted multi-chunk jobs from saved checkpoints without re-translating completed chunks', async () => {
    const { env } = createTestEnv({
      DEFAULT_CHUNK_SIZE: '10',
      DEFAULT_MAX_CONCURRENCY: '1',
    });
    const cache = new CacheManager(env.SUBTITLE_CACHE!);
    const usage = new UsageMonitor(env.SUBTITLE_CACHE!);
    const config = {
      ...buildDefaultConfig(env),
      retryPolicy: { maxRetries: 0, baseDelayMs: 5, maxDelayMs: 20, timeoutMs: 5000 },
    };

    const srt = Array.from({ length: 20 }, (_, i) => {
      const idx = i + 1;
      const s = String(idx).padStart(2, '0');
      return `${idx}\n00:00:${s},000 --> 00:00:${s},900\nLine number ${idx} for resume test.`;
    }).join('\n\n') + '\n';

    const parsed = parseSubtitle(srt);
    const hash = await shortHash(srt, 32);

    let chunkTranslationCalls = 0;
    const interruptOnceProvider = new MockMalayAIProvider({
      handler: (req) => {
        if (req.userPrompt.includes('targetCuesToTranslate')) {
          chunkTranslationCalls++;
          if (chunkTranslationCalls === 2) {
            throw new ProviderError('Simulated network drop on chunk 2', {
              provider: 'gemini',
              statusCode: 502,
              retryable: false,
            });
          }
        }
        return defaultMalayMockHandler(req);
      },
    });
    const router = new ResilientProviderRouter(interruptOnceProvider, {
      retryPolicy: config.retryPolicy,
    });

    // First run completes chunk 0, fails on chunk 1 -> records 'partially-completed' and never falsely succeeds
    await expect(
      translateSubtitle({
        jobId: 'job-resume-1',
        mediaId: 'tt3333333',
        sourceContentHash: hash,
        parsed,
        config,
        cache,
        usage,
        providerRouter: router,
      }),
    ).rejects.toThrow();

    const partialState = await cache.getJobState('job-resume-1');
    expect(partialState?.status).toBe('partially-completed');
    expect(partialState?.completedChunks).toBe(1);

    // Second run resumes directly at chunk 1 (only 1 new chunk call instead of 2!)
    const resumed = await translateSubtitle({
      jobId: 'job-resume-2',
      mediaId: 'tt3333333',
      sourceContentHash: hash,
      parsed,
      config,
      cache,
      usage,
      providerRouter: router,
    });

    expect(resumed.status).toBe('new-translation');
    expect(resumed.cueCount).toBe(20);
    // Call 1 = chunk 0 (succeeded), Call 2 = chunk 1 (failed), Call 3 = chunk 1 (resumed!)
    expect(chunkTranslationCalls).toBe(3);
  });

  it('Progressive fast-start translates opening cues immediately under tight budget and finishes remaining movie chunks in background', async () => {
    const { env } = createTestEnv({
      DEFAULT_CHUNK_SIZE: '30',
      DEFAULT_MAX_CONCURRENCY: '1',
    });
    const cache = new CacheManager(env.SUBTITLE_CACHE!);
    const usage = new UsageMonitor(env.SUBTITLE_CACHE!);
    const config = buildDefaultConfig(env);

    const srt =
      Array.from({ length: 90 }, (_, i) => {
        const idx = i + 1;
        const s = String(idx % 60).padStart(2, '0');
        const m = String(Math.floor(idx / 60)).padStart(2, '0');
        return `${idx}\n00:${m}:${s},000 --> 00:${m}:${s},900\nEnglish line ${idx}.`;
      }).join('\n\n') + '\n';

    const parsed = parseSubtitle(srt);
    const hash = await shortHash(srt, 32);

    // Chunk 0 completes fast (5ms), later chunks take 80ms so the 35ms budget flushes partial progress cleanly
    let chunkCalls = 0;
    const mockProvider = new MockMalayAIProvider({
      handler: async (req) => {
        if (req.userPrompt.includes('targetCuesToTranslate')) {
          chunkCalls++;
          await new Promise((r) => setTimeout(r, chunkCalls === 1 ? 5 : 80));
        }
        return defaultMalayMockHandler(req);
      },
    });
    const router = new ResilientProviderRouter(mockProvider, { retryPolicy: config.retryPolicy });

    const bgTasks: Array<Promise<unknown>> = [];

    // 1. Immediate first response returns opening 30 cues in Bahasa Melayu right away
    const first = await translateSubtitle({
      jobId: 'job-prog-1',
      mediaId: 'tt8888888',
      sourceContentHash: hash,
      parsed,
      config,
      cache,
      usage,
      providerRouter: router,
      progressive: {
        enabled: true,
        timeBudgetMs: 35,
        onBackgroundTask: (p) => bgTasks.push(p),
      },
    });

    expect(first.status).toBe('partially-completed');
    expect(first.cueCount).toBe(90);
    expect(first.content).toContain('Dialog Bahasa Melayu semula jadi untuk baris 1.');
    expect(first.content).toContain('Dialog Bahasa Melayu semula jadi untuk baris 30.');
    expect(bgTasks).toHaveLength(1);

    // 2. Wait for background continuation to finish translating all 90 cues
    await Promise.all(bgTasks);

    // 3. Subsequent request returns 100% complete Bahasa Melayu movie from cache
    const second = await translateSubtitle({
      jobId: 'job-prog-2',
      mediaId: 'tt8888888',
      sourceContentHash: hash,
      parsed,
      config,
      cache,
      usage,
      providerRouter: router,
      progressive: {
        enabled: true,
        timeBudgetMs: 35,
        onBackgroundTask: (p) => bgTasks.push(p),
      },
    });

    expect(second.status).toBe('cache-hit');
    expect(second.content).toContain('Dialog Bahasa Melayu semula jadi untuk baris 90.');
    expect(second.content).not.toContain('English line 90.');
  });
});
