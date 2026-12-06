/**
 * Strict URL validation and SSRF protection for upstream subtitle providers and custom addons.
 * Blocks private networks, loopback, link-local/cloud metadata, non-HTTP(S) schemes,
 * embedded credentials, and unsafe redirect chains.
 */

export const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024; // 5 MiB max subtitle file
export const MAX_REDIRECTS = 4;

export interface UrlValidationResult {
  valid: boolean;
  url?: URL;
  reason?: string;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

const BLOCKED_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.intranet',
];

function isPrivateOrReservedIPv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;

  const [a, b, c] = nums as [number, number, number, number];

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local + AWS/GCP metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)

  return false;
}

function isIPv4Literal(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** Detect integer/hex/octal obfuscated IPv4 literals like 0x7f000001 or 2130706433 */
function isObfuscatedIpLiteral(host: string): boolean {
  if (/^\d+$/.test(host)) return true;
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  // Mixed octal/hex dotted forms like 0177.0.0.1
  if (/^[0-9a-fx]+(\.[0-9a-fx]+){1,3}$/i.test(host) && !isIPv4Literal(host)) {
    return true;
  }
  return false;
}

function isPrivateOrReservedIPv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host.includes(':')) return false;

  // Check IPv4-mapped IPv6 like ::ffff:127.0.0.1 or ::ffff:7f00:1
  const v4Mapped = host.match(/::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Mapped?.[1]) {
    return isPrivateOrReservedIPv4(v4Mapped[1]);
  }
  const v4MappedHex = host.match(/::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4MappedHex?.[1] && v4MappedHex[2]) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateOrReservedIPv4(dotted);
  }

  if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') {
    return true;
  }
  // Unique local fc00::/7 (fc.. or fd..), link-local fe80::/10 (fe80..febf), multicast ff00::/8
  if (/^(fc|fd|fe[89ab]|ff)/i.test(host)) {
    return true;
  }
  // Discard / documentation 2001:db8::/32, 100::/64
  if (host.startsWith('2001:db8:') || host.startsWith('100::')) {
    return true;
  }
  return false;
}

export function validateExternalUrl(
  rawUrl: string,
  options?: { allowHttp?: boolean; allowedHosts?: string[] },
): UrlValidationResult {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.length > 2048) {
    return { valid: false, reason: 'URL is missing or exceeds maximum length' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'Malformed URL' };
  }

  const allowHttp = options?.allowHttp ?? true;
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    return { valid: false, reason: `Unsupported protocol: ${parsed.protocol}` };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Credentials embedded in URL are not allowed' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) {
    return { valid: false, reason: 'Missing hostname' };
  }

  if (BLOCKED_HOSTNAMES.has(hostname)) {
    return { valid: false, reason: 'Loopback or metadata host is blocked' };
  }

  if (BLOCKED_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return { valid: false, reason: 'Private network hostname suffix is blocked' };
  }

  if (isObfuscatedIpLiteral(hostname)) {
    return { valid: false, reason: 'Obfuscated IP literal is blocked' };
  }

  if (isIPv4Literal(hostname) && isPrivateOrReservedIPv4(hostname)) {
    return { valid: false, reason: 'Private or reserved IPv4 address is blocked' };
  }

  if (hostname.includes(':') && isPrivateOrReservedIPv6(hostname)) {
    return { valid: false, reason: 'Private or reserved IPv6 address is blocked' };
  }

  // Block non-standard sensitive ports (SSH, Redis, Postgres, internal metadata)
  if (parsed.port) {
    const port = Number(parsed.port);
    const allowedPorts = new Set([80, 443, 8080, 8443]);
    if (!allowedPorts.has(port)) {
      return { valid: false, reason: `Port ${port} is not permitted for upstream fetches` };
    }
  }

  if (options?.allowedHosts && options.allowedHosts.length > 0) {
    const matchesAllowed = options.allowedHosts.some((allowed) => {
      const clean = allowed.toLowerCase();
      return hostname === clean || hostname.endsWith(`.${clean}`);
    });
    if (!matchesAllowed) {
      return { valid: false, reason: `Host ${hostname} is not in allowlist` };
    }
  }

  return { valid: true, url: parsed };
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowHttp?: boolean;
  allowedHosts?: string[];
  fetchImpl?: typeof fetch;
}

export interface SafeFetchResponse {
  status: number;
  headers: Headers;
  finalUrl: string;
  bytes: Uint8Array;
}

/**
 * Fetches an external resource safely:
 * - Validates initial URL and EVERY redirect hop against SSRF rules
 * - Enforces request timeout via AbortController
 * - Enforces maximum response byte limit while streaming
 */
export async function safeFetchBytes(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResponse> {
  const customFetch = options.fetchImpl;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const maxBytes = options.maxBytes ?? MAX_SUBTITLE_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;

  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = validateExternalUrl(currentUrl, {
      allowHttp: options.allowHttp ?? true,
      allowedHosts: options.allowedHosts,
    });
    if (!check.valid || !check.url) {
      throw new SecurityUrlError(check.reason ?? 'Blocked URL');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      const init: RequestInit = {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        redirect: 'manual',
        signal: controller.signal,
      };
      response = await (customFetch ? customFetch(check.url.toString(), init) : globalThis.fetch(check.url.toString(), init));
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(`Upstream request timed out after ${timeoutMs}ms`);
      }
      throw err;
    }

    if (response.status >= 300 && response.status < 400) {
      clearTimeout(timer);
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response (${response.status}) missing Location header`);
      }
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirect limit (${maxRedirects})`);
      }
      currentUrl = new URL(location, check.url).toString();
      continue;
    }

    try {
      const contentLength = response.headers.get('content-length');
      if (contentLength && Number(contentLength) > maxBytes) {
        throw new Error(`Upstream response exceeds maximum allowed size of ${maxBytes} bytes`);
      }

      if (!response.body) {
        return {
          status: response.status,
          headers: response.headers,
          finalUrl: check.url.toString(),
          bytes: new Uint8Array(0),
        };
      }

      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error(`Upstream response exceeded maximum size of ${maxBytes} bytes`);
          }
          chunks.push(value);
        }
      }

      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }

      return {
        status: response.status,
        headers: response.headers,
        finalUrl: check.url.toString(),
        bytes: merged,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('Redirect loop terminated unexpectedly');
}

export class SecurityUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityUrlError';
  }
}

/** Strips sensitive headers before forwarding to external subtitle providers */
export function sanitizeUpstreamHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {
    'User-Agent': 'NuvioAISubtitleTranslator/1.0 (+https://nuvio.tv)',
    Accept: 'text/plain, text/vtt, application/x-subrip, application/json, */*',
  };
  if (!headers) return out;
  const blocked = new Set(['host', 'cookie', 'authorization', 'proxy-authorization', 'cf-connecting-ip']);
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!blocked.has(lower) && value.length <= 1024) {
      out[key] = value;
    }
  }
  return out;
}
