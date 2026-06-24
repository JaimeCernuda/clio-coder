# Clio Coder Desktop — branding

The Clio Coder desktop app is **GACT Desktop** (`external/gact-tui/apps/desktop`,
a Tauri 2 shell over the SolidJS `@clio/web` frontend) **branded as Clio Coder**.

GACT's frontend is brand-neutral and brand-driven at build time
(`external/gact-tui/apps/branding/README.md`). We keep Clio Coder's identity
*here*, in the clio-coder repo, and the desktop build workflow injects it into
the (generic) gact-tui submodule at build time. gact-tui stays generic; Clio
Coder owns its own brand.

## Files

| File | Injected to (in the submodule) | Purpose |
| --- | --- | --- |
| `brand.json` | `apps/branding/clio-coder/brand.json` | Web brand: name, wordmark, tagline, accent (`#00d4db`), theme tokens, starter prompts, backend repo. Consumed via `GACT_BRAND=clio-coder`. |
| `icon.png` | (regenerated into `apps/desktop/src-tauri/icons/`) | 1024² app-icon source, converted from clio-coder's existing logo (`assets/clio-coder-logo-1024.webp`). The workflow runs `tauri icon` on it to produce the real per-OS icon set. |
| `tauri.clio-coder.conf.json` | `apps/desktop/src-tauri/tauri.clio-coder.conf.json` | Native overlay: `productName`, bundle id `ai.iowarp.cliocoder.desktop`, window title, installer copy. Also pins the webview to the `clio-coder` brand and sets `externalBin: []` (connect-mode, no embedded sidecar). |

The app icon is clio-coder's own logo (the `assets/clio-coder-logo-*.webp` family); `icon.png` here is just the 1024² PNG that `tauri icon` needs.

## How it builds

`.github/workflows/desktop-build.yml`:

1. Checks out clio-coder **with submodules** (pulls in `external/gact-tui`).
2. Copies the files above into the submodule.
3. Builds the webview branded: `GACT_BRAND=clio-coder pnpm --filter @clio/web build`.
4. Builds the native shell with the overlay:
   `pnpm --filter @clio/desktop exec tauri build --config src-tauri/tauri.clio-coder.conf.json`.
5. Uploads the per-OS installers as artifacts.

## Architecture

This desktop app talks to a Clio Coder backend over the **GACT v0.2** contract.
Clio Coder itself speaks **ACP** (`clio acp`), so a generic **ACP⇄GACT bridge**
(`external/gact-tui/adapters/acp`) sits between them:

```
Clio Coder Desktop  --GACT v0.2 (HTTP+SSE)-->  acp bridge  --ACP v1 (stdio)-->  clio acp
```

The bridge needs **no changes to clio-coder** — `clio acp` is a stable interface.

## Follow-ups

- **Web inline logo.** The GACT brand system inlines an *SVG* (`logoSvg`) for the
  in-app wordmark; clio-coder currently ships only raster (`.webp`) logos, so the
  webview falls back to the `markGlyph` "C". Drop an SVG into this dir and add
  `"logoSvg": "logo.svg"` to `brand.json` when one exists. (The desktop *app icon*
  already uses the real raster logo via `icon.png`.)
- **Bundled mode.** Connect-mode only today. A future "bundled" variant could
  ship the `gact-acp-adapter` + a clio-coder runtime as a Tauri sidecar so the
  app works with no separately-running backend.
