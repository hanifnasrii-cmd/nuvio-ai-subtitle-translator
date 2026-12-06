import { describe, expect, it } from 'vitest';
import { handleRequest } from '../src/index.ts';
import { validateExternalUrl } from '../src/security/url-validator.ts';
import { createTestEnv, defaultMalayMockHandler, loadFixture } from './helpers.ts';

describe('Nuvio Protocol, Security, Expired URLs, Encrypted Config & Full Worker E2E', () => {
  it('20. Security validation blocks SSRF private networks, loopback, metadata, obfuscated IPs, credentials, and bad schemes', () => {
    const blockedUrls = [
      'http://127.0.0.1/secret.srt',
      'http://localhost:8080/sub.srt',
      'http://10.0.0.5/internal.srt',
      'http://172.16.0.1/internal.srt',
      'http://192.168.1.10/router.srt',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[::1]/sub.srt',
      'http://[::ffff:127.0.0.1]/sub.srt',
      'http://0x7f000001/sub.srt',
      'http://2130706433/sub.srt',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@opensubtitles-v3.strem.io/sub.srt',
      'https://example.com:22/sub.srt',
      'https://internal.local/sub.srt',
    ];

    for (const bad of blockedUrls) {
      const result = validateExternalUrl(bad);
      expect(result.valid, `Expected ${bad} to be blocked`).toBe(false);
    }

    expect(validateExternalUrl('https://opensubtitles-v3.strem.io/subtitles/movie/tt0133093.json').valid).toBe(true);
    expect(validateExternalUrl('https://dl.subdl.com/subtitle/12345.zip').valid).toBe(true);
  });

  it('Nuvio Manifest & CORS compliance: root manifest, encrypted config manifest, and URL-encoded series episode IDs', async () => {
    const { env } = createTestEnv();

    const manifestRes = await handleRequest(new Request('https://sub.example.com/manifest.json'), env);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('access-control-allow-origin')).toBe('*');

    const manifest = (await manifestRes.json()) as {
      id: string;
      name: string;
      version: string;
      types: string[];
      resources: Array<{ name: string; types?: string[] }>;
      catalogs: unknown[];
      behaviorHints: { configurable: boolean; configurationRequired: boolean };
    };

    expect(manifest.id).toBe('my.nuvio.ai.subtitle.translator');
    expect(manifest.types).toEqual(['movie', 'series']);
    expect(manifest.resources[0]?.name).toBe('subtitles');
    expect(Array.isArray(manifest.catalogs)).toBe(true);
    expect(manifest.behaviorHints.configurable).toBe(true);
    expect(manifest.behaviorHints.configurationRequired).toBe(false);

    // No server API key => configurationRequired must be true
    const { env: noKeyEnv } = createTestEnv({ AI_API_KEY: '' });
    const noKeyManifest = (await (
      await handleRequest(new Request('https://sub.example.com/manifest.json'), noKeyEnv)
    ).json()) as { behaviorHints: { configurationRequired: boolean } };
    expect(noKeyManifest.behaviorHints.configurationRequired).toBe(true);
  });

  it('Full Nuvio playback flow: /subtitles discovery -> /translated/{jobId}.srt -> cache-hit -> /api/usage & /api/cache', async () => {
    const { env } = createTestEnv();
    const sampleSrt = loadFixture('english.srt');

    // Mock external upstream OpenSubtitles v3 + subtitle download + Gemini API
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('opensubtitles-v3.strem.io/subtitles/series/tt0944947%3A1%3A1')) {
        return new Response(
          JSON.stringify({
            subtitles: [
              {
                id: 'os-en-1',
                url: 'https://subs.opensubtitles.example.com/got-s01e01-en.srt',
                lang: 'eng',
                label: 'English Retail',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://subs.opensubtitles.example.com/got-s01e01-en.srt') {
        return new Response(sampleSrt, {
          status: 200,
          headers: { 'Content-Type': 'application/x-subrip; charset=utf-8' },
        });
      }

      if (url.includes('generativelanguage.googleapis.com')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          systemInstruction?: { parts?: Array<{ text?: string }> };
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const responseText = defaultMalayMockHandler({
          systemPrompt: body.systemInstruction?.parts?.[0]?.text ?? '',
          userPrompt: body.contents?.[0]?.parts?.[0]?.text ?? '',
        });
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: responseText }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 180 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('Not Found', { status: 404 });
    };

    // 1. Nuvio sends URL-encoded episode ID with videoHash/videoSize/filename extras
    const subReq = new Request(
      'https://sub.example.com/subtitles/series/tt0944947%3A1%3A1/videoHash=8e245d9679d31e12&videoSize=2147483648&filename=Game.of.Thrones.S01E01.mkv.json',
    );
    const subRes = await handleRequest(subReq, env, undefined, { fetchImpl: mockFetch });
    expect(subRes.status).toBe(200);
    expect(subRes.headers.get('access-control-allow-origin')).toBe('*');

    const subJson = (await subRes.json()) as {
      subtitles: Array<{ id: string; url: string; lang: string; label?: string }>;
    };
    expect(subJson.subtitles.length).toBeGreaterThanOrEqual(1);

    const malayTrack = subJson.subtitles[0]!;
    expect(malayTrack.lang).toBe('msa');
    // Crucial Nuvio compatibility check: never include "Indonesia" in label
    expect(malayTrack.label?.toLowerCase()).not.toContain('indonesia');
    expect(malayTrack.url).toMatch(/^https:\/\/sub\.example\.com\/translated\/[a-f0-9]+\.srt$/);

    // 2. Nuvio downloads the selected translated Malay subtitle (first request = new-translation)
    const dl1 = await handleRequest(new Request(malayTrack.url), env, undefined, { fetchImpl: mockFetch });
    expect(dl1.status).toBe(200);
    expect(dl1.headers.get('x-translation-status')).toBe('new-translation');
    expect(dl1.headers.get('content-type')).toContain('application/x-subrip');
    const translatedSrt = await dl1.text();
    expect(translatedSrt).toContain('00:00:01,200 --> 00:00:04,500');
    expect(translatedSrt).toContain('Detektif Vance');

    // 3. Second fetch hits KV cache immediately
    const dl2 = await handleRequest(new Request(malayTrack.url), env, undefined, { fetchImpl: mockFetch });
    expect(dl2.status).toBe(200);
    expect(dl2.headers.get('x-translation-status')).toBe('cache-hit');
    expect(await dl2.text()).toBe(translatedSrt);

    // 4. Verify live /api/usage and /api/cache telemetry
    const usageData = (await (
      await handleRequest(new Request('https://sub.example.com/api/usage'), env)
    ).json()) as { totalRequests: number; cacheHits: number; newTranslations: number; estimatedCostUsd: number };
    expect(usageData.newTranslations).toBe(1);
    expect(usageData.cacheHits).toBe(1);
    expect(usageData.estimatedCostUsd).toBeGreaterThan(0);

    const cacheData = (await (
      await handleRequest(new Request('https://sub.example.com/api/cache'), env)
    ).json()) as { totalEntries: number };
    expect(cacheData.totalEntries).toBe(1);

    // 5. Verify DELETE /api/cache requires admin token
    const unauthDel = await handleRequest(
      new Request('https://sub.example.com/api/cache', { method: 'DELETE' }),
      env,
    );
    expect(unauthDel.status).toBe(401);

    const authDel = await handleRequest(
      new Request('https://sub.example.com/api/cache', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer super-secret-admin-token' },
      }),
      env,
    );
    expect(authDel.status).toBe(200);
    expect(((await authDel.json()) as { cleared: number }).cleared).toBe(1);
  });

  it('18. Handles expired upstream subtitle URLs (410/404) and HTML error pages cleanly without crashing', async () => {
    const { env } = createTestEnv();

    const expiredFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('opensubtitles-v3.strem.io')) {
        return new Response(
          JSON.stringify({
            subtitles: [{ id: 'exp-1', url: 'https://subs.example.com/expired.srt', lang: 'eng' }],
          }),
          { status: 200 },
        );
      }
      if (url === 'https://subs.example.com/expired.srt') {
        return new Response('Gone', { status: 410 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const subRes = await handleRequest(
      new Request('https://sub.example.com/subtitles/movie/tt0133093.json'),
      env,
      undefined,
      { fetchImpl: expiredFetch },
    );
    const { subtitles } = (await subRes.json()) as { subtitles: Array<{ url: string }> };
    expect(subtitles).toHaveLength(1);

    const dlRes = await handleRequest(new Request(subtitles[0]!.url), env, undefined, {
      fetchImpl: expiredFetch,
    });
    expect(dlRes.status).toBe(410);
    const errBody = (await dlRes.json()) as { error: string };
    expect(errBody.error).toContain('expired or unavailable');
    // Never leak secrets in error payloads
    expect(errBody.error).not.toContain('test-secret-api-key');
  });

  it('Encrypted configuration API never exposes raw API keys and generates scoped Nuvio manifest URL', async () => {
    const { env, kv } = createTestEnv({ AI_API_KEY: '' });

    const saveRes = await handleRequest(
      new Request('https://sub.example.com/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai-compatible',
          apiKey: 'sk-live-super-secret-value-9999',
          model: 'gpt-4o-mini',
          quality: 'premium',
          customSubtitleAddons: ['https://custom-subs.example.com/manifest.json'],
        }),
      }),
      env,
    );
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as {
      configId: string;
      installUrl: string;
      config: { hasApiKey: boolean; maskedApiKey: string };
    };

    expect(saved.configId).toMatch(/^cfg_/);
    expect(saved.installUrl).toBe(`https://sub.example.com/c/${saved.configId}/manifest.json`);
    expect(saved.config.hasApiKey).toBe(true);
    expect(saved.config.maskedApiKey).not.toContain('super-secret');

    // Stored KV blob must be encrypted (raw API key must NEVER appear in KV plaintext)
    const rawKvValue = kv.store.get(`cfg:${saved.configId}`)?.value ?? '';
    expect(rawKvValue.startsWith('v1.')).toBe(true);
    expect(rawKvValue).not.toContain('sk-live-super-secret-value-9999');

    // Scoped manifest marks configurationRequired: false because user saved their key
    const scopedManifest = (await (
      await handleRequest(new Request(saved.installUrl), env)
    ).json()) as { behaviorHints: { configurationRequired: boolean } };
    expect(scopedManifest.behaviorHints.configurationRequired).toBe(false);

    // /configure UI renders cleanly with security headers
    const uiRes = await handleRequest(new Request(`https://sub.example.com/c/${saved.configId}/configure`), env);
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get('content-type')).toContain('text/html');
    const html = await uiRes.text();
    expect(html).toContain('Nuvio AI Subtitle Translator');
    expect(html).not.toContain('sk-live-super-secret-value-9999');

    // /health returns healthy JSON
    const healthRes = await handleRequest(new Request('https://sub.example.com/health'), env);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { status: string; storage: { kv: string } };
    expect(health.status).toBe('healthy');
    expect(health.storage.kv).toBe('connected');
  });

  it('Works immediately on Cloudflare without KV bound using stateless AES-256-GCM config URLs', async () => {
    const { env } = createTestEnv({ SUBTITLE_CACHE: undefined, AI_API_KEY: '' });

    const healthRes = await handleRequest(new Request('https://sub.example.com/health'), env);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { status: string; storage: { kv: string } };
    expect(health.status).toBe('healthy');
    expect(health.storage.kv).toBe('memory-fallback');

    const saveRes = await handleRequest(
      new Request('https://sub.example.com/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'AIzaStatelessKeyTest123456' }),
      }),
      env,
    );
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as { configId: string; installUrl: string };
    expect(saved.configId.startsWith('v1.')).toBe(true);
    expect(saved.installUrl).not.toContain('AIzaStatelessKeyTest123456');

    const manifestRes = await handleRequest(new Request(saved.installUrl), env);
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as { behaviorHints: { configurationRequired: boolean } };
    expect(manifest.behaviorHints.configurationRequired).toBe(false);

    // Verify AQ.* Vertex AI Express key routes to aiplatform.googleapis.com and stateless /translated works without KV
    const vertexSaveRes = await handleRequest(
      new Request('https://sub.example.com/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'AQ.Ab8RN6TestVertexKey9999' }),
      }),
      env,
    );
    const vertexSaved = (await vertexSaveRes.json()) as { configId: string };
    let seenVertexEndpoint = '';
    const vertexFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('opensubtitles-v3.strem.io')) {
        return new Response(
          JSON.stringify({ subtitles: [{ id: 'v1', url: 'https://subs.example.com/v.srt', lang: 'eng' }] }),
          { status: 200 },
        );
      }
      if (url === 'https://subs.example.com/v.srt') {
        return new Response(loadFixture('english.srt'), { status: 200 });
      }
      if (url.includes('aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent')) {
        seenVertexEndpoint = url;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          systemInstruction?: { parts?: Array<{ text?: string }> };
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const out = defaultMalayMockHandler({
          systemPrompt: body.systemInstruction?.parts?.[0]?.text ?? '',
          userPrompt: body.contents?.[0]?.parts?.[0]?.text ?? '',
        });
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] }, finishReason: 'STOP' }] }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const subRes = await handleRequest(
      new Request(`https://sub.example.com/c/${vertexSaved.configId}/subtitles/movie/tt0133093.json`),
      env,
      undefined,
      { fetchImpl: vertexFetch },
    );
    const { subtitles } = (await subRes.json()) as { subtitles: Array<{ url: string }> };
    expect(subtitles[0]!.url).toContain('/translated/v1.');

    const dlRes = await handleRequest(new Request(subtitles[0]!.url), env, undefined, { fetchImpl: vertexFetch });
    expect(dlRes.status).toBe(200);
    expect(seenVertexEndpoint).toContain('aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=');
  });

  it('Built-in FREE Cloudflare Workers AI works with ZERO API key, and GitHub PAT auto-routes to models.github.ai', async () => {
    const mockAiBinding = {
      async run(_model: string, inputs: { messages: Array<{ role: string; content: string }> }) {
        const systemPrompt = inputs.messages[0]?.content ?? '';
        const userPrompt = inputs.messages[1]?.content ?? '';
        if (userPrompt === 'Ping') return { response: '{"ok":true}' };
        return { response: defaultMalayMockHandler({ systemPrompt, userPrompt }) };
      },
    };
    const { env } = createTestEnv({
      AI: mockAiBinding,
      DEFAULT_AI_PROVIDER: 'cloudflare-ai',
      DEFAULT_AI_MODEL: '@cf/meta/llama-3.1-8b-instruct',
      AI_API_KEY: '',
    });

    // Manifest is immediately ready with zero API key required
    const manifestRes = await handleRequest(new Request('https://sub.example.com/manifest.json'), env);
    const manifest = (await manifestRes.json()) as { behaviorHints: { configurationRequired: boolean } };
    expect(manifest.behaviorHints.configurationRequired).toBe(false);

    // Test Connection succeeds with zero API key using env.AI
    const testRes = await handleRequest(
      new Request('https://sub.example.com/api/test-provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'cloudflare-ai', model: '@cf/meta/llama-3.1-8b-instruct' }),
      }),
      env,
    );
    expect(testRes.status).toBe(200);
    expect(((await testRes.json()) as { ok: boolean }).ok).toBe(true);

    // GitHub PAT with blank Custom Base URL auto-routes to models.github.ai/inference
    let githubUrl = '';
    const ghFetch: typeof fetch = async (input) => {
      githubUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const ghTest = await handleRequest(
      new Request('https://sub.example.com/api/test-provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai-compatible',
          model: 'openai/gpt-4o-mini',
          apiKey: 'github_pat_11FAKE_TEST_TOKEN_1234567890',
        }),
      }),
      env,
      undefined,
      { fetchImpl: ghFetch },
    );
    expect(ghTest.status).toBe(200);
    expect(githubUrl).toBe('https://models.github.ai/inference/chat/completions');
  });
});
