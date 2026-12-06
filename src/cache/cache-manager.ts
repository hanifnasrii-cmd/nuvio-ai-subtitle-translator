import type {
  ContextProfile,
  SubtitleFormat,
  TranslationJobDescriptor,
  TranslationJobState,
  TranslationQuality,
} from '../types.ts';
import { sha256Hex } from '../security/crypto.ts';

export interface CacheKeyInput {
  sourceContentHash: string;
  sourceLang: string;
  targetLang: string;
  model: string;
  promptVersion: string;
  quality: TranslationQuality;
}

export interface CachedTranslationMeta {
  cacheKey: string;
  format: SubtitleFormat;
  detectedSourceLanguage: string;
  cueCount: number;
  providerUsed: string;
  modelUsed: string;
  byteLength: number;
  storedInR2: boolean;
  createdAt: string;
}

export interface CacheSummary {
  totalEntries: number;
  totalBytes: number;
  r2Entries: number;
  ttlSeconds: number;
  recentEntries: Array<{
    cacheKey: string;
    format: SubtitleFormat;
    sourceLang: string;
    model: string;
    byteLength: number;
    createdAt: string;
  }>;
}

const INDEX_KEY = 'meta:cache-index';
const R2_THRESHOLD_BYTES = 256 * 1024; // Store subtitles >256KB in R2 when bound
const MAX_INDEX_ENTRIES = 500;

export class CacheManager {
  private readonly kv: KVNamespace;
  private readonly r2?: R2Bucket;
  private readonly ttlSeconds: number;

  constructor(kv: KVNamespace, options?: { r2?: R2Bucket; ttlSeconds?: number }) {
    this.kv = kv;
    this.r2 = options?.r2;
    this.ttlSeconds = Math.max(300, options?.ttlSeconds ?? 30 * 24 * 3600);
  }

  /**
   * Builds a deterministic content-based cache key incorporating source hash,
   * languages, model, prompt version, and quality setting so any prompt/model
   * change automatically invalidates stale translations.
   */
  async buildTranslationCacheKey(input: CacheKeyInput): Promise<string> {
    const canonical = [
      input.sourceContentHash,
      input.sourceLang.toLowerCase(),
      input.targetLang.toLowerCase(),
      input.model.toLowerCase(),
      input.promptVersion,
      input.quality,
    ].join('|');
    const digest = await sha256Hex(canonical);
    return `tr:${digest.slice(0, 32)}`;
  }

  async getTranslation(cacheKey: string): Promise<{ content: string; meta: CachedTranslationMeta } | null> {
    const rawMeta = await this.kv.get<CachedTranslationMeta>(`${cacheKey}:meta`, 'json');
    if (!rawMeta) return null;

    if (rawMeta.storedInR2 && this.r2) {
      const obj = await this.r2.get(cacheKey);
      if (!obj) return null;
      return { content: await obj.text(), meta: rawMeta };
    }

    const content = await this.kv.get(cacheKey, 'text');
    if (content === null) return null;
    return { content, meta: rawMeta };
  }

  async hasTranslation(cacheKey: string): Promise<boolean> {
    const rawMeta = await this.kv.get(`${cacheKey}:meta`);
    return rawMeta !== null;
  }

  async putTranslation(
    cacheKey: string,
    content: string,
    meta: Omit<CachedTranslationMeta, 'cacheKey' | 'byteLength' | 'storedInR2' | 'createdAt'>,
  ): Promise<CachedTranslationMeta> {
    const byteLength = new TextEncoder().encode(content).byteLength;
    const storedInR2 = Boolean(this.r2 && byteLength > R2_THRESHOLD_BYTES);

    const fullMeta: CachedTranslationMeta = {
      ...meta,
      cacheKey,
      byteLength,
      storedInR2,
      createdAt: new Date().toISOString(),
    };

    if (storedInR2 && this.r2) {
      await this.r2.put(cacheKey, content, {
        httpMetadata: { contentType: 'text/plain; charset=utf-8' },
      });
    } else {
      await this.kv.put(cacheKey, content, { expirationTtl: this.ttlSeconds });
    }

    await this.kv.put(`${cacheKey}:meta`, JSON.stringify(fullMeta), {
      expirationTtl: this.ttlSeconds,
    });

    await this.recordInIndex(fullMeta);
    return fullMeta;
  }

  // --- Chunk Checkpoints (progressive persistence & resume) ---

