import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { handleRequest } from '../src/index.ts';
import type { Env } from '../src/types.ts';

/**
 * Lightweight Node.js adapter wrapping the exact Cloudflare Worker `handleRequest`
 * handler with a persistent JSON-file KVNamespace for local verification or VPS/Docker hosting.
 */

interface StoredEntry {
  value: string;
  expiresAt?: number;
}

class FileKVNamespace {
  private readonly store = new Map<string, StoredEntry>();
  private readonly filePath?: string;

  constructor(filePath?: string) {
    this.filePath = filePath;
    if (filePath && fs.existsSync(filePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, StoredEntry>;
        for (const [k, v] of Object.entries(raw)) {
          this.store.set(k, v);
        }
      } catch {
        // Ignore corrupted cache file on fresh start
      }
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const obj: Record<string, StoredEntry> = {};
    const now = Date.now();
    for (const [k, v] of this.store.entries()) {
      if (!v.expiresAt || v.expiresAt > now) {
        obj[k] = v;
      }
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(obj));
  }

  async get(key: string, type?: string): Promise<unknown> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    if (type === 'json') {
      try {
        return JSON.parse(entry.value);
      } catch {
        return null;
      }
    }
    return entry.value;
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    const expiresAt = options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : undefined;
    this.store.set(key, { value, expiresAt });
    this.persist();
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
    this.persist();
  }
}

export function createNodeEnv(cacheFile?: string): Env {
  return {
    SUBTITLE_CACHE: new FileKVNamespace(cacheFile) as unknown as KVNamespace,
    ADDON_VERSION: process.env.ADDON_VERSION || '1.0.0',
    DEFAULT_TARGET_LANGUAGE: process.env.DEFAULT_TARGET_LANGUAGE || 'msa',
    DEFAULT_AI_PROVIDER: (process.env.DEFAULT_AI_PROVIDER as Env['DEFAULT_AI_PROVIDER']) || 'gemini',
    DEFAULT_AI_MODEL: process.env.DEFAULT_AI_MODEL || 'gemini-2.5-flash',
    DEFAULT_AI_BASE_URL: process.env.DEFAULT_AI_BASE_URL,
    DEFAULT_QUALITY: (process.env.DEFAULT_QUALITY as Env['DEFAULT_QUALITY']) || 'balanced',
    DEFAULT_CHUNK_SIZE: process.env.DEFAULT_CHUNK_SIZE || '35',
    DEFAULT_CONTEXT_WINDOW: process.env.DEFAULT_CONTEXT_WINDOW || '4',
    DEFAULT_MAX_CONCURRENCY: process.env.DEFAULT_MAX_CONCURRENCY || '3',
    CACHE_TTL_SECONDS: process.env.CACHE_TTL_SECONDS || '2592000',
    ENABLE_BACKGROUND_PREWARM: process.env.ENABLE_BACKGROUND_PREWARM || 'true',
    OPENSUBTITLES_V3_ENABLED: process.env.OPENSUBTITLES_V3_ENABLED || 'true',
    AI_API_KEY: process.env.AI_API_KEY,
    FALLBACK_AI_PROVIDER: process.env.FALLBACK_AI_PROVIDER as Env['FALLBACK_AI_PROVIDER'],
    FALLBACK_AI_MODEL: process.env.FALLBACK_AI_MODEL,
    FALLBACK_AI_BASE_URL: process.env.FALLBACK_AI_BASE_URL,
    FALLBACK_AI_API_KEY: process.env.FALLBACK_AI_API_KEY,
    CONFIG_ENCRYPTION_SECRET: process.env.CONFIG_ENCRYPTION_SECRET,
    ADMIN_API_TOKEN: process.env.ADMIN_API_TOKEN,
    OPENSUBTITLES_API_KEY: process.env.OPENSUBTITLES_API_KEY,
    SUBDL_API_KEY: process.env.SUBDL_API_KEY,
    SUBSOURCE_API_KEY: process.env.SUBSOURCE_API_KEY,
  };
}

export function startNodeServer(port = Number(process.env.PORT || 8080), host = '127.0.0.1'): http.Server {
  const env = createNodeEnv(process.env.KV_CACHE_FILE || path.resolve('.data/kv-cache.json'));
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      promise.catch(() => {});
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;

  const server = http.createServer(async (req, res) => {
    const protocol = (req.headers['x-forwarded-proto'] as string) || 'http';
    const reqHost = req.headers.host || `${host}:${port}`;
    const fullUrl = `${protocol}://${reqHost}${req.url || '/'}`;

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const bodyBuf = Buffer.concat(chunks);

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) headers.set(k, v.join(', '));
      else if (typeof v === 'string') headers.set(k, v);
    }

    const webReq = new Request(fullUrl, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
    });

    const webRes = await handleRequest(webReq, env, ctx);
    res.statusCode = webRes.status;
    webRes.headers.forEach((value, key) => res.setHeader(key, value));
    const outBuf = Buffer.from(await webRes.arrayBuffer());
    res.end(outBuf);
  });

  server.listen(port, host, () => {
    console.log(`Nuvio AI Subtitle Translator running on http://${host}:${port}/manifest.json`);
  });

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startNodeServer();
}
