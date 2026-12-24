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
- **Placeholder sync**: **Update all placeholders** is strictly cloud → local read-only sync. It scans the remote folder, creates missing 0-byte placeholders locally, and cleans up stale 0-byte placeholders once the scan completes cleanly:
  - Stale 0-byte placeholders are deleted directly.
  - Non-empty local-only files are **never deleted, moved, or auto-uploaded** by placeholder sync: they stay untouched, are unmarked from managed cache (so automatic LRU eviction and default dehydration will never truncate them), and are reported in the sync summary. Use **Upload local files missing on remote** if you want to upload them, or delete them manually in Obsidian.
  - Active hydrations and pending uploads are always skipped during cleanup.
- **Allow uploads**: Disabled globally by default. When enabled, newly added, moved, or renamed non-empty attachments in enabled rule folders upload automatically and stay cached locally after upload; manual **Upload local files missing on remote** and pending retries also run. When disabled, all uploads stop and any already-queued uploads pause while remaining protected from cleanup, dehydration, and cache eviction (re-enabling resumes them).
  - On remote name collisions, the default mode renames the local file with a millisecond timestamp (`name_YYYYMMDDHHmmssSSS.ext`), updates note links automatically, restores a 0-byte placeholder at the original path for the existing remote file, and uploads the renamed file. Enable **Overwrite existing remote files** to overwrite instead (this also re-uploads in-place edits to existing files).
- **Explicit remote delete (context menu)**: When **Allow uploads** is enabled, right-clicking an attachment, multi-selected attachments, or a subfolder inside an enabled rule offers **Delete local & remote** (up to 100 files at a time, with confirmation and backlink warning). Remote objects are deleted first (using S3 batch `DeleteObjects` or WebDAV verified folder `DELETE` when safe), and local copies are only removed after remote deletion succeeds (0-byte placeholders via `vault.delete`, non-empty files via Trash).
- **Space reclamation**:
  - **Max local cache size (MiB)** automatically truncates least-recently-used **managed** cache files (files downloaded or uploaded by the plugin whose local copy has not been modified) back to 0-byte placeholders; unmanaged local-only files are never automatically evicted.
  - Manual **Dehydrate** / **Dehydrate all folders** opens a confirmation dialog showing the managed cached files to reclaim; unmanaged local files are always kept untouched.

## Boundaries

- **No automatic remote delete or rename**: Normal local deletions and renames never modify remote storage. Remote objects are only deleted when you explicitly choose **Delete local & remote** from the file/folder context menu (requires **Allow uploads**; S3 credentials need `s3:DeleteObject`).
- **Exclude rule folders from sync**: Add all rule folders to your sync tool's ignore list (Obsidian Sync, Git, iCloud, etc.) so downloaded or newly created attachments are not synced twice.
- **Standalone**: Works independently of any sync plugin.

## Development

```bash
pnpm install
pnpm test
pnpm run build
```

Copy `manifest.json`, `main.js`, and `styles.css` into `<vault>/.obsidian/plugins/attachments-on-demand/`.