  async getChunkCheckpoint(cacheKey: string, chunkIndex: number): Promise<Record<string, string> | null> {
    return this.kv.get<Record<string, string>>(`ckpt:${cacheKey}:${chunkIndex}`, 'json');
  }

  async putChunkCheckpoint(
    cacheKey: string,
    chunkIndex: number,
    translations: Record<string, string>,
  ): Promise<void> {
    await this.kv.put(`ckpt:${cacheKey}:${chunkIndex}`, JSON.stringify(translations), {
      expirationTtl: 6 * 3600, // 6 hours for resuming interrupted jobs
    });
  }

  async clearChunkCheckpoints(cacheKey: string, totalChunks: number): Promise<void> {
    const deletes: Array<Promise<void>> = [];
    for (let i = 0; i < totalChunks; i++) {
      deletes.push(this.kv.delete(`ckpt:${cacheKey}:${i}`));
    }
    await Promise.allSettled(deletes);
  }

  // --- Persistent Movie/Episode Context Profiles ---

  async getContextProfile(mediaId: string): Promise<ContextProfile | null> {
    return this.kv.get<ContextProfile>(`ctx:${mediaId}`, 'json');
  }

  async putContextProfile(mediaId: string, profile: ContextProfile): Promise<void> {
    await this.kv.put(`ctx:${mediaId}`, JSON.stringify(profile), {
      expirationTtl: this.ttlSeconds,
    });
  }

  // --- Job Descriptors & State ---

  async putJobDescriptor(descriptor: TranslationJobDescriptor): Promise<void> {
    await this.kv.put(`job:${descriptor.jobId}`, JSON.stringify(descriptor), {
      expirationTtl: 24 * 3600,
    });
  }

  async getJobDescriptor(jobId: string): Promise<TranslationJobDescriptor | null> {
    return this.kv.get<TranslationJobDescriptor>(`job:${jobId}`, 'json');
  }

  async putJobState(state: TranslationJobState): Promise<void> {
    await this.kv.put(`jobstate:${state.jobId}`, JSON.stringify(state), {
      expirationTtl: 24 * 3600,
    });
  }

  async getJobState(jobId: string): Promise<TranslationJobState | null> {
    return this.kv.get<TranslationJobState>(`jobstate:${jobId}`, 'json');
  }

  // --- Cache Monitoring & Eviction ---

  async getSummary(): Promise<CacheSummary> {
    const index = (await this.kv.get<CachedTranslationMeta[]>(INDEX_KEY, 'json')) ?? [];
    let totalBytes = 0;
    let r2Entries = 0;
    for (const item of index) {
      totalBytes += item.byteLength;
      if (item.storedInR2) r2Entries += 1;
    }

    return {
      totalEntries: index.length,
      totalBytes,
      r2Entries,
      ttlSeconds: this.ttlSeconds,
      recentEntries: index.slice(0, 25).map((item) => ({
        cacheKey: item.cacheKey,
        format: item.format,
        sourceLang: item.detectedSourceLanguage,
        model: item.modelUsed,
        byteLength: item.byteLength,
        createdAt: item.createdAt,
      })),
    };
  }

  async clearAllTranslations(): Promise<{ cleared: number }> {
    const index = (await this.kv.get<CachedTranslationMeta[]>(INDEX_KEY, 'json')) ?? [];
    const tasks: Array<Promise<unknown>> = [];

    for (const entry of index) {
      tasks.push(this.kv.delete(entry.cacheKey));
      tasks.push(this.kv.delete(`${entry.cacheKey}:meta`));
      if (entry.storedInR2 && this.r2) {
        tasks.push(this.r2.delete(entry.cacheKey));
      }
    }
    tasks.push(this.kv.delete(INDEX_KEY));

    await Promise.allSettled(tasks);
    return { cleared: index.length };
  }

  private async recordInIndex(entry: CachedTranslationMeta): Promise<void> {
    try {
      const existing = (await this.kv.get<CachedTranslationMeta[]>(INDEX_KEY, 'json')) ?? [];
      const filtered = existing.filter((item) => item.cacheKey !== entry.cacheKey);
      filtered.unshift(entry);
      const bounded = filtered.slice(0, MAX_INDEX_ENTRIES);
      await this.kv.put(INDEX_KEY, JSON.stringify(bounded), { expirationTtl: this.ttlSeconds });
    } catch {
      // Index update is best-effort and must never fail a translation response
    }
  }
}
