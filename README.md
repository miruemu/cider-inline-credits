<p align="center">
  <img src="./icon.svg" width="96" height="96" alt="Inline Credits Logo" />
</p>

# Inline Credits for Cider 4

Displays **Mixing Engineer**, **Mastering Engineer**, **Producer**, **Recording Engineer**, **Composer / Writer**, and **Arranger** credits directly inside album/playlist track rows and in the bottom Now Playing bar in **Cider 4** — no extra clicks to open View Credits.

## Features

- **6 configurable credit roles:** `Mix`, `Master`, `Prod`, `Rec`, `Writer`, and `Arr` — toggle any combination individually.
- **One-click presets:**
  - **Sound Engineer** *(default)* — `Mix + Master + Prod`
  - **Songwriting** — `Prod + Writer + Arr`
  - **Mix Only** — `Mix`
- **Clean inline layout with zero overlap:** Automatically reserves space in `.title-section`, caps visible inline tags with a `+N` counter when many roles are enabled, and collapses into a compact pill on narrow playlist columns (hover any row badge for the full list).
- **Now Playing bar badge:** Compact `Credits` button aligned with the top row of the bottom track card:
  - **Hover:** Instant popup card with all enabled credits for the current track.
  - **Left-click:** Open presets & role filter menu.
  - **Right-click** or **`Alt+C`:** Quickly hide or show everything.
- **Fast & lightweight:** Batches Apple Music catalog requests (up to 15 tracks per call), lazy-loads visible rows via `IntersectionObserver`, and caches results locally for 30 days.
- **Works with library tracks:** Automatically resolves `library-songs` to catalog IDs.
- **Zero dependencies:** Plain ES module, no build step required.

## Installation

### Manual install (Cider 4)

1. Download `dev.miruemu.inline-credits.zip` from [Releases](https://github.com/miruemu/cider-inline-credits/releases).
2. Extract `plugin.yml` and `plugin.js` into a folder named `dev.miruemu.inline-credits` inside your Cider plugins directory:
   - **Windows (Cider 4 .NET):** `%APPDATA%\sh.cider.dotnet\plugins\dev.miruemu.inline-credits\`
   - **macOS:** `~/Library/Application Support/sh.cider.electron/plugins/dev.miruemu.inline-credits/`
   - **Linux:** `~/.config/sh.cider.electron/plugins/dev.miruemu.inline-credits/`
3. Restart Cider and enable **Inline Credits** under **Settings → Plugins**.

## Notes

- Credits are fetched directly from Apple Music's catalog metadata (`include=credits`). If a release has no credits listed in Apple Music for the selected roles, no badge is shown for that track.
- UI labels automatically adapt to English (default) or Russian based on system locale.

## License

[MIT](./LICENSE)
