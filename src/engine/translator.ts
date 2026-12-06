import type {
  AddonConfig,
  ContextProfile,
  ParsedSubtitle,
  SubtitleCue,
  TranslationResult,
} from '../types.ts';
import type { CacheManager } from '../cache/cache-manager.ts';
import type { UsageMonitor } from '../monitoring/usage.ts';
import { ResilientProviderRouter } from '../providers/factory.ts';
import { extractJsonPayload } from '../providers/provider-interface.ts';
import { serializeSubtitle } from '../subtitles/serializer.ts';
import { validateTranslatedSubtitles } from '../subtitles/validator.ts';
import { getOrBuildContextProfile } from './context.ts';
import {
  PROMPT_VERSION,
  buildChunkTranslationUserPrompt,
  buildLocalizationSystemPrompt,
  detectSourceLanguageHeuristic,
} from './localization.ts';
import { reviewTranslatedChunk } from './quality-review.ts';
import { estimateCostUsd } from '../monitoring/usage.ts';

interface ChunkSlice {
  chunkIndex: number;
  previousContext: SubtitleCue[];
  targetCues: SubtitleCue[];
  followingContext: SubtitleCue[];
}

interface ChunkTranslationPayload {
  translations?: Array<{ id?: number | string; text?: string }>;
}

/** In-isolate deduplication map so concurrent requests for identical subtitles share one run */
const inflightByCacheKey = new Map<string, Promise<TranslationResult>>();

export function createContextualChunks(
  cues: SubtitleCue[],
  chunkSize: number,
  contextWindow: number,
): ChunkSlice[] {
  const safeChunkSize = Math.max(5, Math.min(100, chunkSize));
  const safeWindow = Math.max(0, Math.min(12, contextWindow));
  const chunks: ChunkSlice[] = [];

  for (let start = 0; start < cues.length; start += safeChunkSize) {
    const end = Math.min(cues.length, start + safeChunkSize);
    chunks.push({
      chunkIndex: chunks.length,
      previousContext: cues.slice(Math.max(0, start - safeWindow), start),
      targetCues: cues.slice(start, end),
      followingContext: cues.slice(end, Math.min(cues.length, end + safeWindow)),
    });
  }

  return chunks;
}

export interface TranslateSubtitleParams {
  jobId: string;
  mediaId: string;
  sourceContentHash: string;
  sourceLangHint?: string;
  parsed: ParsedSubtitle;
  config: AddonConfig;
  cache: CacheManager;
  usage: UsageMonitor;
  providerRouter?: ResilientProviderRouter;
  fetchImpl?: typeof fetch;
  aiBinding?: unknown;
  signal?: AbortSignal;
  /**
   * When set (e.g. during live Nuvio playback with Cloudflare ExecutionContext),
   * immediately translates the first batch so Malay subtitles appear within seconds,
   * and continues translating all remaining chunks to completion in the background.
   */
  progressive?: {
    enabled: boolean;
    onBackgroundTask: (promise: Promise<unknown>) => void;
  };
}

/**
 * Full high-performance subtitle translation pipeline:
 * - Content-hash cache lookup
 * - Concurrent request deduplication
 * - Persistent character & context profile
 * - Overlapping contextual chunks with bounded concurrency & early-cue prioritization
 * - Progressive fast-start (translate opening cues first, finish full movie in background)
 * - Checkpoint persistence & resume on interruption
 * - Second-pass quality review & strict structural validation
 */
