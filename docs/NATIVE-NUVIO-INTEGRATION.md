# Native Nuvio Integration Guide (Optional Fork Extension)

Standard unmodified Nuvio clients (`NuvioMobile`, `NuvioTV`, `NuvioDesktop`) **do not expose** a selected subtitle track's URL or file bytes from Addon A to Addon B. Our standalone addon solves this for unmodified Nuvio via **multi-provider aggregation + custom upstream subtitle addon federation**.

If you maintain a custom build/fork of **NuvioMobile** or **NuvioTV** and want a native *"Translate this track to Bahasa Melayu"* action on *any* track (including embedded MKV tracks and arbitrary third-party subtitle addons), integrate with our backend's authenticated `POST /api/translate` endpoint at the exact native hooks below.

## 1. Backend API Contract (`POST /api/translate`)

### Translate by URL (third-party addon subtitle)
```http
POST https://<your-worker-domain>/api/translate
Content-Type: application/json
Authorization: Bearer <ADMIN_API_TOKEN>
```
```json
{
  "configId": "cfg_optional_user_profile",
  "sourceUrl": "https://provider.example.com/sub.srt",
  "sourceLang": "eng",
  "mediaId": "tt0944947:1:1",
  "format": "srt"
}
```

### Translate by Raw Content (embedded MKV/MP4 track or authenticated private track)
```json
{
  "configId": "cfg_optional_user_profile",
  "subtitleContent": "1\n00:00:01,000 --> 00:00:03,500\nHello world\n",
  "format": "srt",
  "mediaId": "tt0944947:1:1"
}
```

### Response
```json
{
  "jobId": "8f3c...",
  "status": "new-translation",
  "format": "srt",
  "detectedSourceLanguage": "eng",
  "cueCount": 412,
  "content": "1\n00:00:01,000 --> 00:00:03,500\nHai dunia\n"
}
```

## 2. Exact Insertion Points in `NuvioMobile`
1. **UI Trigger:** `composeApp/src/commonMain/kotlin/com/nuvio/app/features/player/SubtitleModal.kt` — Add a `"Translate to Bahasa Melayu (AI)"` action on each `SubtitleSelectionOption.Addon` and `SubtitleSelectionOption.BuiltIn`.
2. **Download & Handoff:** `composeApp/src/commonMain/kotlin/com/nuvio/app/features/player/PlayerScreenRuntimeSubtitleActions.kt` — Read the selected track's URL (or extracted embedded cues via `EmbeddedSubtitleTimelineLoader.kt`), POST to `/api/translate`, write returned `content` into `SubtitleFileCache`, and attach the resulting local `file://` / `content://` URI to the active player controller.

## 3. Exact Insertion Points in `NuvioTV`
1. **UI Trigger:** `app/src/main/java/com/nuvio/tv/ui/screens/player/SubtitleSelectionOverlay.kt` — Add a D-pad focusable `"Translate to BM"` action alongside the selected subtitle item.
2. **Data Source Routing:** `app/src/main/java/com/nuvio/tv/ui/screens/player/PlayerSubtitleDataSource.kt` — Route the translated subtitle response into `SubtitleFileCache.kt` and attach it as an external `MediaItem.SubtitleConfiguration` with `language = "msa"`.
