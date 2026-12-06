# Architecture Decision Record — Nuvio AI Subtitle Translator

## 1. Official Nuvio Architecture Findings (Verified Against Source Code)

Before designing this addon, the official Nuvio documentation and open-source client repositories were inspected directly:
- Official protocol spec: `https://nuvio.tv/docs/addon-protocol`
- Nuvio Mobile (Android/iOS): `NuvioMedia/NuvioMobile`
  - `composeApp/src/commonMain/kotlin/com/nuvio/app/features/addons/AddonManifestParser.kt`
  - `composeApp/src/commonMain/kotlin/com/nuvio/app/features/addons/AddonEvents.kt`
  - `composeApp/src/commonMain/kotlin/com/nuvio/app/features/player/SubtitleRepository.kt`
  - `composeApp/src/commonMain/kotlin/com/nuvio/app/features/player/AddonSubtitleLoader.kt`
  - `composeApp/src/commonMain/kotlin/com/nuvio/app/features/player/SubtitleSelectionModel.kt`
  - `composeApp/src/commonMain/kotlin/com/nuvio/app/features/player/PlayerSubtitleMatching.kt`
  - `composeApp/src/androidMain/kotlin/com/nuvio/app/features/player/SubtitleFileCache.kt`
- Nuvio TV (Android TV): `NuvioMedia/NuvioTV`
  - `app/src/main/java/com/nuvio/tv/data/repository/SubtitleRepositoryImpl.kt`
  - `app/src/main/java/com/nuvio/tv/data/remote/dto/SubtitleResponseDto.kt`
  - `app/src/main/java/com/nuvio/tv/core/player/SubtitleFileCache.kt`
  - `app/src/main/java/com/nuvio/tv/ui/screens/player/PlayerSubtitleDataSource.kt`
  - `app/src/main/java/com/nuvio/tv/ui/screens/player/PlayerSubtitleUtils.kt`

### Verified Runtime Facts

1. **How Nuvio requests subtitles:**
   - Queries every enabled addon declaring `"subtitles"` (or `"subtitle"`) in `manifest.resources` whose `types` and optional `idPrefixes` match.
   - Sends `GET {base}/subtitles/{type}/{encodedVideoId}.json` or `GET {base}/subtitles/{type}/{encodedVideoId}/videoHash=...&videoSize=...&filename=....json`.
   - Path segments are URL-encoded (`tt0944947:1:1` arrives as `tt0944947%3A1%3A1`).
   - Hard per-addon timeout is **10,000 ms** (`withTimeoutOrNull(10_000L)` in both `AddonSubtitleLoader.kt` and `SubtitleRepositoryImpl.kt`) with **no automatic retries** and **no cookies/credentials**.

2. **How results from multiple addons are combined:**
   - All matching subtitle addons are queried in parallel (`supervisorScope` + `async`/`awaitAll`) and flattened/merged into Nuvio's unified subtitle list ordered by the user's addon order.

3. **Can an independent addon intercept another addon's selected subtitle track?**
   - **No.** Neither Nuvio's addon protocol nor its `player` tracking events (`AddonEvents.kt` only transmits `action`, `currentTime`, `duration`) expose another addon's subtitle URL or selected track content to third-party addons.

4. **How Nuvio downloads & renders selected subtitle tracks:**
   - `SubtitleRoutingDataSource` (`NuvioTV`) and `SubtitleFileCache` (`NuvioMobile` & `NuvioTV`) execute a single HTTP `GET` to the subtitle track's `url` and read the **entire subtitle file** (`response.body?.bytes()` / `byteStream().copyTo(...)`) before ExoPlayer/MPV loads the track.
   - Format detection (`mimeTypeFromUrl`, `guessExtension`) inspects the URL path extension (`.srt`, `.vtt`, `.ass`, `.ssa`), defaulting to `.srt`.
   - **Critical Malay (`msa`) language quirk verified in source:** Both `PlayerSubtitleMatching.kt` (NuvioMobile) and `PlayerSubtitleUtils.kt` (NuvioTV) map `msa`, `may`, and `ms` to `"ms"` ("Malay"), **unless** the track's `label` or `id` contains `"indonesia"`, `"indonesian"`, or `"bahasa indonesia"` — in which case Nuvio reclassifies the track as Indonesian (`id`)! Therefore, all Bahasa Melayu tracks use `lang: "msa"` and sanitized Malaysian labels that never contain `"Indonesia"`.

---

## 2. Architectural Decision

Because unmodified Nuvio does not allow independent addons to intercept another addon's subtitle downloads, the most complete, production-ready architecture supported by official Nuvio clients is **Multi-Provider Aggregation + Federated Addon Discovery + On-Demand/Pre-Warmed AI Localization**:

1. **Universal Upstream Discovery (`src/providers/subtitle-sources.ts`):**
   - On `GET /subtitles/{type}/{videoId}[/{extra}].json`, the Worker queries multiple subtitle providers concurrently within a strict **4.8s** budget (well inside Nuvio's 10s timeout):
     - **OpenSubtitles v3** (built-in, no key required)
     - **Podnapisi** (built-in IMDb XML search)
     - **SubDL** (official API v1 when configured)
     - **SubSource** (official API v1 when configured)
     - **Custom Compatible Nuvio/Stremio Subtitle Addons** (users can add up to 5 manifest URLs such as SubSense or Community Subtitles in `/configure`)
2. **Signed Server-Side Job Descriptors (Zero Open-Proxy Risk):**
   - Each validated upstream subtitle candidate is saved as a server-side KV job descriptor (`job:<jobId>`, TTL 24h) and returned to Nuvio as a Malay track (`lang: "msa"`, `url: "https://<host>/translated/<jobId>.<ext>"`).
   - `GET /translated/<jobId>.<ext>` NEVER accepts user-supplied URLs via query string, eliminating open-proxy SSRF abuse.
3. **Complete-File Delivery with Background Pre-Warming & Content-Hash Caching:**
   - Because Nuvio requires a complete subtitle file on `GET`, the Worker optionally pre-warms the #1 best-matched subtitle via `ctx.waitUntil()` during `/subtitles` discovery so it is already cached (or nearly done) by the time the user selects Bahasa Melayu.
   - Completed translations are cached by `SHA-256(sourceContentHash | sourceLang | targetLang | model | promptVersion | quality)` in Cloudflare KV (and automatically spilled to R2 above 256 KB when bound).
   - Intermediate chunk checkpoints (`ckpt:<cacheKey>:<chunkIndex>`) allow interrupted jobs to resume without re-translating finished chunks.
4. **Native Selected-Track Interception Path:**
   - For users building a custom fork of `NuvioMobile` or `NuvioTV` who want one-click translation of *any* embedded or third-party track directly inside the player UI, the Worker exposes an authenticated `POST /api/translate` endpoint accepting either a validated `sourceUrl` or raw `subtitleContent`. See [NATIVE-NUVIO-INTEGRATION.md](./NATIVE-NUVIO-INTEGRATION.md).
