/**
 * Lightweight fixed-window rate limiter backed by KV with in-isolate fallback
 * and request body size enforcement.
 */

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

const memoryBuckets = new Map<string, { count: number; resetAt: number }>();

export async function checkRateLimit(
  kv: KVNamespace | undefined,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const now = Date.now();
  const windowId = Math.floor(now / (windowSeconds * 1000));
  const resetAt = (windowId + 1) * windowSeconds * 1000;
  const bucketKey = `rl:${key}:${windowId}`;

  // Fast in-isolate tracking prevents hammering KV on bursty traffic
  const existingMem = memoryBuckets.get(bucketKey);
  if (existingMem && existingMem.count >= limit) {
    return { allowed: false, remaining: 0, resetAt: existingMem.resetAt };
  }

  let count = existingMem?.count ?? 0;

  if (kv && !existingMem) {
    try {
      const stored = await kv.get(bucketKey);
      if (stored) {
        count = Math.max(count, Number.parseInt(stored, 10) || 0);
      }
    } catch {
      // Fail open on transient KV read failure so legitimate playback is not broken
    }
  }

  count += 1;
  memoryBuckets.set(bucketKey, { count, resetAt });

  // Periodically prune expired in-memory buckets
  if (memoryBuckets.size > 500) {
    for (const [k, v] of memoryBuckets.entries()) {
      if (v.resetAt <= now) memoryBuckets.delete(k);
    }
  }

  if (kv) {
    try {
      await kv.put(bucketKey, String(count), { expirationTtl: Math.max(60, windowSeconds + 5) });
    } catch {
      // Non-fatal
    }
  }

  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    resetAt,
  };
}

export function getClientIdentifier(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]!.trim();
  return 'unknown';
}

export async function readBoundedJson<T>(request: Request, maxBytes = 64 * 1024): Promise<T> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new PayloadTooLargeError(`Request payload exceeds ${maxBytes} bytes`);
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new PayloadTooLargeError(`Request payload exceeds ${maxBytes} bytes`);
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new BadRequestError('Invalid JSON payload');
  }
}

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}
