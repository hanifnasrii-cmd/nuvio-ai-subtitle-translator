/**
 * Minimal, dark, streaming-product Configuration UI served directly from Cloudflare Workers.
 * Zero external runtime CDN dependencies; every control talks live to backend APIs.
 */

export function renderConfigurePage(configId?: string): Response {
  const safeConfigId =
    configId && (/^[A-Za-z0-9_-]{8,64}$/.test(configId) || /^v1\.[A-Za-z0-9._-]{16,1600}$/.test(configId))
      ? configId
      : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark" />
  <title>Nuvio AI Subtitles · Bahasa Melayu Configuration</title>
  <link rel="icon" type="image/svg+xml" href="/logo.svg" />
  <style>
    :root {
      --bg: #090C12;
      --surface: #111622;
      --surface-2: #171E2E;
      --border: rgba(148, 163, 184, 0.16);
      --border-strong: rgba(148, 163, 184, 0.28);
      --text: #F1F5F9;
      --text-muted: #94A3B8;
      --accent: #38BDF8;
      --accent-hover: #0EA5E9;
      --accent-ink: #04131E;
      --ok: #34D399;
      --warn: #FBBF24;
      --danger: #F87171;
      --radius: 12px;
      --radius-sm: 8px;
      --font-sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    .shell {
      max-width: 960px;
      margin: 0 auto;
      padding: 28px 20px 64px;
    }

    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 24px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 24px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 14px;
    }

    .brand img {
      width: 42px;
      height: 42px;
      border-radius: 10px;
      flex-shrink: 0;
    }

    h1 {
      margin: 0;
      font-size: 19px;
      font-weight: 650;
      letter-spacing: -0.015em;
    }

    .subtitle {
      margin: 2px 0 0;
      color: var(--text-muted);
      font-size: 13px;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-radius: 999px;
      background: var(--surface);
      border: 1px solid var(--border);
      font-size: 12px;
      font-weight: 500;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }

    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--text-muted);
    }
    .dot.ok { background: var(--ok); }
    .dot.warn { background: var(--warn); }
    .dot.err { background: var(--danger); }

    .install-bar {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
      margin-bottom: 24px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .install-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }

    .url-box {
      flex: 1 1 300px;
      font-family: var(--font-mono);
      font-size: 12.5px;
      background: var(--bg);
      color: var(--accent);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 10px 12px;
      overflow-x: auto;
      white-space: nowrap;
      user-select: all;
    }

    .grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 20px;
    }

    @media (min-width: 820px) {
      .grid-2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 16px;
      }
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 20px;
    }

    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 16px;
    }

    h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 14px;
    }

    label {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--text);
    }

    .hint {
      font-size: 12px;
      color: var(--text-muted);
    }

    input[type="text"],
    input[type="password"],
    input[type="number"],
    input[type="url"],
    select,
    textarea {
      width: 100%;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 9px 12px;
      font: inherit;
      font-size: 13.5px;
      transition: border-color 140ms ease;
    }

    textarea {
      font-family: var(--font-mono);
      font-size: 12.5px;
      resize: vertical;
      min-height: 76px;
    }

    input:focus, select:focus, textarea:focus, button:focus-visible, a.btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
      border-color: var(--accent);
    }

    .check-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 10px 0;
      cursor: pointer;
    }

    .check-row input[type="checkbox"] {
      width: 16px;
      height: 16px;
      accent-color: var(--accent);
      margin: 0;
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      margin-top: 8px;
    }

    button, a.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 9px 16px;
      border-radius: var(--radius-sm);
      font: inherit;
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      border: 1px solid transparent;
      transition: background-color 140ms ease, border-color 140ms ease, opacity 140ms ease;
    }

    button:disabled { opacity: 0.55; cursor: not-allowed; }

    .btn-primary {
      background: var(--accent);
      color: var(--accent-ink);
    }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }

    .btn-secondary {
      background: var(--surface-2);
      color: var(--text);
      border-color: var(--border-strong);
    }
    .btn-secondary:hover:not(:disabled) { background: #1E273B; }

    .btn-danger {
      background: rgba(248, 113, 113, 0.12);
      color: var(--danger);
      border-color: rgba(248, 113, 113, 0.35);
    }
    .btn-danger:hover:not(:disabled) { background: rgba(248, 113, 113, 0.2); }

    .status-msg {
      min-height: 20px;
      font-size: 13px;
      margin-top: 8px;
      color: var(--text-muted);
    }
    .status-msg.ok { color: var(--ok); }
    .status-msg.err { color: var(--danger); }

    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }

    .stat {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 12px;
    }

    .stat-label {
      font-size: 11.5px;
      color: var(--text-muted);
      margin-bottom: 4px;
    }

    .stat-value {
      font-size: 18px;
      font-weight: 650;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.01em;
    }

    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }

    th, td {
      text-align: left;
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      font-variant-numeric: tabular-nums;
    }
    th { color: var(--text-muted); font-weight: 500; }
    tr:last-child td { border-bottom: none; }

    .hidden { display: none; }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; }
    }
  </style>