export async function translateSubtitle(params: TranslateSubtitleParams): Promise<TranslationResult> {
  const startedAt = Date.now();
  const { parsed, config, cache, usage } = params;

  if (parsed.cues.length === 0) {
    throw new Error('Subtitle file contains no valid dialogue cues');
  }

  const detectedHint =
    params.sourceLangHint && params.sourceLangHint !== 'und'
      ? params.sourceLangHint
      : detectSourceLanguageHeuristic(parsed.cues).code;

  const cacheKey = await cache.buildTranslationCacheKey({
    sourceContentHash: params.sourceContentHash,
    sourceLang: detectedHint,
    targetLang: config.targetLanguage,
    model: config.model,
    promptVersion: PROMPT_VERSION,
    quality: config.quality,
  });

  // 1. Check persistent cache first (100% complete movie/episode)
  const cached = await cache.getTranslation(cacheKey);
  if (cached) {
    await usage.recordTranslationEvent({ status: 'cache-hit' });
    await cache.putJobState({
      jobId: params.jobId,
      status: 'cache-hit',
      totalChunks: 0,
      completedChunks: 0,
      cacheKey,
      detectedSourceLanguage: cached.meta.detectedSourceLanguage,
      providerUsed: cached.meta.providerUsed,
      modelUsed: cached.meta.modelUsed,
      reviewedChunks: 0,
      updatedAt: Date.now(),
    });
    return {
      content: cached.content,
      format: cached.meta.format,
      status: 'cache-hit',
      cacheKey,
      detectedSourceLanguage: cached.meta.detectedSourceLanguage,
      cueCount: cached.meta.cueCount,
      chunksProcessed: 0,
      chunksReviewed: 0,
      providerUsed: cached.meta.providerUsed,
      modelUsed: cached.meta.modelUsed,
      promptTokens: 0,
      completionTokens: 0,
      estimatedCostUsd: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  if (config.provider !== 'cloudflare-ai' && !config.apiKey) {
    throw new Error('AI provider API key is not configured. Open /configure to add your API key.');
  }

  const chunks = createContextualChunks(parsed.cues, config.chunkSize, config.contextWindow);

  // 2. Progressive Fast-Start for multi-chunk files during live playback:
  //    Translate chunk 0 immediately (~2-4s) + merge any already-completed checkpoints,
  //    return a valid playable subtitle right away, and finish remaining chunks in background!
  if (params.progressive?.enabled && chunks.length > 1) {
    return runProgressiveFastStart({
      ...params,
      cacheKey,
      chunks,
      detectedHint,
      startedAt,
      onBackgroundTask: params.progressive.onBackgroundTask,
    });
  }

  // 3. Request deduplication for concurrent requests on identical subtitle
  const existingInflight = inflightByCacheKey.get(cacheKey);
  if (existingInflight) {
    await usage.recordTranslationEvent({ status: 'in-progress' });
    return existingInflight;
  }

  const workPromise = runTranslationPipeline({
    ...params,
    cacheKey,
    startedAt,
  });

  inflightByCacheKey.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    inflightByCacheKey.delete(cacheKey);
  }
}

async function runProgressiveFastStart(
  params: TranslateSubtitleParams & {
    cacheKey: string;
    chunks: ChunkSlice[];
    detectedHint: string;
    startedAt: number;
    onBackgroundTask: (promise: Promise<unknown>) => void;
  },
): Promise<TranslationResult> {
  const { parsed, config, cache, usage, cacheKey, chunks, detectedHint, startedAt } = params;

  const providerRouter =
    params.providerRouter ??
    ResilientProviderRouter.fromConfig(config, {
      fetchImpl: params.fetchImpl,
      aiBinding: params.aiBinding,
    });

  // Collect all already-completed chunk checkpoints (if background job is already midway)
  const translatedByCue = new Map<number, string>();
  let completedChunksCount = 0;

  const checkpoints = await Promise.all(
    chunks.map((c) => cache.getChunkCheckpoint(cacheKey, c.chunkIndex)),
  );
  for (let i = 0; i < chunks.length; i++) {
    const ckpt = checkpoints[i];
    if (ckpt && Object.keys(ckpt).length === chunks[i]!.targetCues.length) {
      completedChunksCount++;
      for (const [k, v] of Object.entries(ckpt)) {
        translatedByCue.set(Number(k), v);
      }
    }
  }

  // If chunk 0 isn't translated yet, translate chunk 0 immediately (~2-4s) so subtitles appear right away!
  let promptTokens = 0;
  let completionTokens = 0;
  let providerUsed = config.provider;
  let modelUsed = config.model;

  if (!checkpoints[0] || Object.keys(checkpoints[0]).length !== chunks[0]!.targetCues.length) {
    const quickProfile: ContextProfile =
      (await cache.getContextProfile(params.mediaId)) ?? {
        mediaId: params.mediaId,
        detectedSourceLanguage: detectedHint,
        detectedSourceLanguageName: detectSourceLanguageHeuristic(parsed.cues).name,
        genreTone: 'Natural cinematic dialogue',
        summary: 'Progressive subtitle localization starting from opening scene.',
        characters: [],
        glossary: {},
        createdAt: new Date().toISOString(),
      };

    const systemPrompt = buildLocalizationSystemPrompt(config.targetLanguage, parsed.format, quickProfile);
    const chunk0 = chunks[0]!;
    const userPrompt = buildChunkTranslationUserPrompt({
      previousContext: chunk0.previousContext,
      targetCues: chunk0.targetCues,
      followingContext: chunk0.followingContext,
    });

    const response = await providerRouter.complete({
      systemPrompt,
      userPrompt,
      temperature: 0.25,
      maxOutputTokens: Math.min(12000, Math.max(2000, chunk0.targetCues.length * 120)),
      jsonMode: true,
      signal: params.signal,
    });

    providerUsed = response.provider;
    modelUsed = response.model;
    promptTokens += response.promptTokens;
    completionTokens += response.completionTokens;

    const parsedJson = extractJsonPayload<ChunkTranslationPayload>(response.text);
    const chunk0Checkpoint: Record<string, string> = {};
    for (const entry of parsedJson.translations ?? []) {
      const id = Number(entry.id);
      if (Number.isInteger(id) && typeof entry.text === 'string' && entry.text.trim().length > 0) {
        translatedByCue.set(id, entry.text);
        chunk0Checkpoint[String(id)] = entry.text;
      }
    }

    if (Object.keys(chunk0Checkpoint).length === chunk0.targetCues.length) {
      await cache.putChunkCheckpoint(cacheKey, 0, chunk0Checkpoint);
      completedChunksCount++;
    }
  }

  // Trigger full background completion for ALL remaining chunks until the end of the movie
  if (!inflightByCacheKey.has(cacheKey)) {
    const bgPromise = runTranslationPipeline({
      ...params,
      signal: undefined, // Never cancel background continuation when initial HTTP response finishes
      cacheKey,
      startedAt,
    }).catch(() => {
      // Errors recorded inside job state by runTranslationPipeline
    });
    inflightByCacheKey.set(cacheKey, bgPromise as Promise<TranslationResult>);
    params.onBackgroundTask(
      bgPromise.finally(() => {
        inflightByCacheKey.delete(cacheKey);
      }),
    );
  }

  // Assemble immediately playable subtitle: translated Malay cues so far + original fallback for pending tail
  const mergedCues: SubtitleCue[] = parsed.cues.map((srcCue) => ({
    ...srcCue,
    text: translatedByCue.get(srcCue.index) ?? srcCue.text,
  }));

  const serialized = serializeSubtitle(parsed, mergedCues);
  const isComplete = completedChunksCount >= chunks.length;
  const status = isComplete ? 'new-translation' : 'partially-completed';
  const estimatedCostUsd = estimateCostUsd(modelUsed, promptTokens, completionTokens);

  await cache.putJobState({
    jobId: params.jobId,
    status,
    totalChunks: chunks.length,
    completedChunks: completedChunksCount,
    cacheKey,
    detectedSourceLanguage: detectedHint,
    providerUsed,
    modelUsed,
    reviewedChunks: 0,
    updatedAt: Date.now(),
  });

  await usage.recordTranslationEvent({
    status,
    promptTokens,
    completionTokens,
    estimatedCostUsd,
    providerKey: `${providerUsed}:${modelUsed}`,
  });

  return {
    content: serialized,
    format: parsed.format,
    status,
    cacheKey,
    detectedSourceLanguage: detectedHint,
    cueCount: mergedCues.length,
    chunksProcessed: completedChunksCount,
    chunksReviewed: 0,
    providerUsed,
    modelUsed,
    promptTokens,
    completionTokens,
    estimatedCostUsd,
    durationMs: Date.now() - startedAt,
  };
}

async function runTranslationPipeline(
  params: TranslateSubtitleParams & { cacheKey: string; startedAt: number },
): Promise<TranslationResult> {
  const { parsed, config, cache, usage, cacheKey, startedAt } = params;
  const chunks = createContextualChunks(parsed.cues, config.chunkSize, config.contextWindow);

  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let chunksReviewed = 0;
  let completedChunks = 0;
  let providerUsed = config.provider;
  let modelUsed = config.model;

  const providerRouter =
    params.providerRouter ??
    ResilientProviderRouter.fromConfig(config, {
      fetchImpl: params.fetchImpl,
      aiBinding: params.aiBinding,
      onProviderEvent: ({ providerKey, ok }) => {
        if (!ok) {
          void usage.recordTranslationEvent({
            status: 'in-progress',
            providerKey,
            providerError: true,
          });
        }
      },
    });

  await cache.putJobState({
    jobId: params.jobId,
    status: 'in-progress',
    totalChunks: chunks.length,
    completedChunks: 0,
    cacheKey,
    reviewedChunks: 0,
    updatedAt: Date.now(),
  });

  try {
    // 1. Build or reuse persistent episode/movie Character & Context Profile
    const contextResult = await getOrBuildContextProfile({
      mediaId: params.mediaId,
      cues: parsed.cues,
      targetLanguage: config.targetLanguage,
      providerRouter,
      cache,
      signal: params.signal,
    });
    const profile: ContextProfile = contextResult.profile;
    totalPromptTokens += contextResult.promptTokens;
    totalCompletionTokens += contextResult.completionTokens;

    const systemPrompt = buildLocalizationSystemPrompt(config.targetLanguage, parsed.format, profile);
    const chunkResults = new Array<Map<number, string>>(chunks.length);

    const processSingleChunk = async (chunk: ChunkSlice): Promise<void> => {
      if (params.signal?.aborted) {
        throw new Error('Translation job was cancelled');
      }

      // Resume completed chunk from checkpoint if available
      const checkpoint = await cache.getChunkCheckpoint(cacheKey, chunk.chunkIndex);
      if (checkpoint && Object.keys(checkpoint).length === chunk.targetCues.length) {
        const restored = new Map<number, string>();
        for (const [k, v] of Object.entries(checkpoint)) {
          restored.set(Number(k), v);
        }
        chunkResults[chunk.chunkIndex] = restored;
        completedChunks += 1;
        return;
      }

      const userPrompt = buildChunkTranslationUserPrompt({
        previousContext: chunk.previousContext,
        targetCues: chunk.targetCues,
        followingContext: chunk.followingContext,
      });

      const response = await providerRouter.complete({
        systemPrompt,
        userPrompt,
        temperature: 0.25,
        maxOutputTokens: Math.min(8192, Math.max(1500, chunk.targetCues.length * 110)),
        jsonMode: true,
        signal: params.signal,
      });

      providerUsed = response.provider;
      modelUsed = response.model;
      totalPromptTokens += response.promptTokens;
      totalCompletionTokens += response.completionTokens;

      const parsedJson = extractJsonPayload<ChunkTranslationPayload>(response.text);
      const draftMap = new Map<number, string>();
      for (const entry of parsedJson.translations ?? []) {
        const id = Number(entry.id);
        if (Number.isInteger(id) && typeof entry.text === 'string') {
          draftMap.set(id, entry.text);
        }
      }

      // Run second-pass quality review per quality policy & QA heuristics
      const reviewResult = await reviewTranslatedChunk({
        sourceCues: chunk.targetCues,
        draftTranslations: draftMap,
        profile,
        format: parsed.format,
        targetLanguage: config.targetLanguage,
        quality: config.quality,
        providerRouter,
        signal: params.signal,
      });

      totalPromptTokens += reviewResult.promptTokens;
      totalCompletionTokens += reviewResult.completionTokens;
      if (reviewResult.reviewedByLlm) chunksReviewed += 1;

      // Verify every target cue in this chunk was translated (never silently skip cues)
      for (const srcCue of chunk.targetCues) {
        const val = reviewResult.translations.get(srcCue.index);
        if (val === undefined) {
          throw new Error(`Chunk ${chunk.chunkIndex} missing translation for cue #${srcCue.index}`);
        }
      }

      chunkResults[chunk.chunkIndex] = reviewResult.translations;
      completedChunks += 1;

      // Persist completed chunk checkpoint so interruptions never lose completed work
      const serializedCheckpoint: Record<string, string> = {};
      for (const [k, v] of reviewResult.translations.entries()) {
        serializedCheckpoint[String(k)] = v;
      }
      await cache.putChunkCheckpoint(cacheKey, chunk.chunkIndex, serializedCheckpoint);

      await cache.putJobState({
        jobId: params.jobId,
        status: completedChunks < chunks.length ? 'partially-completed' : 'in-progress',
        totalChunks: chunks.length,
        completedChunks,
        cacheKey,
        detectedSourceLanguage: profile.detectedSourceLanguage,
        providerUsed,
        modelUsed,
        reviewedChunks: chunksReviewed,
        updatedAt: Date.now(),
      });
    };

    // Prioritize early cues (chunk 0 first), then process remaining chunks with bounded concurrency
    if (chunks.length > 0) {
      await processSingleChunk(chunks[0]!);
    }

    if (chunks.length > 1) {
      const remaining = chunks.slice(1);
      const concurrency = Math.max(1, Math.min(8, config.maxConcurrency));
      let cursor = 0;

      const workers = Array.from({ length: Math.min(concurrency, remaining.length) }, async () => {
        while (cursor < remaining.length) {
          const next = remaining[cursor++];
          if (!next) break;
          await processSingleChunk(next);
        }
      });

      await Promise.all(workers);
    }

    // Reassemble cues preserving exact original metadata, IDs, and timestamps
    const allTranslations = new Map<number, string>();
    for (const chunkMap of chunkResults) {
      if (!chunkMap) continue;
      for (const [k, v] of chunkMap.entries()) {
        allTranslations.set(k, v);
      }
    }

    const translatedCues: SubtitleCue[] = parsed.cues.map((srcCue) => {
      const translatedText = allTranslations.get(srcCue.index);
      if (translatedText === undefined) {
        throw new Error(`Incomplete translation: cue #${srcCue.index} missing during reassembly`);
      }
      return {
        ...srcCue,
        text: translatedText,
      };
    });

    // Strict structural validation — never return a broken or falsely complete file
    const validation = validateTranslatedSubtitles(parsed, translatedCues);
    if (!validation.valid) {
      const summary = validation.issues
        .slice(0, 3)
        .map((i) => `${i.code}@#${i.cueIndex}: ${i.message}`)
        .join('; ');
      throw new Error(`Subtitle validation failed: ${summary}`);
    }

    const serialized = serializeSubtitle(parsed, translatedCues);
    const estimatedCostUsd = estimateCostUsd(modelUsed, totalPromptTokens, totalCompletionTokens);

    await cache.putTranslation(cacheKey, serialized, {
      format: parsed.format,
      detectedSourceLanguage: profile.detectedSourceLanguage,
      cueCount: translatedCues.length,
      providerUsed,
      modelUsed,
    });

    await cache.clearChunkCheckpoints(cacheKey, chunks.length);

    await cache.putJobState({
      jobId: params.jobId,
      status: 'new-translation',
      totalChunks: chunks.length,
      completedChunks: chunks.length,
      cacheKey,
      detectedSourceLanguage: profile.detectedSourceLanguage,
      providerUsed,
      modelUsed,
      reviewedChunks: chunksReviewed,
      updatedAt: Date.now(),
    });

    await usage.recordTranslationEvent({
      status: 'new-translation',
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      estimatedCostUsd,
      providerKey: `${providerUsed}:${modelUsed}`,
    });

    return {
      content: serialized,
      format: parsed.format,
      status: 'new-translation',
      cacheKey,
      detectedSourceLanguage: profile.detectedSourceLanguage,
      cueCount: translatedCues.length,
      chunksProcessed: chunks.length,
      chunksReviewed,
      providerUsed,
      modelUsed,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      estimatedCostUsd,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Translation failed';
    const finalStatus = completedChunks > 0 && completedChunks < chunks.length ? 'partially-completed' : 'failed';

    await cache.putJobState({
      jobId: params.jobId,
      status: finalStatus,
      totalChunks: chunks.length,
      completedChunks,
      cacheKey,
      providerUsed,
      modelUsed,
      reviewedChunks: chunksReviewed,
      error: message,
      updatedAt: Date.now(),
    });

    await usage.recordTranslationEvent({
      status: finalStatus,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      estimatedCostUsd: estimateCostUsd(modelUsed, totalPromptTokens, totalCompletionTokens),
      providerKey: `${providerUsed}:${modelUsed}`,
      providerError: true,
    });

    throw err;
  }
}
