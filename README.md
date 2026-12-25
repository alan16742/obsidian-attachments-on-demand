# Attachments On-Demand

Keep binary attachments in WebDAV or S3-compatible storage instead of syncing full files across devices. Local vault folders hold lightweight **0-byte placeholders** that download on demand when viewed and can be dehydrated back to 0 bytes anytime.

## Demo

Opening a note with a 0-byte placeholder fetches the file automatically and hands it back to Obsidian's native renderer:

| 1. Loading placeholder | 2. Native render after download |
| :---: | :---: |
| ![0-byte placeholder loading](assets/demo-loading.png) | ![Hydrated native render](assets/demo-hydrated.png) |

## Boundaries

- **Exclude rule folders from sync**: Add all rule folders to your sync tool's ignore list (Obsidian Sync, Git, iCloud, etc.) so downloaded or newly created attachments are not synced twice.
- **No automatic remote delete or rename**: Normal local deletions and renames never modify remote storage, and moving a file never creates a 0-byte placeholder at the old path. When **Allow uploads** is enabled and you move a previously synced non-empty file, a clickable notice lets you open the **AOD Sync** panel to explicitly **Delete remote** or **Keep** the old remote copy (it waits until the moved copy finishes uploading). Remote objects are otherwise only deleted when you explicitly choose **AOD: Delete local & remote** from the file/folder context menu (requires **Allow uploads**; S3 credentials need `s3:DeleteObject`).
- **Not on the official Obsidian plugin marketplace**: This plugin monkey-patches Obsidian's `app.vault.getResourcePath` (via `monkey-around`) to intercept 0-byte placeholders on demand, so it will not be published on the official Community Plugins marketplace. Install it manually (see [Development](#development)).

## How It Works

Configure one or more **Folder Mapping Rules** linking a vault folder (e.g. `_ignore/assets`) to a WebDAV directory or S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi, `rclone serve s3`, etc.):

- **On-demand download**: Any 0-byte file in an enabled rule folder with an allowed extension is fetched automatically when Obsidian displays it (images, audio, video, PDFs).
- **Placeholder refresh**: **Refresh all placeholders** is strictly one-way cloud → local sync (never writes to remote). It scans the remote folder, creates missing 0-byte placeholders locally, cleans up stale 0-byte placeholders once the scan completes cleanly, adopts matching same-size local files with no baseline, and populates the **AOD Sync** conflict panel without uploading or overwriting non-empty files:
  - Stale 0-byte placeholders are deleted permanently (bypassing Trash).
  - Non-empty local-only files are **never deleted, moved, or auto-uploaded** by placeholder sync: they stay untouched, are no longer treated as managed cache (so automatic cache eviction and manual Dehydrate will never truncate them), and are reported in the sync summary (clickable when **Allow uploads** is enabled to open **AOD Sync**). Use **Upload non-conflicting files** if you want to upload them.
  - Active hydrations and pending uploads are always skipped during cleanup.
- **Allow uploads**: Disabled globally by default. When enabled, newly created, moved, renamed, or edited non-empty attachments observed while Obsidian is running upload automatically and stay cached locally; **Upload non-conflicting files** (for offline changes and retries) also runs. When disabled, no new uploads start and queued uploads pause while remaining protected from cleanup, dehydration, and cache eviction (already in-flight uploads may still finish; re-enabling resumes pending tasks).
  - **Version checks & conflicts**: For already-synced files with a strong remote version token (`ETag` or `Last-Modified`), local edits fast-forward upload only when the remote version has not changed; if remote changed, if both sides changed, or if the server provides only a weak version token, the file is sent to the **AOD Sync** right-sidebar panel (**Open status & conflicts panel**) so you can choose **Download** or **Upload**. New files colliding with an existing remote object during real-time upload are renamed with a millisecond timestamp (`name_YYYYMMDDHHmmssSSS.ext`), note links are updated, a 0-byte placeholder is restored at the original path, and a clickable notice opens the renamed file.
  - When a scan detects that remote changed while the local copy is untouched, the local file is silently re-downloaded.
  - The **AOD Sync** panel also provides **Refresh**, **Upload**, and **Clear queue** actions (removing queued records; uploads already in progress may still finish), lists queued/failed/blocked uploads with per-item **Retry** and **Remove** buttons, and shows stale remote copies after file moves.
  - Each rule card in settings includes a **Test connection** button and warns if pending uploads exist when modifying mapping fields or deleting a rule.
- **File & folder context menu**:
  - **AOD: Refresh placeholders** (file or folder inside an enabled rule), **AOD: Dehydrate** / **Dehydrate folder** (managed files only), **AOD: Retry download** (0-byte placeholder currently in failure cooldown), and **AOD: Copy remote URL** (single attachment).
  - **Explicit remote delete**: When **Allow uploads** is enabled, right-clicking an attachment, multi-selected attachments, or a subfolder inside an enabled rule offers **AOD: Delete local & remote** (or folder/multi-file variants; up to 100 files at a time). Remote objects are deleted first, and local copies are removed only after remote deletion succeeds: 0-byte placeholders are deleted permanently, non-empty files follow your Obsidian deletion setting, and non-attachment files in subfolders are kept untouched.
- **Space reclamation**:
  - **Max local cache size (MiB)** automatically truncates least-recently-used **managed** cache files (files downloaded or uploaded by the plugin whose local copy has not been modified) back to 0-byte placeholders; unmanaged files are never automatically evicted.
  - Manual **Dehydrate** / **Dehydrate all folders** truncates only managed cached files back to 0-byte placeholders; unmanaged files are kept untouched.

## Development

```bash
pnpm install
pnpm test
pnpm run build
```

Copy `manifest.json`, `main.js`, and `styles.css` into `<vault>/.obsidian/plugins/attachments-on-demand/`.