</head>
<body>
  <main class="shell">
    <header>
      <div class="brand">
        <img src="/logo.svg" alt="Nuvio AI Subtitles logo" width="42" height="42" />
        <div>
          <h1>Nuvio AI Subtitle Translator</h1>
          <p class="subtitle">Context-aware Bahasa Melayu (Malaysia) subtitle localization</p>
        </div>
      </div>
      <div class="pill" id="healthPill" aria-live="polite">
        <span class="dot" id="healthDot"></span>
        <span id="healthText">Checking health…</span>
      </div>
    </header>

    <section class="install-bar" aria-label="Addon installation URL">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong style="font-size:13px;">Nuvio Addon Manifest URL</strong>
        <span class="hint" id="configModeHint">Save settings below to bind your encrypted personal URL</span>
      </div>
      <div class="install-row">
        <div class="url-box" id="installUrl" tabindex="0">Loading…</div>
        <button type="button" class="btn-secondary" id="copyUrlBtn">Copy URL</button>
        <a class="btn btn-primary" id="openNuvioBtn" href="#">Install in Nuvio</a>
      </div>
    </section>

    <form id="configForm" class="grid" novalidate>
      <section class="card">
        <div class="card-header">
          <h2>AI Translation Provider</h2>
          <button type="button" class="btn-secondary" id="testProviderBtn">Test Connection</button>
        </div>

        <div class="grid-2">
          <div class="field">
            <label for="provider">Primary Provider</label>
            <select id="provider" name="provider">
              <option value="cloudflare-ai">Cloudflare Workers AI (100% FREE · No API Key Needed)</option>
              <option value="gemini">Google Gemini API (Free AI Studio AIza... key)</option>
              <option value="openai-compatible">OpenAI-Compatible (GitHub Models / Groq / OpenRouter / OpenAI)</option>
            </select>
          </div>

          <div class="field">
            <label for="model">Model</label>
            <input id="model" name="model" type="text" placeholder="@cf/meta/llama-3.1-8b-instruct" required />
            <span class="hint">Free built-in: @cf/meta/llama-3.1-8b-instruct · Gemini: gemini-2.5-flash · GitHub: openai/gpt-4o-mini</span>
          </div>
        </div>

        <div class="grid-2">
          <div class="field">
            <label for="apiKey">API Key</label>
            <input id="apiKey" name="apiKey" type="password" autocomplete="off" placeholder="Enter API key (encrypted at rest)" />
            <span class="hint" id="apiKeyHint">Encrypted with AES-256-GCM in Cloudflare KV; never exposed in manifest URLs.</span>
          </div>

          <div class="field" id="baseUrlField">
            <label for="baseUrl">Custom Base URL (Optional)</label>
            <input id="baseUrl" name="baseUrl" type="url" placeholder="https://api.openai.com/v1" />
            <span class="hint">Required only for OpenRouter, Groq, DeepSeek, or custom HTTPS endpoints.</span>
          </div>
        </div>

        <label class="check-row">
          <input type="checkbox" id="enableFallback" />
          <span>Configure fallback AI provider (used automatically if primary fails)</span>
        </label>

        <div id="fallbackFields" class="grid-2 hidden" style="margin-top:12px;">
          <div class="field">
            <label for="fallbackKind">Fallback Provider</label>
            <select id="fallbackKind">
              <option value="openai-compatible">OpenAI-Compatible API</option>
              <option value="gemini">Google Gemini API</option>
            </select>
          </div>
          <div class="field">
            <label for="fallbackModel">Fallback Model</label>
            <input id="fallbackModel" type="text" placeholder="gpt-4o-mini" />
          </div>
          <div class="field">
            <label for="fallbackApiKey">Fallback API Key</label>
            <input id="fallbackApiKey" type="password" autocomplete="off" placeholder="Fallback API key" />
          </div>
          <div class="field">
            <label for="fallbackBaseUrl">Fallback Base URL (Optional)</label>
            <input id="fallbackBaseUrl" type="url" placeholder="https://api.openai.com/v1" />
          </div>
        </div>

        <div class="status-msg" id="testResult" aria-live="polite"></div>
      </section>

      <section class="card">
        <div class="card-header">
          <h2>Localization &amp; Performance</h2>
        </div>

        <div class="grid-2">
          <div class="field">
            <label for="targetLanguage">Target Language</label>
            <select id="targetLanguage">
              <option value="msa">Bahasa Melayu (Malaysia) — msa</option>
            </select>
            <span class="hint">Malaysian Bahasa Melayu with anti-Indonesian lexical guardrails.</span>
          </div>

          <div class="field">
            <label for="quality">Translation Quality &amp; QA Review</label>
            <select id="quality">
              <option value="balanced">Balanced (Context + Auto Second-Pass QA on flagged chunks)</option>
              <option value="premium">Premium (Context + Full Second-Pass Editorial Review)</option>
              <option value="fast">Fast (Context + Second-Pass only on missing/untranslated cues)</option>
            </select>
          </div>
        </div>

        <div class="grid-2">
          <div class="field">
            <label for="chunkSize">Chunk Size (cues per batch)</label>
            <input id="chunkSize" type="number" min="10" max="80" value="35" />
          </div>
          <div class="field">
            <label for="contextWindow">Overlapping Context Window (cues)</label>
            <input id="contextWindow" type="number" min="0" max="10" value="4" />
          </div>
          <div class="field">
            <label for="maxConcurrency">Max Concurrent Batches</label>
            <input id="maxConcurrency" type="number" min="1" max="8" value="3" />
          </div>
          <div class="field">
            <label for="maxRetries">Max Retries on Transient Errors</label>
            <input id="maxRetries" type="number" min="0" max="5" value="3" />
          </div>
        </div>

        <label class="check-row">
          <input type="checkbox" id="enableBackgroundPrewarm" checked />
          <span>Pre-warm top matched subtitle in background when Nuvio opens subtitle list</span>
        </label>
      </section>

      <section class="card">
        <div class="card-header">
          <h2>Universal Subtitle Sources</h2>
        </div>

        <label class="check-row">
          <input type="checkbox" id="enableOpenSubtitlesV3" checked />
          <span>OpenSubtitles v3 (No API key required)</span>
        </label>

        <label class="check-row">
          <input type="checkbox" id="enablePodnapisi" checked />
          <span>Podnapisi (Public IMDb search)</span>
        </label>

        <div class="grid-2" style="margin-top:12px;">
          <div class="field">
            <label for="subdlApiKey">SubDL API Key (Optional)</label>
            <input id="subdlApiKey" type="password" autocomplete="off" placeholder="Optional SubDL key" />
          </div>
          <div class="field">
            <label for="subsourceApiKey">SubSource API Key (Optional)</label>
            <input id="subsourceApiKey" type="password" autocomplete="off" placeholder="Optional SubSource key" />
          </div>
        </div>

        <div class="field">
          <label for="customSubtitleAddons">Additional Nuvio / Stremio Subtitle Addon Manifests (HTTPS, one per line)</label>
          <textarea id="customSubtitleAddons" placeholder="https://example-subtitles-addon.com/manifest.json"></textarea>
          <span class="hint">Up to 5 compatible subtitle addons queried in parallel and localized into Bahasa Melayu.</span>
        </div>

        <div class="actions">
          <button type="submit" class="btn-primary" id="saveBtn">Save Configuration</button>
        </div>
        <div class="status-msg" id="saveStatus" aria-live="polite"></div>
      </section>
    </form>

    <section class="card" style="margin-top:20px;">
      <div class="card-header">
        <h2>Cache &amp; Usage Telemetry</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn-secondary" id="refreshStatsBtn">Refresh</button>
          <button type="button" class="btn-danger" id="clearCacheBtn">Clear Cache</button>
        </div>
      </div>

      <div class="stats-grid" id="statsGrid">
        <div class="stat"><div class="stat-label">Cached Translations</div><div class="stat-value" id="statCached">—</div></div>
        <div class="stat"><div class="stat-label">Cache Hit Rate</div><div class="stat-value" id="statHitRate">—</div></div>
        <div class="stat"><div class="stat-label">Total Requests</div><div class="stat-value" id="statRequests">—</div></div>
        <div class="stat"><div class="stat-label">Total Tokens</div><div class="stat-value" id="statTokens">—</div></div>
        <div class="stat"><div class="stat-label">Estimated Cost (USD)</div><div class="stat-value" id="statCost">—</div></div>
        <div class="stat"><div class="stat-label">Cache Footprint</div><div class="stat-value" id="statBytes">—</div></div>
      </div>

      <div class="field hidden" id="adminTokenRow">
        <label for="adminToken">Admin Token (required for clearing global cache)</label>
        <input id="adminToken" type="password" autocomplete="off" placeholder="Bearer admin token" />
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Cache Key</th>
              <th>Format</th>
              <th>Source</th>
              <th>Model</th>
              <th>Size</th>
              <th>Cached At</th>
            </tr>
          </thead>
          <tbody id="cacheTableBody">
            <tr><td colspan="6" style="color:var(--text-muted);">Loading cache entries…</td></tr>
          </tbody>
        </table>
      </div>
      <div class="status-msg" id="cacheStatus" aria-live="polite"></div>
    </section>
  </main>

  <script>
    (function () {
      let currentConfigId = ${JSON.stringify(safeConfigId)} || new URLSearchParams(location.search).get('configId') || '';

      const $ = (id) => document.getElementById(id);

      function formatBytes(bytes) {
        if (!bytes) return '0 B';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
      }

      function setStatus(el, text, cls) {
        el.textContent = text;
        el.className = 'status-msg' + (cls ? ' ' + cls : '');
      }

      function updateInstallBar(installUrl, deepLink) {
        $('installUrl').textContent = installUrl;
        $('openNuvioBtn').href = deepLink;
      }

      async function loadHealth() {
        try {
          const res = await fetch('/health');
          const data = await res.json();
          const ok = res.ok && data.status === 'healthy';
          $('healthDot').className = 'dot ' + (ok ? 'ok' : 'err');
          $('healthText').textContent = (ok ? 'Healthy' : 'Degraded') + ' · v' + (data.version || '1.0.0') + ' · KV ' + (data.storage?.kv || '?');
        } catch {
          $('healthDot').className = 'dot err';
          $('healthText').textContent = 'Health check failed';
        }
      }

      async function loadConfig() {
        const query = currentConfigId ? '?configId=' + encodeURIComponent(currentConfigId) : '';
        const res = await fetch('/api/config' + query);
        const data = await res.json();
        const c = data.config;

        $('provider').value = c.provider;
        $('model').value = c.model || '';
        $('baseUrl').value = c.baseUrl || '';
        $('targetLanguage').value = c.targetLanguage || 'msa';
        $('quality').value = c.quality || 'balanced';
        $('chunkSize').value = c.chunkSize;
        $('contextWindow').value = c.contextWindow;
        $('maxConcurrency').value = c.maxConcurrency;
        $('maxRetries').value = c.retryPolicy?.maxRetries ?? 3;
        $('enableBackgroundPrewarm').checked = Boolean(c.enableBackgroundPrewarm);
        $('enableOpenSubtitlesV3').checked = Boolean(c.enableOpenSubtitlesV3);
        $('enablePodnapisi').checked = Boolean(c.enablePodnapisi);
        $('customSubtitleAddons').value = (c.customSubtitleAddons || []).join('\\n');

        if (c.hasApiKey) {
          $('apiKeyHint').textContent = 'Saved key: ' + c.maskedApiKey + ' (leave blank to keep existing key)';
        }

        if (c.hasFallbackProvider) {
          $('enableFallback').checked = true;
          $('fallbackFields').classList.remove('hidden');
          $('fallbackKind').value = c.fallbackProviderKind || 'openai-compatible';
          $('fallbackModel').value = c.fallbackModel || '';
        }

        if (data.adminAuthRequired) {
          $('adminTokenRow').classList.remove('hidden');
        }

        updateInstallBar(data.installUrl, data.nuvioDeepLink);
        $('configModeHint').textContent = data.configId
          ? 'Active encrypted config profile: ' + data.configId
          : 'Default manifest URL — save settings to create a personal encrypted URL';
      }

      async function loadStats() {
        try {
          const [usageRes, cacheRes] = await Promise.all([fetch('/api/usage'), fetch('/api/cache')]);
          const usage = await usageRes.json();
          const cache = await cacheRes.json();

          $('statCached').textContent = String(cache.totalEntries ?? 0);
          $('statHitRate').textContent = (usage.cacheHitRatePercent ?? 0) + '%';
          $('statRequests').textContent = String(usage.totalRequests ?? 0);
          const tokens = (usage.totalPromptTokens ?? 0) + (usage.totalCompletionTokens ?? 0);
          $('statTokens').textContent = tokens.toLocaleString();
          $('statCost').textContent = '$' + Number(usage.estimatedCostUsd ?? 0).toFixed(4);
          $('statBytes').textContent = formatBytes(cache.totalBytes ?? 0);

          const tbody = $('cacheTableBody');
          const items = cache.recentEntries || [];
          if (items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" style="color:var(--text-muted);">No cached translations yet.</td></tr>';
          } else {
            tbody.innerHTML = items.map((item) =>
              '<tr>' +
                '<td style="font-family:var(--font-mono);">' + escapeHtml(item.cacheKey.slice(0, 16)) + '…</td>' +
                '<td>' + escapeHtml(String(item.format).toUpperCase()) + '</td>' +
                '<td>' + escapeHtml(String(item.sourceLang).toUpperCase()) + '</td>' +
                '<td>' + escapeHtml(item.model) + '</td>' +
                '<td>' + formatBytes(item.byteLength) + '</td>' +
                '<td>' + escapeHtml(new Date(item.createdAt).toLocaleString()) + '</td>' +
              '</tr>'
            ).join('');
          }
        } catch {
          setStatus($('cacheStatus'), 'Unable to load telemetry.', 'err');
        }
      }

      function escapeHtml(str) {
        return String(str).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
      }

      $('enableFallback').addEventListener('change', (e) => {
        $('fallbackFields').classList.toggle('hidden', !e.target.checked);
      });

      $('provider').addEventListener('change', () => {
        const p = $('provider').value;
        if (p === 'cloudflare-ai') {
          $('model').value = '@cf/meta/llama-3.1-8b-instruct';
        } else if (p === 'gemini') {
          $('model').value = 'gemini-2.5-flash';
        } else if (p === 'openai-compatible') {
          $('model').value = 'openai/gpt-4o-mini';
        }
      });

      $('copyUrlBtn').addEventListener('click', async () => {
        const text = $('installUrl').textContent;
        try {
          await navigator.clipboard.writeText(text);
          $('copyUrlBtn').textContent = 'Copied';
          setTimeout(() => { $('copyUrlBtn').textContent = 'Copy URL'; }, 1600);
        } catch {
          setStatus($('saveStatus'), 'Copy failed — select and copy the URL manually.', 'err');
        }
      });

      $('testProviderBtn').addEventListener('click', async () => {
        const btn = $('testProviderBtn');
        btn.disabled = true;
        setStatus($('testResult'), 'Testing live provider connection…', '');
        try {
          const res = await fetch('/api/test-provider', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              configId: currentConfigId || undefined,
              provider: $('provider').value,
              apiKey: $('apiKey').value.trim() || undefined,
              model: $('model').value.trim(),
              baseUrl: $('baseUrl').value.trim() || undefined,
            }),
          });
          const data = await res.json();
          setStatus($('testResult'), data.message || (data.ok ? 'Connected' : 'Failed'), data.ok ? 'ok' : 'err');
        } catch {
          setStatus($('testResult'), 'Network error while testing provider.', 'err');
        } finally {
          btn.disabled = false;
        }
      });

      $('configForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('saveBtn');
        btn.disabled = true;
        setStatus($('saveStatus'), 'Encrypting and saving configuration…', '');

        const customAddons = $('customSubtitleAddons').value
          .split('\\n')
          .map((s) => s.trim())
          .filter(Boolean);

        const payload = {
          configId: currentConfigId || undefined,
          provider: $('provider').value,
          apiKey: $('apiKey').value.trim() || undefined,
          model: $('model').value.trim(),
          baseUrl: $('baseUrl').value.trim(),
          targetLanguage: $('targetLanguage').value,
          quality: $('quality').value,
          chunkSize: Number($('chunkSize').value),
          contextWindow: Number($('contextWindow').value),
          maxConcurrency: Number($('maxConcurrency').value),
          retryPolicy: { maxRetries: Number($('maxRetries').value) },
          enableBackgroundPrewarm: $('enableBackgroundPrewarm').checked,
          enableOpenSubtitlesV3: $('enableOpenSubtitlesV3').checked,
          enablePodnapisi: $('enablePodnapisi').checked,
          subdlApiKey: $('subdlApiKey').value.trim() || undefined,
          subsourceApiKey: $('subsourceApiKey').value.trim() || undefined,
          customSubtitleAddons: customAddons,
          fallbackProvider: $('enableFallback').checked
            ? {
                kind: $('fallbackKind').value,
                model: $('fallbackModel').value.trim(),
                apiKey: $('fallbackApiKey').value.trim() || undefined,
                baseUrl: $('fallbackBaseUrl').value.trim() || undefined,
              }
            : null,
        };

        try {
          const res = await fetch('/api/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (!res.ok) {
            setStatus($('saveStatus'), data.error || 'Failed to save configuration.', 'err');
            return;
          }
          currentConfigId = data.configId;
          $('apiKey').value = '';
          $('fallbackApiKey').value = '';
          $('subdlApiKey').value = '';
          $('subsourceApiKey').value = '';
          if (history.replaceState && data.configureUrl) {
            history.replaceState(null, '', '/c/' + encodeURIComponent(data.configId) + '/configure');
          }
          updateInstallBar(data.installUrl, data.nuvioDeepLink);
          $('configModeHint').textContent = 'Active encrypted config profile: ' + data.configId;
          if (data.config?.hasApiKey) {
            $('apiKeyHint').textContent = 'Saved key: ' + data.config.maskedApiKey + ' (leave blank to keep existing key)';
          }
          setStatus($('saveStatus'), 'Saved. Paste the Manifest URL above into Nuvio Addons.', 'ok');
        } catch {
          setStatus($('saveStatus'), 'Network error while saving configuration.', 'err');
        } finally {
          btn.disabled = false;
        }
      });

      $('refreshStatsBtn').addEventListener('click', () => {
        loadStats();
        loadHealth();
      });

      $('clearCacheBtn').addEventListener('click', async () => {
        const btn = $('clearCacheBtn');
        btn.disabled = true;
        setStatus($('cacheStatus'), 'Clearing translation cache…', '');
        try {
          const headers = {};
          const token = $('adminToken').value.trim();
          if (token) headers['Authorization'] = 'Bearer ' + token;
          const res = await fetch('/api/cache', { method: 'DELETE', headers });
          const data = await res.json();
          if (!res.ok) {
            setStatus($('cacheStatus'), data.error || 'Failed to clear cache.', 'err');
            return;
          }
          setStatus($('cacheStatus'), 'Cleared ' + (data.cleared ?? 0) + ' cached translation(s).', 'ok');
          await loadStats();
        } catch {
          setStatus($('cacheStatus'), 'Network error clearing cache.', 'err');
        } finally {
          btn.disabled = false;
        }
      });

      Promise.all([loadHealth(), loadConfig(), loadStats()]);
    })();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
