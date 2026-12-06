export type SubtitleFormat = 'srt' | 'vtt' | 'ass' | 'ssa';

export type AIProviderKind = 'cloudflare-ai' | 'gemini' | 'openai-compatible';

export type TranslationQuality = 'fast' | 'balanced' | 'premium';

export type TranslationStatus =
  | 'cache-hit'
  | 'new-translation'
  | 'in-progress'
  | 'partially-completed'
  | 'failed';

export interface Env {
  AI?: unknown;
  SUBTITLE_CACHE?: KVNamespace;
  SUBTITLE_BUCKET?: R2Bucket;

  ADDON_VERSION?: string;
  DEFAULT_TARGET_LANGUAGE?: string;
  DEFAULT_AI_PROVIDER?: AIProviderKind;
  DEFAULT_AI_MODEL?: string;
  DEFAULT_AI_BASE_URL?: string;
  DEFAULT_QUALITY?: TranslationQuality;
  DEFAULT_CHUNK_SIZE?: string;
  DEFAULT_CONTEXT_WINDOW?: string;
  DEFAULT_MAX_CONCURRENCY?: string;
  CACHE_TTL_SECONDS?: string;
  ENABLE_BACKGROUND_PREWARM?: string;
  OPENSUBTITLES_V3_ENABLED?: string;

  // Secrets (never exposed in responses or logs)
  AI_API_KEY?: string;
  FALLBACK_AI_PROVIDER?: AIProviderKind;
  FALLBACK_AI_MODEL?: string;
  FALLBACK_AI_BASE_URL?: string;
  FALLBACK_AI_API_KEY?: string;
  CONFIG_ENCRYPTION_SECRET?: string;
  ADMIN_API_TOKEN?: string;
  OPENSUBTITLES_API_KEY?: string;
  SUBDL_API_KEY?: string;
  SUBSOURCE_API_KEY?: string;
}

export interface RetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  timeoutMs: number;
}

export interface ProviderConfig {
  kind: AIProviderKind;
  apiKey: string;
  model: string;
  baseUrl?: string;
}

export interface AddonConfig {
  provider: AIProviderKind;
  apiKey: string;
  model: string;
  baseUrl?: string;
  fallbackProvider?: ProviderConfig;
  targetLanguage: string; // Default: "msa" (Bahasa Melayu Malaysia)
  quality: TranslationQuality;
  maxConcurrency: number;
  chunkSize: number;
  contextWindow: number;
  retryPolicy: RetryPolicy;
  enableBackgroundPrewarm: boolean;
  // Upstream subtitle discovery configuration
  enableOpenSubtitlesV3: boolean;
  openSubtitlesApiKey?: string;
  subdlApiKey?: string;
  subsourceApiKey?: string;
  enablePodnapisi: boolean;
  customSubtitleAddons: string[]; // Compatible Nuvio/Stremio addon manifest URLs
}

export interface PublicAddonConfig {
  provider: AIProviderKind;
  hasApiKey: boolean;
  maskedApiKey: string;
  model: string;
  baseUrl?: string;
  hasFallbackProvider: boolean;
  fallbackProviderKind?: AIProviderKind;
  fallbackModel?: string;
  targetLanguage: string;
  quality: TranslationQuality;
  maxConcurrency: number;
  chunkSize: number;
  contextWindow: number;
  retryPolicy: RetryPolicy;
  enableBackgroundPrewarm: boolean;
  enableOpenSubtitlesV3: boolean;
  hasOpenSubtitlesApiKey: boolean;
  hasSubdlApiKey: boolean;
  hasSubsourceApiKey: boolean;
  enablePodnapisi: boolean;
  customSubtitleAddons: string[];
}

