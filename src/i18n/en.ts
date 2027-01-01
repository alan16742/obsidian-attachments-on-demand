export const en = {
  // Common / shared
  "common.cancel": "Cancel",
  "common.working": "Working...",
  "common.upload": "Upload",
  "common.uploadAll": "Upload all",
  "common.download": "Download",
  "common.downloadAll": "Download all",
  "common.delete": "Delete",
  "common.deleteAll": "Delete all",
  "common.deleteRemote": "Delete remote",
  "common.retry": "Retry",
  "common.remove": "Remove",
  "common.refresh": "Refresh",
  "common.keep": "Keep",
  "common.keepAll": "Keep all",
  "common.dismiss": "Dismiss",
  "common.dismissAll": "Dismiss all",
  "common.clearQueue": "Clear queue",
  "common.dehydrate": "Dehydrate",

  // Status bar
  "statusBar.saveFailed": "↑ {pending} (save failed)",
  "statusBar.saveFailedTitle":
    "Attachments On-Demand: failed to save upload queue ({error}). Click to open AOD Sync panel.",
  "statusBar.paused": "↑ {pending} (paused)",
  "statusBar.pausedTitle":
    "Attachments on-demand: uploads paused. Click to open AOD sync panel.",
  "statusBar.failed": "↑ {pending} ({failed} failed)",
  "statusBar.defaultTitle":
    "Attachments on-demand: click to open AOD sync panel.",
  "statusBar.uploadingTitle":
    "Attachments on-demand: uploading attachments. Click to open AOD sync panel.",
  "statusBar.queuedTitle":
    "Attachments on-demand: uploads queued. Click to open AOD sync panel.",
  "statusBar.downloadingTitle":
    "Attachments on-demand: downloading attachments. Click to open AOD sync panel.",

  // Main / Hydrator / Uploader notices
  "notice.persistError":
    "Attachments On-Demand: failed to save pending upload queue ({error}). Pending uploads remain active in memory until Obsidian restarts.",
  "notice.loadFailed":
    "Attachments On-Demand: failed to load {fileName} ({reason})",
  "notice.uploadFailed":
    "Attachments On-Demand: failed to upload {fileName} ({reason})",

  // Commands
  "command.refreshAllPlaceholders": "Refresh all placeholders",
  "command.uploadNonConflictingFiles": "Upload non-conflicting files",
  "command.clearPendingUploads": "Clear pending uploads",
  "command.openConflictsPanel": "Open status & conflicts panel",
  "command.dehydrateAllFolders": "Dehydrate all folders",

  // Context menu
  "menu.refreshPlaceholders": "AOD: Refresh placeholders",
  "menu.downloadFolder": "AOD: Download folder",
  "menu.downloadFiles": "AOD: Download {count} files",
  "menu.download": "AOD: Download",
  "menu.copyRemoteUrl": "AOD: Copy remote URL",
  "menu.dehydrateFolder": "AOD: Dehydrate folder",
  "menu.dehydrateFiles": "AOD: Dehydrate {count} files",
  "menu.dehydrate": "AOD: Dehydrate",
  "menu.deleteFolder": "AOD: Delete folder attachments (local & remote)",
  "menu.deleteFiles": "AOD: Delete {count} files (local & remote)",
  "menu.delete": "AOD: Delete local & remote",

  // AOD Sync side panel
  "panel.title": "AOD sync",
  "panel.persistError": "Upload queue save failed: {error}",
  "panel.transfers": "Transfers",
  "panel.downloading": "Downloading...",
  "panel.uploading": "Uploading...",
  "panel.badge.blocked": "Blocked",
  "panel.badge.failed": "Failed",
  "panel.badge.queued": "Queued",
  "panel.badge.paused": "Paused",
  "panel.badge.localOnly": "Local only",
  "panel.badge.moved": "Moved",
  "panel.summary.downloading": "{count} downloading",
  "panel.summary.queued": "{count} queued",
  "panel.summary.uploading": "{count} uploading",
  "panel.summary.failed": "{count} failed",
  "panel.summary.blocked": "{count} blocked",
  "panel.summary.paused": "Paused",
  "panel.conflictsTitle": "Conflicts ({count})",
  "panel.conflictsEmpty": "No conflicts detected.",
  "panel.conflict.bothModified": "Both modified",
  "panel.conflict.unknownRemote": "Remote exists (no baseline)",
  "panel.conflict.weakRemoteVersion": "Weak remote version",
  "panel.localOnlyTitle": "Local-only files ({count})",
  "panel.localOnlyHint":
    'Uploads are disabled. Enable "allow uploads" in settings to upload.',
  "panel.staleCopiesTitle": "Old remote copies ({count})",
  "panel.showAll": "Show all ({count})",

  // Settings tab
  "settings.syncWarning":
    "Important: Exclude all configured rule folders from your sync tools so downloaded or newly created attachments are not synced twice.",
  "settings.section.rules": "Folder mapping rules (top to bottom)",
  "settings.addRule": "Add rule",
  "settings.refreshAllPlaceholders": "Refresh all placeholders",
  "settings.section.storage": "Storage & transfers",
  "settings.maxCache.name": "Max local cache size (MiB)",
  "settings.maxCache.desc":
    "Soft cap for cached attachments (0 = unlimited, max {max} MiB). Excess files are dehydrated to 0-byte placeholders. Using {bytes} across {count} file(s).",
  "settings.maxCache.trimNow": "Trim now",
  "settings.maxCache.unlimitedNotice": "Max local cache size is 0 (unlimited).",
  "settings.maxCache.trimmedNotice":
    "Trimmed {count} file(s), reclaimed {bytes}.",
  "settings.maxCache.withinLimitNotice":
    "Local cache is already within the configured limit.",
  "settings.autoUpdateDelay.name": "Startup auto-refresh delay (seconds)",
  "settings.autoUpdateDelay.desc":
    "Auto-refresh placeholders after startup (0 = disabled, max {max} s). Takes effect next startup.",
  "settings.extensions.name": "Allowed extensions",
  "settings.extensions.desc":
    "File extensions (without dots, comma- or space-separated) managed by this plugin.",
  "settings.directLink.name": "Direct remote streaming",
  "settings.directLink.desc":
    "Load selected 0-byte file types directly via remote URLs on supported backends without downloading locally; falls back to local download otherwise.",
  "settings.directLink.category.image": "Images",
  "settings.directLink.category.audio": "Audio",
  "settings.directLink.category.video": "Video",
  "settings.directLink.category.pdf": "PDF",
  "settings.chunkSize.name": "Chunk size (MiB)",
  "settings.chunkSize.desc":
    "Chunk size for large file transfers when supported by the backend ({min}–{max} MiB).",
  "settings.chunkConcurrency.name": "Chunk concurrency per file",
  "settings.chunkConcurrency.desc":
    "Concurrent chunk requests when downloading or uploading a large file ({min}–{max}).",
  "settings.maxConcurrentFiles.name": "Max concurrent files",
  "settings.maxConcurrentFiles.desc":
    "Global maximum number of files hydrating or uploading simultaneously ({min}–{max}).",
  "settings.allowUpload.name": "Allow uploads",
  "settings.allowUpload.desc":
    "Automatically upload newly created, moved, or edited attachments. Conflicts are never auto-overwritten; disabling pauses queued uploads.",
  "settings.maxUploadSize.name": "Max upload file size (MiB)",
  "settings.maxUploadSize.desc":
    "Maximum size of a single uploaded file ({min}–{max} MiB). Larger files stay local.",
  "settings.maxNonRangeFallback.name": "Non-Range fallback limit (MiB)",
  "settings.maxNonRangeFallback.desc":
    "Maximum file size accepted when the server ignores Range requests ({min}–{max} MiB).",
  "settings.failureCooldown.name": "Failure retry cooldown (seconds)",
  "settings.failureCooldown.desc":
    "Minimum wait before a failed placeholder can be retried on next view ({min}–{max} s).",
  "settings.section.diagnostics": "Diagnostics",
  "settings.showErrorNotices.name": "Show error notices",
  "settings.showErrorNotices.desc":
    "Display a notice when hydration, upload, or a quiet placeholder refresh fails.",
  "settings.debugLogging.name": "Debug logging",
  "settings.debugLogging.desc":
    "Log hydration, upload, and remote scan details to the developer console.",
  "settings.retryFailed.name": "Retry failed hydrations",
  "settings.retryFailed.desc":
    "Clear failure cooldowns so failed placeholders retry immediately.",
  "settings.retryFailed.button": "Clear failure cooldowns",
  "settings.retryFailed.clearedNotice.one":
    "Cleared {count} failed hydration cooldown.",
  "settings.retryFailed.clearedNotice.other":
    "Cleared {count} failed hydration cooldowns.",
  "settings.retryFailed.noneNotice": "No failed hydrations to clear.",

  // Rule card
  "settings.rule.defaultTitle": "Rule #{index}",
  "settings.rule.expand": "Expand rule",
  "settings.rule.collapse": "Collapse rule",
  "settings.rule.moveUp": "Move rule up",
  "settings.rule.moveDown": "Move rule down",
  "settings.rule.disabledTag": "Disabled",
  "settings.rule.remove": "Remove rule",
  "settings.rule.removeConfirm": 'Remove rule "{name}"?',
  "settings.rule.removePendingNotice.one":
    "{count} pending upload is still queued for this rule. Removing the rule will leave it paused or reassigned.",
  "settings.rule.removePendingNotice.other":
    "{count} pending uploads are still queued for this rule. Removing the rule will leave them paused or reassigned.",
  "settings.rule.editPendingWarning.one":
    "{count} pending upload is queued for this rule. Changing the folder or remote target may block or misroute queued uploads.",
  "settings.rule.editPendingWarning.other":
    "{count} pending uploads are queued for this rule. Changing the folder or remote target may block or misroute queued uploads.",
  "settings.rule.incomplete":
    "Incomplete rule: please fill in the required (*) fields.",
  "settings.rule.shadowed":
    'Shadowed by earlier rule "{other}": move this rule higher to take effect.',
  "settings.rule.enabled": "Enabled",
  "settings.rule.localFolder.name": "Local folder",
  "settings.rule.localFolder.desc":
    "Fixed folder or ./ subfolder pattern (* matches folder names only):\n_ignore/assets <-> https://example.com/assets\n./assets/media <-> https://example.com/vault\n./assets/*.folder <-> https://example.com/vault",
  "settings.rule.provider.name": "Storage provider",
  "settings.rule.customHeaders.name": "Custom headers",
  "settings.rule.customHeaders.desc":
    "Extra HTTP headers sent with requests. Stored in plain text in data.json.",
  "settings.rule.customHeaders.add": "Add header",
  "settings.rule.customHeaders.namePlaceholder": "Header name",
  "settings.rule.customHeaders.valuePlaceholder": "Header value",
  "settings.rule.customHeaders.removeTooltip": "Remove header",
  "settings.rule.testConnection": "Test connection",
  "settings.rule.testingConnection": "Testing connection...",

  // WebDAV fields
  "settings.webdav.remoteBaseUrl.name": "Remote base URL",
  "settings.webdav.remoteBaseUrl.desc":
    "WebDAV base URL mapped to the local folder.",
  "settings.webdav.useBasicAuth.name": "Basic auth",
  "settings.webdav.useBasicAuth.desc":
    "Send HTTP basic auth credentials (can be combined with custom headers).",
  "settings.webdav.username.name": "Username",
  "settings.webdav.password.name": "Password",
  "settings.webdav.password.desc":
    "Stored in Obsidian SecretStorage.",

  // S3 fields
  "settings.s3.endpoint.name": "Endpoint URL",
  "settings.s3.region.name": "Region",
  "settings.s3.region.desc":
    "Region required by the provider (for example, us-east-1 or auto).",
  "settings.s3.bucket.name": "Bucket",
  "settings.s3.prefix.name": "Prefix (optional)",
  "settings.s3.prefix.desc":
    "Optional key prefix inside the bucket (empty for root).",
  "settings.s3.accessKeyId.name": "Access key ID",
  "settings.s3.accessKeyId.desc":
    "Requires list/read permissions (plus write/delete if uploads are enabled).",
  "settings.s3.secretAccessKey.name": "Secret access key",
  "settings.s3.secretAccessKey.desc":
    "Stored in Obsidian SecretStorage.",
  "settings.s3.sessionToken.name": "Session token (optional)",
  "settings.s3.sessionToken.desc":
    "Optional STS token stored in Obsidian SecretStorage.",
  "settings.s3.pathStyle.name": "Path-style addressing",
  "settings.s3.pathStyle.desc":
    "Use endpoint/bucket/key instead of bucket.endpoint/key.",

  // OpenList fields
  "settings.openlist.baseUrl.name": "OpenList URL",
  "settings.openlist.baseUrl.desc":
    "Base URL of your OpenList server (root URL only, e.g. https://example.com).",
  "settings.openlist.remotePath.name": "Remote path",
  "settings.openlist.remotePath.desc":
    "Mount folder path inside OpenList (for example, /assets).",
  "settings.openlist.token.name": "API token",
  "settings.openlist.token.desc":
    "Static API token from OpenList settings (sent as raw authorization header), stored in Obsidian SecretStorage.",
  "settings.openlist.password.name": "Folder password (optional)",
  "settings.openlist.password.desc":
    "Optional OpenList directory access password, stored in Obsidian SecretStorage.",

  // Command / action notices & dialogs
  "action.staleCopy.one":
    'Attachments On-Demand: moved "{name}". Old remote copy still exists — click to open AOD Sync.',
  "action.staleCopy.other":
    "Attachments On-Demand: {count} files moved. Old remote copies still exist — click to open AOD Sync.",
  "action.placeholderRenamed.one":
    'Attachments On-Demand: moved 0-byte placeholder "{name}". Remote file was not moved — rename it on remote storage or download before moving.',
  "action.placeholderRenamed.other":
    "Attachments On-Demand: {count} 0-byte placeholders moved. Remote files were not moved — rename them on remote storage or download before moving.",
  "action.uploadsDisabledForDelete":
    'Attachments on-demand: remote deletion requires "allow uploads" to be enabled in settings.',
  "action.uploadsDisabled":
    'Attachments on-demand: uploads are disabled. Enable "allow uploads" in settings first.',
  "action.uploadsDisabledWithPending.one":
    "Attachments On-Demand: uploads are disabled ({count} pending upload paused).",
  "action.uploadsDisabledWithPending.other":
    "Attachments On-Demand: uploads are disabled ({count} pending uploads paused).",
  "action.noEnabledRules":
    "Attachments on-demand: no enabled folder mapping rules.",
  "action.collisionRenamed":
    'Attachments On-Demand: "{oldName}" already exists on remote. Renamed local copy to "{newName}" and restored 0-byte placeholder. Click to open.',
  "action.ruleDisabled":
    'Attachments On-Demand ("{label}"): rule is disabled.',
  "action.refreshingRule":
    'Attachments On-Demand: refreshing placeholders for "{label}"...',
  "action.refreshInProgress":
    "Attachments on-demand: placeholder update already in progress.",
  "action.clickToOpenPanel": " Click to open AOD sync.",
  "action.syncSummary": 'Attachments On-Demand ("{label}"): {parts}.',
  "action.syncPart.created": "{count} created",
  "action.syncPart.skippedExisting": "{count} already present",
  "action.syncPart.removed.one": "{count} stale placeholder deleted",
  "action.syncPart.removed.other": "{count} stale placeholders deleted",
  "action.syncPart.localOnly.one": "{count} local-only file kept",
  "action.syncPart.localOnly.other": "{count} local-only files kept",
  "action.syncPart.conflict.one": "{count} conflict",
  "action.syncPart.conflict.other": "{count} conflicts",
  "action.syncPart.error.one": "{count} error",
  "action.syncPart.error.other": "{count} errors",
  "action.outcome": "Attachments On-Demand: {parts}.",
  "action.outcome.uploaded": "{count} uploaded",
  "action.outcome.downloaded": "{count} downloaded",
  "action.outcome.failed": "{count} failed",
  "action.dehydrate.noneUnmanaged.one":
    "Attachments On-Demand: no managed cached files to dehydrate ({count} unmanaged local file kept untouched).",
  "action.dehydrate.noneUnmanaged.other":
    "Attachments On-Demand: no managed cached files to dehydrate ({count} unmanaged local files kept untouched).",
  "action.dehydrate.none":
    "Attachments on-demand: no hydrated files to dehydrate.",
  "action.dehydrate.title": "Dehydrate {label}",
  "action.dehydrate.titleAll": "Dehydrate all folders",
  "action.dehydrate.selectedFiles.one": "1 selected file",
  "action.dehydrate.selectedFiles.other": "{count} selected files",
  "action.dehydrate.message.one":
    "{count} managed cached file ({bytes}) will be truncated to 0-byte placeholders and can be re-downloaded on demand.",
  "action.dehydrate.message.other":
    "{count} managed cached files ({bytes}) will be truncated to 0-byte placeholders and can be re-downloaded on demand.",
  "action.dehydrate.unmanagedNotice.one":
    "{count} unmanaged local file ({bytes}) will be kept untouched.",
  "action.dehydrate.unmanagedNotice.other":
    "{count} unmanaged local files ({bytes}) will be kept untouched.",
  "action.dehydrate.done.one":
    "Attachments On-Demand: dehydrated {count} file, reclaimed {bytes}.",
  "action.dehydrate.done.other":
    "Attachments On-Demand: dehydrated {count} files, reclaimed {bytes}.",
  "action.testConnection.moreThanOnePage":
    "Connected (directory has more than one page of entries).",
  "action.testConnection.ok.one":
    "Connected ({count} top-level object visible).",
  "action.testConnection.ok.other":
    "Connected ({count} top-level objects visible).",
  "action.downloaded":
    'Attachments On-Demand: downloaded "{name}".',
  "action.downloadedFromRemote":
    'Attachments On-Demand: downloaded "{name}" from remote.',
  "action.downloadFailed":
    'Attachments On-Demand: failed to download "{name}" ({error}).',
  "action.unknownError": "Unknown error",
  "action.uploaded": 'Attachments On-Demand: uploaded "{name}".',
  "action.uploadedToRemote":
    'Attachments On-Demand: uploaded "{name}" to remote.',
  "action.uploadFailed": 'Attachments On-Demand: failed to upload "{name}".',
  "action.noMatchingRule":
    "Attachments on-demand: no enabled rule matches this file.",
  "action.clipboardUnavailable": "Clipboard API unavailable",
  "action.copiedUrl":
    'Attachments On-Demand: copied remote URL for "{name}".',
  "action.copyUrlFailed":
    "Attachments On-Demand: failed to copy URL ({error}).",
  "action.upload.skippedPending": "{count} already queued or uploading",
  "action.upload.skippedExisting": "{count} already synced",
  "action.upload.noNewWithSkipped":
    "Attachments On-Demand: no new files to upload ({skipped}).",
  "action.upload.noLocalFiles":
    "Attachments on-demand: no local files to upload.",
  "action.upload.noLocalOnlyFiles":
    "Attachments on-demand: no local-only files to upload.",
  "action.upload.blocked": "{count} blocked",
  "action.upload.scanError.one": "{count} scan error",
  "action.upload.scanError.other": "{count} scan errors",
  "action.conflicts.downloadAllTitle": "Download all conflicts",
  "action.conflicts.downloadAllMessage.one":
    "Download from remote and overwrite {count} local file? Local changes in these files will be replaced.",
  "action.conflicts.downloadAllMessage.other":
    "Download from remote and overwrite {count} local files? Local changes in these files will be replaced.",
  "action.conflicts.uploadAllTitle": "Upload all conflicts",
  "action.conflicts.uploadAllMessage.one":
    "Upload local copies and overwrite {count} remote file? Remote versions of these files will be replaced.",
  "action.conflicts.uploadAllMessage.other":
    "Upload local copies and overwrite {count} remote files? Remote versions of these files will be replaced.",
  "action.queue.alreadyEmpty":
    "Attachments on-demand: pending upload queue is already empty.",
  "action.queue.clearTitle": "Clear pending upload queue",
  "action.queue.clearMessage.one":
    "Clear {count} pending upload record? Local files will NOT be deleted. Queued uploads will be removed from the queue; uploads already in progress may still finish.",
  "action.queue.clearMessage.other":
    "Clear {count} pending upload records? Local files will NOT be deleted. Queued uploads will be removed from the queue; uploads already in progress may still finish.",
  "action.queue.cleared.one":
    "Attachments On-Demand: cleared {count} pending upload record.",
  "action.queue.cleared.other":
    "Attachments On-Demand: cleared {count} pending upload records.",
  "action.delete.tooMany":
    "Attachments On-Demand: cannot delete more than {max} files at once (found {count}).",
  "action.delete.permanent":
    "Remote deletion is permanent and cannot be undone.",
  "action.delete.refWarning.one.single":
    "Warning: {count} note currently links to this path.",
  "action.delete.refWarning.one.multi":
    "Warning: {count} note currently links to these paths.",
  "action.delete.refWarning.other.single":
    "Warning: {count} notes currently link to this path.",
  "action.delete.refWarning.other.multi":
    "Warning: {count} notes currently link to these paths.",
  "action.delete.busy.one":
    "{count} selected file is queued for upload or currently transferring. Wait for it to finish or clear the pending upload queue first.",
  "action.delete.busy.other":
    "{count} selected files are queued for upload or currently transferring. Wait for them to finish or clear the pending upload queue first.",
  "action.delete.folderTitle": 'Delete folder "{name}" (local & remote)',
  "action.delete.title": "Delete local & remote",
  "action.delete.folderMessage.one":
    'Delete {count} attachment file inside "{name}" from remote storage and local vault? Non-empty local files will be removed per your Obsidian deletion setting (non-attachment files are kept untouched).',
  "action.delete.folderMessage.other":
    'Delete {count} attachment files inside "{name}" from remote storage and local vault? Non-empty local files will be removed per your Obsidian deletion setting (non-attachment files are kept untouched).',
  "action.delete.singleLocalMessage":
    'Delete "{name}" from remote storage and remove the local copy (per your Obsidian deletion setting)?',
  "action.delete.singlePlaceholderMessage":
    'Delete "{name}" from remote storage and remove its local 0-byte placeholder?',
  "action.delete.multiMessage":
    "Delete {count} selected attachment files from remote storage and local vault? Non-empty local files will be removed per your Obsidian deletion setting.",
  "action.delete.progress":
    "Attachments On-Demand: deleting {count} files from remote and local...",
  "action.delete.remoteFailure.one": "{count} remote failure (kept locally)",
  "action.delete.remoteFailure.other":
    "{count} remote failures (kept locally)",
  "action.delete.localFailure.one": "{count} local failure",
  "action.delete.localFailure.other": "{count} local failures",
  "action.delete.done.one":
    "Attachments On-Demand: deleted {count} file from local and remote.",
  "action.delete.done.other":
    "Attachments On-Demand: deleted {count} files from local and remote.",
  "action.delete.doneWithErrors.one":
    "Attachments On-Demand: deleted {count} file, {details}.",
  "action.delete.doneWithErrors.other":
    "Attachments On-Demand: deleted {count} files, {details}.",
  "action.staleDelete.busy.one":
    "{count} moved file is still queued or uploading at the new path. Wait for upload to finish before deleting the old remote copy.",
  "action.staleDelete.busy.other":
    "{count} moved files are still queued or uploading at the new path. Wait for upload to finish before deleting the old remote copy.",
  "action.staleDelete.outside.one":
    "{count} moved file is outside enabled rule folders (no remote backup will remain).",
  "action.staleDelete.outside.other":
    "{count} moved files are outside enabled rule folders (no remote backup will remain).",
  "action.staleDelete.titleSingle": "Delete old remote copy",
  "action.staleDelete.titleMulti": "Delete {count} old remote copies",
  "action.staleDelete.messageSingle":
    'Delete the old remote copy at "{oldPath}"? Your moved file at "{newPath}" will NOT be modified.',
  "action.staleDelete.messageMulti":
    "Delete {count} old remote copies left behind after moving files? Your moved files at their new locations will NOT be modified.",
  "action.staleDelete.done.one":
    "Attachments On-Demand: deleted {count} old remote copy{suffix}.",
  "action.staleDelete.done.other":
    "Attachments On-Demand: deleted {count} old remote copies{suffix}.",
  "action.staleDelete.failedSuffix": ", {count} failed",
} as const;

export type TranslationKey = keyof typeof en;
