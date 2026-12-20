# Attachments On-Demand

On-demand hydration for **0-byte placeholder attachment files** mapped to remote WebDAV/HTTP folder rules in Obsidian (Desktop & Mobile).

## Demo

Opening a note that embeds a **0-byte placeholder** (`_ignore/assets/pics/20220223104737.png`) automatically fetches the real file from the mapped WebDAV folder and hands rendering straight back to Obsidian's native renderer:

| 1. 0-byte placeholder (hydrating on view) | 2. Native Obsidian render after hydration |
| :---: | :---: |
| ![0-byte placeholder loading](assets/demo-loading.png) | ![Hydrated native render](assets/demo-hydrated.png) |

## Concept

Instead of syncing gigabytes of binary attachments to mobile devices or storing URLs inside placeholder files, configure **Folder Mapping Rules** (`localFolder -> remoteBaseUrl`):

- Example rule: `_ignore/assets` ↔ `https://example.com/dav/assets`
- Any **0-byte empty file** inside `_ignore/assets/` with an allowed extension (e.g. `_ignore/assets/pics/20220223104737.png`) is recognized synchronously as a placeholder and mapped deterministically to `https://example.com/dav/assets/pics/20220223104737.png`.
- Run **Update all placeholders** (or configure **Startup auto-update delay** to run it automatically once after Obsidian loads) to recursively scan (`PROPFIND Depth: 1`) remote directories, create missing 0-byte placeholders locally, and clean up local files missing from remote once the scan completes cleanly (0-byte placeholders are deleted directly; non-empty files follow your Obsidian deletion preference).
- When Obsidian renders an image, audio, video, or PDF embed/view:
  1. The plugin intercepts `app.vault.getResourcePath(file)` synchronously and returns a unique SVG loading sentinel.
  2. It downloads the real bytes (using HTTP `Range` chunked streaming with per-chunk retry, live progress notices for large files, and `adapter.appendBinary`), validates the payload, and commits the real file locally.
  3. It updates matching DOM elements (`<img>`, `<video>`, `<audio>`, `<source>`, preserving media fragments like `#t=0.001`) and hands everything back to Obsidian's native renderer.
- Whenever you want to free up mobile storage, run **Dehydrate all folders** (or per-rule **Dehydrate**, or configure **Max local cache size (MiB)** for automatic LRU eviction) to truncate hydrated files back to 0-byte placeholders — no sidecar database needed.

## Strict Boundaries

- **Cloud -> Local one-way only**: No uploading, no remote rename/delete.
- **No Sync Engine coupling**: Works as a standalone Obsidian plugin.
- **Sync exclusion required**: Exclude all rule folders in your bidirectional sync plugins (e.g. Sync Engine, fast-note-sync) so hydrated files are not uploaded back.

## Development

```bash
pnpm install
pnpm test
pnpm run build
```

Copy `manifest.json`, `main.js`, and `styles.css` into `<vault>/.obsidian/plugins/attachments-on-demand/`.