export interface SubtitleCue {
  /** Exact 1-based sequential cue index (for strict parity validation) */
  index: number;
  /** Original cue identifier if present (SRT number, VTT cue ID, or ASS line index) */
  id: string;
  /** Exact raw start timestamp string in original format */
  startTime: string;
  /** Exact raw end timestamp string in original format */
  endTime: string;
  /** Start time in milliseconds for ordering and timing verification */
  startMs: number;
  /** End time in milliseconds */
  endMs: number;
  /** VTT cue settings (e.g., align:start position:10%) */
  settings?: string;
  /** ASS/SSA dialogue prefix fields before Text (Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect) */
  assPrefix?: string;
  /** ASS/SSA speaker Name field when present */
  speaker?: string;
  /** ASS/SSA Style field when present */
  style?: string;
  /** Dialogue text (preserving inline tags/styling markers) */
  text: string;
}

export interface ParsedSubtitle {
  format: SubtitleFormat;
  /** Original header lines (VTT header/STYLE/NOTE blocks or ASS [Script Info]/[V4+ Styles]/[Events] header) */
  header: string;
  /** Non-dialogue lines in ASS/SSA positioned by original line order */
  assLines?: AssLineRecord[];
  /** Extracted translatable cues in strict order */
  cues: SubtitleCue[];
  /** Detected source text encoding */
  detectedEncoding: string;
}

export type AssLineRecord =
  | { kind: 'raw'; line: string }
  | { kind: 'dialogue'; cueIndex: number };

export interface CharacterProfile {
  name: string;
  aliases?: string[];
  preferredPronounSelf: string;
  preferredPronounAddress: string;
  formality: 'casual' | 'polite' | 'formal' | 'mixed';
  speechStyle: string;
  relationships?: string;
}

export interface ContextProfile {
  mediaId: string;
  detectedSourceLanguage: string;
  detectedSourceLanguageName: string;
  genreTone: string;
  summary: string;
  characters: CharacterProfile[];
  glossary: Record<string, string>;
  createdAt: string;
}

export interface SubtitleCandidate {
  id: string;
  url: string;
  provider: string;
  sourceLang: string;
  format: SubtitleFormat;
  label?: string;
  headers?: Record<string, string>;
  score: number;
}

export interface TranslationJobDescriptor {
  jobId: string;
  sourceUrl: string;
  sourceHeaders?: Record<string, string>;
  provider: string;
  sourceLang: string;
  targetLanguage: string;
  format: SubtitleFormat;
  videoId: string;
  mediaType: string;
  label?: string;
  configId?: string;
  createdAt: number;
}

export interface TranslationJobState {
  jobId: string;
  status: TranslationStatus;
  totalChunks: number;
  completedChunks: number;
  cacheKey?: string;
  detectedSourceLanguage?: string;
  providerUsed?: string;
  modelUsed?: string;
  reviewedChunks: number;
  error?: string;
  updatedAt: number;
}

export interface TranslationResult {
  content: string;
  format: SubtitleFormat;
  status: TranslationStatus;
  cacheKey: string;
  detectedSourceLanguage: string;
  cueCount: number;
  chunksProcessed: number;
  chunksReviewed: number;
  providerUsed: string;
  modelUsed: string;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
}

export interface UsageSnapshot {
  totalRequests: number;
  cacheHits: number;
  newTranslations: number;
  inProgress: number;
  partialCompletions: number;
  failedTranslations: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  estimatedCostUsd: number;
  providerRequests: Record<string, number>;
  providerErrors: Record<string, number>;
  lastUpdatedAt: string;
}

export interface NuvioManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  logo?: string;
  types: string[];
  idPrefixes?: string[];
  resources: Array<
    | string
    | {
        name: string;
        types?: string[];
        idPrefixes?: string[];
      }
  >;
  catalogs: Array<Record<string, unknown>>;
  behaviorHints?: {
    configurable?: boolean;
    configurationRequired?: boolean;
  };
}

export interface NuvioSubtitleItem {
  id: string;
  url: string;
  lang: string;
  label?: string;
  headers?: Record<string, string>;
}
