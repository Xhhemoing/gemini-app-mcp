---
modality: companion
runtime: chrome-mv3
chroma: committed
icon_source: inline-duotone
banned_hex: ["#0f1218", "#2563eb"]
---

# DESIGN.md — Gemini App MCP Extension Popup

## 1. Visual World
- **Material**: Compact tactile bridge micro-instrument (warm porcelain light / warm obsidian dark following `prefers-color-scheme`).
- **Color Strategy**: Committed warm neutrals + semantic status pills (`ok` emerald, `warn` amber, `err` coral).
- **Typography Tension**: Local system sans + `JetBrains Mono` / `Cascadia Code` for ports and pairing tokens with `tabular-nums`.
- **Native Motion**: Progressive CSS `linear()` springs (`--ease-snappy`) + `scale(0.96)` tactile press + calm breathing status dot.
- **Signature Anchor**: `<0.5s` glanceable breathing connection pill + magnetic primary toggle + zero-jargon collapsible settings drawer.
- **Anti-Persona**: Must NEVER revert to an exposed 2018 settings form or leak raw engineering jargon (`zero-tab RPC`).

## 2. Platform & Hard Boundaries
- Chrome MV3 CSP: zero inline `<script>` tags.
- Chrome 152+ popup sizing lock: explicit `width: 344px` on BOTH `html` and `body`.
- Collapse empty feedback elements (`:empty { display: none; }`).
