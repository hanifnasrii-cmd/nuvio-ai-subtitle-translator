import type { Env, NuvioManifest } from '../types.ts';
import { jsonResponse, loadConfigById } from './configuration.ts';

/**
 * Generates a strictly compliant Nuvio / Stremio addon manifest.
 * Follows https://nuvio.tv/docs/addon-protocol and NuvioMobile/NuvioTV AddonManifestParser.kt.
 */
export async function handleManifest(
  request: Request,
  env: Env,
  configId?: string,
): Promise<Response> {
  const url = new URL(request.url);
  const config = await loadConfigById(env, configId);
  const isReady = Boolean(config.apiKey || (config.provider === 'cloudflare-ai' && env.AI));

  const manifest: NuvioManifest = {
    id: 'my.nuvio.ai.subtitle.translator',
    version: env.ADDON_VERSION || '1.0.0',
    name: 'Nuvio AI Subtitles (Bahasa Melayu)',
    description:
      'Universal multi-provider AI subtitle localization into natural Malaysian Bahasa Melayu. Aggregates OpenSubtitles, SubDL, SubSource, Podnapisi, and custom Nuvio subtitle addons with character-consistent, context-aware translation.',
    logo: `${url.origin}/logo.svg`,
    types: ['movie', 'series'],
    // Omitting idPrefixes allows matching IMDb (tt), TMDB, Kitsu, and custom addon IDs
    resources: [
      {
        name: 'subtitles',
        types: ['movie', 'series'],
      },
    ],
    catalogs: [],
    behaviorHints: {
      configurable: true,
      configurationRequired: !isReady,
    },
  };

  return jsonResponse(manifest, 200, {
    'Cache-Control': 'public, max-age=300',
  });
}

export function handleLogo(): Response {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="none">
  <rect width="256" height="256" rx="56" fill="#0B0F17"/>
  <rect x="8" y="8" width="240" height="240" rx="48" stroke="#1F2937" stroke-width="4"/>
  <rect x="38" y="64" width="180" height="114" rx="20" fill="#111827" stroke="#38BDF8" stroke-width="5"/>
  <rect x="64" y="100" width="96" height="12" rx="6" fill="#F8FAFC"/>
  <rect x="64" y="124" width="128" height="12" rx="6" fill="#38BDF8"/>
  <rect x="64" y="148" width="76" height="12" rx="6" fill="#94A3B8"/>
  <circle cx="196" cy="186" r="28" fill="#0EA5E9"/>
  <text x="196" y="194" text-anchor="middle" fill="#0B0F17" font-family="system-ui,sans-serif" font-size="22" font-weight="800">MY</text>
</svg>`;

  return new Response(svg, {
    status: 200,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=86400',
    },
  });
}
