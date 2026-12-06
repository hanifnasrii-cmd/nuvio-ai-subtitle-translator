# Nuvio AI Subtitle Translator (Bahasa Melayu Malaysia)

A production-grade **Nuvio addon** built on **Cloudflare Workers + KV (+ optional R2)** that discovers subtitles across multiple providers and localizes them from any supported language into natural, character-consistent **Bahasa Melayu (Malaysia)**.

## Key Capabilities

- **Nuvio Protocol Compliant:** Strictly implements `nuvio.tv/docs/addon-protocol` and verified `NuvioMobile`/`NuvioTV` client expectations (`Access-Control-Allow-Origin: *`, URL-encoded episode IDs, `videoHash`/`videoSize`/`filename` extras, ISO 639-2 `lang: "msa"`, Malaysian labels that avoid Nuvio's Indonesian reclassification rule).
- **Universal Multi-Provider Subtitle Discovery:** Queries **OpenSubtitles v3**, **Podnapisi**, **SubDL**, **SubSource**, and up to **5 custom Nuvio/Stremio subtitle addons** in parallel within a strict 4.8s budget (inside Nuvio's 10s limit).
- **Malaysian Bahasa Melayu Localization Engine:**
  - Persistent per-movie/episode **Character & Context Profile** (tracks character names, pronouns `aku/kau` vs `saya/awak` vs `tuan/puan`, formality, speech style, relationships, and recurring glossary).
  - Strict anti-Indonesian lexical guardrails + natural Malaysian idioms, sarcasm, hierarchy, and emotional tone.
  - Adaptive **Second-Pass QA Review** (`fast`, `balanced`, `premium`) triggered automatically on Indonesian leaks, untranslated text, missing cues, or broken styling tags.
- **High-Performance Pipeline:** Overlapping contextual chunks, early-cue prioritization, bounded concurrency, in-flight request deduplication, content-hash caching (invalidated on model/prompt/quality change), chunk checkpoint resume, background pre-warming (`ctx.waitUntil`), exponential backoff retries, circuit breakers, and fallback provider failover.
- **Full Format & Timing Preservation:** SRT, WebVTT, ASS, and SSA parsing, encoding recovery (UTF-8 BOM, UTF-16LE/BE, Windows-1252/1256, Shift-JIS, EUC-KR, GB18030, gzip, ZIP), exact timestamp/ID preservation, and strict output validation.
- **Hardened Security:** Strict SSRF URL validator (blocks loopback, RFC1918, cloud metadata, IPv6 private ranges, obfuscated IPs, credentials in URL, unsafe redirects), AES-256-GCM encrypted KV config storage, signed server-side job descriptors (never an open URL proxy), rate limiting, size caps, and secret redaction.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/manifest.json` | Default Nuvio addon manifest |
| `GET` | `/c/{configId}/manifest.json` | Encrypted user-configured Nuvio addon manifest |
| `GET` | `/subtitles/{type}/{videoId}[/{extra}].json` | Multi-provider subtitle discovery returning Malay (`msa`) tracks |
| `GET` | `/c/{configId}/subtitles/{type}/{videoId}[/{extra}].json` | User-scoped subtitle discovery |
| `GET` | `/translated/{jobId}.{srt\|vtt\|ass\|ssa}` | Serves cached or freshly translated validated Bahasa Melayu subtitle |
| `GET` | `/configure` & `/c/{configId}/configure` | Minimal dark Configuration UI |
| `GET` / `POST` | `/api/config` | Read masked config / save AES-256-GCM encrypted config |
| `POST` | `/api/test-provider` | Live AI provider connectivity & latency test |
| `GET` | `/api/usage` | Live token usage, USD cost estimation & cache hit rate |
| `GET` / `DELETE` | `/api/cache` | Cache status inspection & admin-authenticated cache clear |
| `GET` | `/api/jobs/{jobId}` | Real-time translation job status & chunk progress |
| `POST` | `/api/translate` | Authenticated direct URL / raw content translation (for native forks) |
| `GET` | `/health` | Service, KV, R2, and provider readiness check |

## Deploy to Cloudflare Workers

```bash
# 1. Install dependencies & verify build + tests
npm install
npm run typecheck
npm test

# 2. Authenticate with Cloudflare
npx wrangler login

# 3. Create KV namespace (copy returned IDs into wrangler.toml)
npx wrangler kv namespace create SUBTITLE_CACHE
npx wrangler kv namespace create SUBTITLE_CACHE --preview

# 4. (Optional) Create R2 bucket for large subtitle files (>256 KB)
npx wrangler r2 bucket create nuvio-subtitle-artifacts

# 5. Set production secrets (never commit API keys)
npx wrangler secret put CONFIG_ENCRYPTION_SECRET
npx wrangler secret put ADMIN_API_TOKEN
npx wrangler secret put AI_API_KEY
# Optional additional secrets:
# npx wrangler secret put FALLBACK_AI_API_KEY
# npx wrangler secret put SUBDL_API_KEY
# npx wrangler secret put SUBSOURCE_API_KEY

# 6. Deploy
npm run deploy
```

## Installing in Nuvio

1. Open `https://<your-worker-domain>/configure` in any browser.
2. Select your AI provider (**Google Gemini** or **OpenAI-Compatible**), enter your API key, click **Test Connection**, and click **Save Configuration**.
3. Copy the generated **Manifest URL** (`https://<your-worker-domain>/c/<configId>/manifest.json`) or tap **Install in Nuvio**.
4. In Nuvio (**Settings → Content & Discovery → Addons**), paste the Manifest URL and enable the addon.
5. Play any movie or TV episode, open the subtitle picker, select **Malay**, and choose a Bahasa Melayu AI track.

## Architecture & Limitations

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for verified Nuvio source-code research and [docs/NATIVE-NUVIO-INTEGRATION.md](./docs/NATIVE-NUVIO-INTEGRATION.md) for optional native fork selected-track interception.
