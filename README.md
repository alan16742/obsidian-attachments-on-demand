# Attachments On-Demand

English | [简体中文](README.zh-CN.md)

Keep binary attachments in remote storage instead of syncing full files across devices. Local vault folders hold lightweight **0-byte placeholders** that download on demand when viewed and can be dehydrated back to 0 bytes anytime.

## Supported Storage

- **WebDAV**
- **S3** (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi, `rclone serve s3`, etc.)
- **OpenList**

## Demo

Opening a note with a 0-byte placeholder fetches the file automatically and hands it back to Obsidian's native renderer:

|                 1. Loading placeholder                 |           2. Native render after download           |
| :----------------------------------------------------: | :-------------------------------------------------: |
| ![0-byte placeholder loading](assets/demo-loading.png) | ![Hydrated native render](assets/demo-hydrated.png) |

## Boundaries

- **Exclude rule folders from sync**: Add all rule folders to your sync tool's ignore list (Obsidian Sync, Git, iCloud, etc.) so downloaded or newly created attachments are not synced twice.
- **No automatic remote delete or rename**: Normal local deletions and renames never modify remote storage, and moving a file never creates a 0-byte placeholder at the old path. Moving 0-byte placeholders does not move their remote objects (rename them on remote storage or download before moving). When **Allow uploads** is enabled and you move a previously synced non-empty file, the old remote copy is listed in **AOD Sync** for explicit cleanup (after the moved file finishes uploading). Remote objects are otherwise only deleted via **AOD: Delete local & remote** in the file/folder context menu (requires **Allow uploads**; S3 credentials need `s3:DeleteObject`).
- **Internal API dependency**: This plugin monkey-patches Obsidian's `app.vault.getResourcePath` (via `monkey-around`) to intercept 0-byte placeholders on demand. Obsidian updates may change this internal behavior, so test after major Obsidian upgrades.

## How It Works

Configure one or more **Folder Mapping Rules** linking a vault folder (e.g. `_ignore/assets`) or a `./` subfolder pattern (e.g. `./assets`, `./media/assets`, `./*.assets` — mirrored 1:1 on remote storage without notes) to a supported remote storage target. Rules are matched from **top to bottom**; the first matching enabled rule applies:

- **On-demand download**: Any 0-byte file in an enabled rule folder with an allowed extension is fetched automatically when Obsidian displays it (images, audio, video, PDFs). If a download fails and enters cooldown, right-click the 0-byte file for **AOD: Retry download**.
- **Placeholder refresh**: **Refresh all placeholders** is strictly one-way cloud → local sync (never writes to remote). It scans the remote folder, creates missing 0-byte placeholders locally, deletes stale 0-byte placeholders permanently (bypassing Trash) once the scan completes cleanly, adopts matching same-size local files with no baseline, and populates **AOD Sync** without uploading or overwriting non-empty files:
  - Non-empty local-only files are **never deleted, moved, or auto-uploaded**: they stay untouched, lose their managed-cache status (so cache eviction and Dehydrate will never truncate them), and appear under **Local-only files** in **AOD Sync** until uploaded or dismissed.
  - Active hydrations and pending uploads are always skipped during cleanup.
- **Allow uploads**: Disabled globally by default. When enabled, newly created, moved, renamed, or edited non-empty attachments observed while Obsidian is running upload automatically and stay cached locally; **Upload non-conflicting files** also handles offline changes and retries. When disabled, no new uploads start and queued uploads pause while remaining protected from cleanup, dehydration, and cache eviction (re-enabling resumes them). **Clear pending uploads** / **Clear queue** only removes queued records; local files stay untouched and already in-flight uploads may still finish.
  - **Version checks & conflicts**: For already-synced files with a strong remote version token (`ETag` or `Last-Modified`), local edits fast-forward upload only when the remote version has not changed; if remote changed, both sides changed, or the server provides only a weak version token, the file is sent to **AOD Sync** (**Open status & conflicts panel**) for manual **Download** or **Upload**. New files colliding with an existing remote object during real-time upload are renamed with a millisecond timestamp (`name_YYYYMMDDHHmmssSSS.ext`), note links are updated, and a 0-byte placeholder is restored at the original path.
  - When a scan detects that remote changed while the local copy is untouched, the local file is silently re-downloaded.
- **Explicit remote delete**: When **Allow uploads** is enabled, right-clicking an attachment, multi-selected attachments, or a strict subfolder inside an enabled rule offers **AOD: Delete local & remote** (up to 100 files at a time). Remote objects are deleted first, and local copies are removed only after remote deletion succeeds: 0-byte placeholders are deleted permanently, non-empty files follow your Obsidian deletion setting, and non-attachment files in subfolders are kept untouched.
- **Space reclamation**: Both **Max local cache size (MiB)** (automatic LRU eviction) and manual **Dehydrate** / **Dehydrate all folders** truncate only **managed** cached files (downloaded or uploaded by the plugin and unmodified locally) back to 0-byte placeholders; unmanaged local files are never touched.

## Development

```bash
pnpm install
pnpm test
pnpm run build
```

Copy `manifest.json`, `main.js`, and `styles.css` into `<vault>/.obsidian/plugins/attachments-on-demand/`.
