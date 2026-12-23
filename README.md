# Attachments On-Demand

Keep binary attachments in WebDAV or S3-compatible storage instead of syncing full files across devices. Local vault folders hold lightweight **0-byte placeholders** that download on demand when viewed and can be dehydrated back to 0 bytes anytime.

## Demo

Opening a note with a 0-byte placeholder fetches the file automatically and hands it back to Obsidian's native renderer:

| 1. Loading placeholder | 2. Native render after download |
| :---: | :---: |
| ![0-byte placeholder loading](assets/demo-loading.png) | ![Hydrated native render](assets/demo-hydrated.png) |

## How It Works

Configure one or more **Folder Mapping Rules** linking a vault folder (e.g. `_ignore/assets`) to a WebDAV directory or S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi, `rclone serve s3`, etc.):

- **On-demand download**: Any 0-byte file in an enabled rule folder with an allowed extension is fetched automatically when Obsidian displays it (images, audio, video, PDFs).
- **Placeholder sync**: **Update all placeholders** scans the remote folder, creates missing 0-byte placeholders locally, and cleans up files removed from remote once the scan completes cleanly:
  - Stale 0-byte placeholders are deleted directly.
  - Non-empty local-only files are only removed on manual updates after confirmation (following your Obsidian deletion setting) and are never touched during quiet startup updates.
  - Files waiting to be uploaded are always protected.
- **Allow uploads**: Disabled globally by default. When enabled, newly added or moved non-empty attachments in enabled rule folders upload automatically and stay cached locally after upload; manual **Upload local-only files** and pending retries also run. When disabled, all uploads stop and any already-queued uploads pause while remaining protected from cleanup, dehydration, and cache eviction (re-enabling resumes them).
  - On remote name collisions, the default mode renames the local file with a millisecond timestamp (`name_YYYYMMDDHHmmssSSS.ext`), updates note links automatically, restores a 0-byte placeholder at the original path for the existing remote file, and uploads the renamed file. Enable **Overwrite existing remote files** to overwrite instead.
- **Space reclamation**:
  - **Max local cache size (MiB)** automatically truncates least-recently-used **managed** cache files (files downloaded or uploaded by the plugin whose local copy has not been modified) back to 0-byte placeholders; unmanaged local-only files are never automatically evicted.
  - Manual **Dehydrate** / **Dehydrate all folders** truncates all non-protected non-empty files in the configured rule folder(s) back to 0-byte placeholders (including unmanaged local files not waiting in the upload queue).

## Commands

- **Update all placeholders** — Sync placeholders from remote and prune removed files after confirmation.
- **Dehydrate all folders** — Truncate hydrated files in all enabled rules back to 0-byte placeholders.
- **Upload local-only files** — Queue non-empty local files in enabled rules that do not exist on remote (requires **Allow uploads**).
- **Retry pending uploads** — Retry all queued or failed uploads immediately.
- **Clear pending upload queue** — Drop pending upload records without deleting local files.

## Boundaries

- **No remote delete or rename**: Uploads only add objects (or overwrite if explicitly enabled). Deleting or renaming an already-uploaded local file does not modify remote storage.
- **Exclude rule folders from sync**: Add all rule folders to your sync tool's ignore list (Obsidian Sync, Git, iCloud, etc.) so downloaded or newly created attachments are not synced twice.
- **Standalone**: Works independently of any sync plugin.

## Development

```bash
pnpm install
pnpm test
pnpm run build
```

Copy `manifest.json`, `main.js`, and `styles.css` into `<vault>/.obsidian/plugins/attachments-on-demand/`.
