# Design System — Nuvio AI Subtitle Translator

## Art Direction
Cinema-grade dark control room inspired by modern streaming tools (Nuvio, Letterboxd, Linear): obsidian slate canvas, crisp hairline borders, tabular numerals for live telemetry, zero decorative clutter, zero fake metrics.

## Tokens
- **Canvas (`--bg`)**: `#090C12`
- **Surface (`--surface`)**: `#111622`
- **Surface Elevated (`--surface-2`)**: `#171E2E`
- **Border (`--border`)**: `rgba(148, 163, 184, 0.16)`
- **Border Focus (`--border-focus`)**: `#38BDF8`
- **Text Primary (`--text`)**: `#F1F5F9` (contrast > 14:1 on `--bg`)
- **Text Secondary (`--text-muted`)**: `#94A3B8` (contrast > 6.5:1 on `--surface`)
- **Accent (`--accent`)**: `#38BDF8` (sky cyan, primary focus & actions)
- **Accent Hover (`--accent-hover`)**: `#0EA5E9`
- **Success (`--ok`)**: `#34D399`
- **Warning (`--warn`)**: `#FBBF24`
- **Danger (`--danger`)**: `#F87171`
- **Typography**: System UI sans (`Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`) + Monospace (`ui-monospace, SFMono-Regular, Menlo, monospace`) with `font-variant-numeric: tabular-nums` for telemetry and URLs.
- **Spacing Scale**: `4px, 8px, 12px, 16px, 24px, 32px`
- **Radii**: `8px` (inputs/buttons), `12px` (cards), `999px` (status pills)
- **Accessibility**: WCAG 2.2 AA contrast, visible 2px focus rings, semantic `<label for>`, keyboard navigable, `aria-live="polite"` status regions, respects `prefers-reduced-motion`.
