import type { TranslationKey } from "./en";

export const zhCN: Record<TranslationKey, string> = {
  // Common / shared
  "common.cancel": "取消",
  "common.working": "处理中...",
  "common.upload": "上传",
  "common.uploadAll": "全部上传",
  "common.download": "下载",
  "common.downloadAll": "全部下载",
  "common.delete": "删除",
  "common.deleteAll": "全部删除",
  "common.deleteRemote": "删除远程",
  "common.retry": "重试",
  "common.remove": "移除",
  "common.refresh": "刷新",
  "common.keep": "保留",
  "common.keepAll": "全部保留",
  "common.dismiss": "忽略",
  "common.dismissAll": "全部忽略",
  "common.clearQueue": "清空队列",
  "common.dehydrate": "脱水",

  // Status bar
  "statusBar.saveFailed": "↑ {pending}（保存失败）",
  "statusBar.saveFailedTitle":
    "Attachments On-Demand：上传队列保存失败（{error}）。点击打开 AOD Sync 面板。",
  "statusBar.paused": "↑ {pending}（已暂停）",
  "statusBar.pausedTitle":
    "Attachments On-Demand：上传已暂停。点击打开 AOD Sync 面板。",
  "statusBar.failed": "↑ {pending}（{failed} 失败）",
  "statusBar.defaultTitle":
    "Attachments On-Demand：点击打开 AOD Sync 面板。",
  "statusBar.uploadingTitle":
    "Attachments On-Demand：正在上传附件。点击打开 AOD Sync 面板。",
  "statusBar.queuedTitle":
    "Attachments On-Demand：有待上传附件。点击打开 AOD Sync 面板。",
  "statusBar.downloadingTitle":
    "Attachments On-Demand：正在下载附件。点击打开 AOD Sync 面板。",

  // Main / Hydrator / Uploader notices
  "notice.persistError":
    "Attachments On-Demand：保存待上传队列失败（{error}）。待上传任务仍保留在内存中，直到 Obsidian 重启。",
  "notice.loadFailed":
    "Attachments On-Demand：加载 {fileName} 失败（{reason}）",
  "notice.uploadFailed":
    "Attachments On-Demand：上传 {fileName} 失败（{reason}）",

  // Commands
  "command.refreshAllPlaceholders": "刷新所有占位符",
  "command.uploadNonConflictingFiles": "上传无冲突文件",
  "command.clearPendingUploads": "清空待上传队列",
  "command.openConflictsPanel": "打开状态与冲突面板",
  "command.dehydrateAllFolders": "脱水所有文件夹",

  // Context menu
  "menu.refreshPlaceholders": "AOD：刷新占位符",
  "menu.downloadFolder": "AOD：下载文件夹",
  "menu.downloadFiles": "AOD：下载 {count} 个文件",
  "menu.download": "AOD：下载",
  "menu.copyRemoteUrl": "AOD：复制远程 URL",
  "menu.dehydrateFolder": "AOD：脱水文件夹",
  "menu.dehydrateFiles": "AOD：脱水 {count} 个文件",
  "menu.dehydrate": "AOD：脱水",
  "menu.deleteFolder": "AOD：删除文件夹附件（本地与远程）",
  "menu.deleteFiles": "AOD：删除 {count} 个文件（本地与远程）",
  "menu.delete": "AOD：删除本地与远程",

  // AOD Sync side panel
  "panel.title": "AOD Sync",
  "panel.persistError": "上传队列保存失败：{error}",
  "panel.transfers": "传输",
  "panel.downloading": "下载中...",
  "panel.uploading": "上传中...",
  "panel.badge.blocked": "已阻塞",
  "panel.badge.failed": "失败",
  "panel.badge.queued": "排队中",
  "panel.badge.paused": "已暂停",
  "panel.badge.localOnly": "仅本地",
  "panel.badge.moved": "已移动",
  "panel.summary.downloading": "{count} 下载中",
  "panel.summary.queued": "{count} 排队中",
  "panel.summary.uploading": "{count} 上传中",
  "panel.summary.failed": "{count} 失败",
  "panel.summary.blocked": "{count} 已阻塞",
  "panel.summary.paused": "已暂停",
  "panel.conflictsTitle": "冲突（{count}）",
  "panel.conflictsEmpty": "未检测到冲突。",
  "panel.conflict.bothModified": "双方已修改",
  "panel.conflict.unknownRemote": "远程已存在（无基线）",
  "panel.conflict.weakRemoteVersion": "远程版本标识较弱",
  "panel.localOnlyTitle": "仅本地文件（{count}）",
  "panel.localOnlyHint": "上传已禁用。请在设置中开启「允许上传」后再上传。",
  "panel.staleCopiesTitle": "旧远程副本（{count}）",
  "panel.showAll": "显示全部（{count}）",

  // Settings tab
  "settings.syncWarning":
    "重要提示：请将所有已配置的规则文件夹从你的同步工具中排除，以免已下载或新建的附件被重复同步。",
  "settings.section.rules": "文件夹映射规则（从上至下）",
  "settings.addRule": "添加规则",
  "settings.refreshAllPlaceholders": "刷新所有占位符",
  "settings.section.storage": "存储与传输",
  "settings.maxCache.name": "最大本地缓存大小（MiB）",
  "settings.maxCache.desc":
    "缓存附件软上限（0 = 不限制，最大 {max} MiB），超出部分将脱水为 0 字节占位符。当前已用 {bytes}（{count} 个文件）。",
  "settings.maxCache.trimNow": "立即清理",
  "settings.maxCache.unlimitedNotice": "最大本地缓存大小为 0（不限制）。",
  "settings.maxCache.trimmedNotice": "已清理 {count} 个文件，释放 {bytes}。",
  "settings.maxCache.withinLimitNotice": "本地缓存当前未超过设定上限。",
  "settings.autoUpdateDelay.name": "启动自动刷新延迟（秒）",
  "settings.autoUpdateDelay.desc":
    "启动后自动刷新占位符的延迟时间（0 = 禁用，最大 {max} 秒），下次启动生效。",
  "settings.extensions.name": "允许的扩展名",
  "settings.extensions.desc":
    "由本插件管理的文件扩展名（不含点号，逗号或空格分隔）。",
  "settings.directLink.name": "远程直连加载",
  "settings.directLink.desc":
    "所选类型的 0 字节文件在支持的后端优先通过远程链接直接访问，不下载到本地；不支持时自动回退本地下载。",
  "settings.directLink.category.image": "图片",
  "settings.directLink.category.audio": "音频",
  "settings.directLink.category.video": "视频",
  "settings.directLink.category.pdf": "PDF",
  "settings.chunkSize.name": "分片大小（MiB）",
  "settings.chunkSize.desc":
    "大文件分片传输的单片大小（{min}–{max} MiB，需后端支持）。",
  "settings.chunkConcurrency.name": "单文件分片并发数",
  "settings.chunkConcurrency.desc":
    "大文件分片下载或上传时的并发请求数（{min}–{max}）。",
  "settings.maxConcurrentFiles.name": "最大并发文件数",
  "settings.maxConcurrentFiles.desc":
    "全局同时下载或上传的文件数上限（{min}–{max}）。",
  "settings.allowUpload.name": "允许上传",
  "settings.allowUpload.desc":
    "自动上传新建、移动或修改的附件。冲突不会自动覆盖；禁用后会暂停排队中的上传。",
  "settings.maxUploadSize.name": "最大上传文件大小（MiB）",
  "settings.maxUploadSize.desc":
    "单个上传文件的大小上限（{min}–{max} MiB），超出部分仅保留在本地。",
  "settings.maxNonRangeFallback.name": "非 Range 回退上限（MiB）",
  "settings.maxNonRangeFallback.desc":
    "服务器不支持 Range 请求时允许直接下载的最大文件大小（{min}–{max} MiB）。",
  "settings.failureCooldown.name": "失败重试冷却时间（秒）",
  "settings.failureCooldown.desc":
    "占位符下载失败后，下次浏览时允许重试前的最短等待时间（{min}–{max} 秒）。",
  "settings.section.diagnostics": "诊断",
  "settings.showErrorNotices.name": "显示错误提示",
  "settings.showErrorNotices.desc":
    "在下载、上传或静默刷新占位符失败时显示通知。",
  "settings.debugLogging.name": "调试日志",
  "settings.debugLogging.desc":
    "向开发者控制台输出下载、上传和远程扫描详情。",
  "settings.retryFailed.name": "重试失败的下载",
  "settings.retryFailed.desc": "清除失败冷却记录，使失败的占位符可以立即重试。",
  "settings.retryFailed.button": "清除失败冷却",
  "settings.retryFailed.clearedNotice.one": "已清除 {count} 条下载失败冷却记录。",
  "settings.retryFailed.clearedNotice.other":
    "已清除 {count} 条下载失败冷却记录。",
  "settings.retryFailed.noneNotice": "没有需要清除的下载失败记录。",

  // Rule card
  "settings.rule.defaultTitle": "规则 #{index}",
  "settings.rule.expand": "展开规则",
  "settings.rule.collapse": "收起规则",
  "settings.rule.moveUp": "上移规则",
  "settings.rule.moveDown": "下移规则",
  "settings.rule.disabledTag": "已禁用",
  "settings.rule.remove": "删除规则",
  "settings.rule.removeConfirm": "确定删除规则「{name}」吗？",
  "settings.rule.removePendingNotice.one":
    "此规则下仍有 {count} 个待上传任务。删除规则后，该任务将保持暂停或被重新分配。",
  "settings.rule.removePendingNotice.other":
    "此规则下仍有 {count} 个待上传任务。删除规则后，这些任务将保持暂停或被重新分配。",
  "settings.rule.editPendingWarning.one":
    "此规则下有 {count} 个待上传任务。修改文件夹或远程目标可能导致排队任务被阻塞或路由错误。",
  "settings.rule.editPendingWarning.other":
    "此规则下有 {count} 个待上传任务。修改文件夹或远程目标可能导致排队任务被阻塞或路由错误。",
  "settings.rule.incomplete": "规则配置不完整：请填写带 * 号的必填项。",
  "settings.rule.shadowed":
    "已被上方规则「{other}」完全覆盖：请将此规则上移以生效。",
  "settings.rule.enabled": "启用",
  "settings.rule.localFolder.name": "本地文件夹",
  "settings.rule.localFolder.desc":
    "固定目录或 ./ 子目录模式（* 仅匹配目录名）：\n_ignore/assets <-> https://example.com/assets\n./assets/media <-> https://example.com/vault\n./assets/*.folder <-> https://example.com/vault",
  "settings.rule.provider.name": "存储提供商",
  "settings.rule.customHeaders.name": "自定义请求头",
  "settings.rule.customHeaders.desc":
    "随请求发送的额外 HTTP 请求头（以明文保存在 data.json 中）。",
  "settings.rule.customHeaders.add": "添加请求头",
  "settings.rule.customHeaders.namePlaceholder": "请求头名称",
  "settings.rule.customHeaders.valuePlaceholder": "请求头值",
  "settings.rule.customHeaders.removeTooltip": "移除请求头",
  "settings.rule.testConnection": "测试连接",
  "settings.rule.testingConnection": "正在测试连接...",

  // WebDAV fields
  "settings.webdav.remoteBaseUrl.name": "远程基础 URL",
  "settings.webdav.remoteBaseUrl.desc": "映射到本地文件夹的 WebDAV 基础 URL。",
  "settings.webdav.useBasicAuth.name": "Basic 认证",
  "settings.webdav.useBasicAuth.desc":
    "发送 HTTP Basic Auth 凭据（可与自定义请求头同时使用）。",
  "settings.webdav.username.name": "用户名",
  "settings.webdav.password.name": "密码",
  "settings.webdav.password.desc":
    "保存在 Obsidian SecretStorage 中。",

  // S3 fields
  "settings.s3.endpoint.name": "Endpoint URL",
  "settings.s3.region.name": "区域（Region）",
  "settings.s3.region.desc":
    "存储服务商要求的区域（例如 us-east-1 或 auto）。",
  "settings.s3.bucket.name": "存储桶（Bucket）",
  "settings.s3.prefix.name": "前缀（可选）",
  "settings.s3.prefix.desc":
    "存储桶内的可选路径前缀（留空表示根目录）。",
  "settings.s3.accessKeyId.name": "Access Key ID",
  "settings.s3.accessKeyId.desc":
    "需要列表与读取权限；开启上传时还需写入与删除权限。",
  "settings.s3.secretAccessKey.name": "Secret Access Key",
  "settings.s3.secretAccessKey.desc":
    "保存在 Obsidian SecretStorage 中。",
  "settings.s3.sessionToken.name": "Session Token（可选）",
  "settings.s3.sessionToken.desc":
    "可选的临时 STS 令牌，保存在 Obsidian SecretStorage 中。",
  "settings.s3.pathStyle.name": "路径风格寻址（Path-style）",
  "settings.s3.pathStyle.desc":
    "使用 endpoint/bucket/key 而不是 bucket.endpoint/key。",

  // OpenList fields
  "settings.openlist.baseUrl.name": "OpenList 地址",
  "settings.openlist.baseUrl.desc":
    "OpenList 服务的基础 URL（不要包含末尾的 /d 或 /api）。",
  "settings.openlist.remotePath.name": "远程路径",
  "settings.openlist.remotePath.desc":
    "OpenList 内的挂载目录路径（例如 /assets）。",
  "settings.openlist.token.name": "API Token",
  "settings.openlist.token.desc":
    "OpenList 后台的静态 API Token（以原始 Authorization 请求头发送），保存在 Obsidian SecretStorage 中。",
  "settings.openlist.password.name": "目录密码（可选）",
  "settings.openlist.password.desc":
    "可选的 OpenList 目录访问密码，保存在 Obsidian SecretStorage 中。",

  // Command / action notices & dialogs
  "action.staleCopy.one":
    "Attachments On-Demand：已移动「{name}」。旧远程副本仍存在——点击打开 AOD Sync。",
  "action.staleCopy.other":
    "Attachments On-Demand：已移动 {count} 个文件。旧远程副本仍存在——点击打开 AOD Sync。",
  "action.placeholderRenamed.one":
    "Attachments On-Demand：已移动 0 字节占位符「{name}」。远程文件未移动——请在远程存储上重命名，或先下载后再移动。",
  "action.placeholderRenamed.other":
    "Attachments On-Demand：已移动 {count} 个 0 字节占位符。远程文件未移动——请在远程存储上重命名，或先下载后再移动。",
  "action.uploadsDisabledForDelete":
    "Attachments On-Demand：远程删除需要在设置中开启「允许上传」。",
  "action.uploadsDisabled":
    "Attachments On-Demand：上传已禁用。请先在设置中开启「允许上传」。",
  "action.uploadsDisabledWithPending.one":
    "Attachments On-Demand：上传已禁用（{count} 个待上传任务已暂停）。",
  "action.uploadsDisabledWithPending.other":
    "Attachments On-Demand：上传已禁用（{count} 个待上传任务已暂停）。",
  "action.noEnabledRules":
    "Attachments On-Demand：没有已启用的文件夹映射规则。",
  "action.collisionRenamed":
    "Attachments On-Demand：远程已存在「{oldName}」。已将本地副本重命名为「{newName}」并恢复 0 字节占位符。点击打开。",
  "action.ruleDisabled": "Attachments On-Demand（「{label}」）：规则已禁用。",
  "action.refreshingRule":
    "Attachments On-Demand：正在刷新「{label}」的占位符...",
  "action.refreshInProgress": "Attachments On-Demand：占位符刷新正在进行中。",
  "action.clickToOpenPanel": " 点击打开 AOD Sync。",
  "action.syncSummary": "Attachments On-Demand（「{label}」）：{parts}。",
  "action.syncPart.created": "新建 {count}",
  "action.syncPart.skippedExisting": "已存在 {count}",
  "action.syncPart.removed.one": "已删除 {count} 个失效占位符",
  "action.syncPart.removed.other": "已删除 {count} 个失效占位符",
  "action.syncPart.localOnly.one": "保留 {count} 个仅本地文件",
  "action.syncPart.localOnly.other": "保留 {count} 个仅本地文件",
  "action.syncPart.conflict.one": "{count} 个冲突",
  "action.syncPart.conflict.other": "{count} 个冲突",
  "action.syncPart.error.one": "{count} 个错误",
  "action.syncPart.error.other": "{count} 个错误",
  "action.outcome": "Attachments On-Demand：{parts}。",
  "action.outcome.uploaded": "已上传 {count}",
  "action.outcome.downloaded": "已下载 {count}",
  "action.outcome.failed": "失败 {count}",
  "action.dehydrate.noneUnmanaged.one":
    "Attachments On-Demand：没有可脱水的受管缓存文件（保留了 {count} 个未受管的本地文件）。",
  "action.dehydrate.noneUnmanaged.other":
    "Attachments On-Demand：没有可脱水的受管缓存文件（保留了 {count} 个未受管的本地文件）。",
  "action.dehydrate.none":
    "Attachments On-Demand：没有可脱水的已下载文件。",
  "action.dehydrate.title": "脱水 {label}",
  "action.dehydrate.titleAll": "脱水所有文件夹",
  "action.dehydrate.selectedFiles.one": "1 个已选文件",
  "action.dehydrate.selectedFiles.other": "{count} 个已选文件",
  "action.dehydrate.message.one":
    "将把 {count} 个受管缓存文件（{bytes}）截断为 0 字节占位符，之后可按需重新下载。",
  "action.dehydrate.message.other":
    "将把 {count} 个受管缓存文件（{bytes}）截断为 0 字节占位符，之后可按需重新下载。",
  "action.dehydrate.unmanagedNotice.one":
    "将保留 {count} 个未受管的本地文件（{bytes}），不做处理。",
  "action.dehydrate.unmanagedNotice.other":
    "将保留 {count} 个未受管的本地文件（{bytes}），不做处理。",
  "action.dehydrate.done.one":
    "Attachments On-Demand：已脱水 {count} 个文件，释放 {bytes}。",
  "action.dehydrate.done.other":
    "Attachments On-Demand：已脱水 {count} 个文件，释放 {bytes}。",
  "action.testConnection.moreThanOnePage": "连接成功（目录超过一页内容）。",
  "action.testConnection.ok.one": "连接成功（可见 {count} 个顶层对象）。",
  "action.testConnection.ok.other": "连接成功（可见 {count} 个顶层对象）。",
  "action.downloaded": "Attachments On-Demand：已下载「{name}」。",
  "action.downloadedFromRemote":
    "Attachments On-Demand：已下载「{name}」（来自远程）。",
  "action.downloadFailed":
    "Attachments On-Demand：下载「{name}」失败（{error}）。",
  "action.unknownError": "未知错误",
  "action.uploaded": "Attachments On-Demand：已上传「{name}」。",
  "action.uploadedToRemote":
    "Attachments On-Demand：已上传「{name}」（至远程）。",
  "action.uploadFailed": "Attachments On-Demand：上传「{name}」失败。",
  "action.noMatchingRule":
    "Attachments On-Demand：没有已启用的规则匹配此文件。",
  "action.clipboardUnavailable": "剪贴板 API 不可用",
  "action.copiedUrl": "Attachments On-Demand：已复制「{name}」的远程 URL。",
  "action.copyUrlFailed": "Attachments On-Demand：复制 URL 失败（{error}）。",
  "action.upload.skippedPending": "{count} 已排队或上传中",
  "action.upload.skippedExisting": "{count} 已同步",
  "action.upload.noNewWithSkipped":
    "Attachments On-Demand：没有新文件需要上传（{skipped}）。",
  "action.upload.noLocalFiles": "Attachments On-Demand：没有可上传的本地文件。",
  "action.upload.noLocalOnlyFiles":
    "Attachments On-Demand：没有可上传的仅本地文件。",
  "action.upload.blocked": "{count} 已阻塞",
  "action.upload.scanError.one": "{count} 个扫描错误",
  "action.upload.scanError.other": "{count} 个扫描错误",
  "action.conflicts.downloadAllTitle": "下载全部冲突文件",
  "action.conflicts.downloadAllMessage.one":
    "从远程下载并覆盖 {count} 个本地文件？这些文件中的本地改动将被替换。",
  "action.conflicts.downloadAllMessage.other":
    "从远程下载并覆盖 {count} 个本地文件？这些文件中的本地改动将被替换。",
  "action.conflicts.uploadAllTitle": "上传全部冲突文件",
  "action.conflicts.uploadAllMessage.one":
    "上传本地副本并覆盖 {count} 个远程文件？这些文件的远程版本将被替换。",
  "action.conflicts.uploadAllMessage.other":
    "上传本地副本并覆盖 {count} 个远程文件？这些文件的远程版本将被替换。",
  "action.queue.alreadyEmpty": "Attachments On-Demand：待上传队列已为空。",
  "action.queue.clearTitle": "清空待上传队列",
  "action.queue.clearMessage.one":
    "确定清空 {count} 条待上传记录吗？本地文件不会被删除。排队中的任务将从队列移除；正在进行的上传可能仍会完成。",
  "action.queue.clearMessage.other":
    "确定清空 {count} 条待上传记录吗？本地文件不会被删除。排队中的任务将从队列移除；正在进行的上传可能仍会完成。",
  "action.queue.cleared.one": "Attachments On-Demand：已清空 {count} 条待上传记录。",
  "action.queue.cleared.other":
    "Attachments On-Demand：已清空 {count} 条待上传记录。",
  "action.delete.tooMany":
    "Attachments On-Demand：一次最多只能删除 {max} 个文件（当前 {count} 个）。",
  "action.delete.permanent": "远程删除是永久操作，无法撤销。",
  "action.delete.refWarning.one.single":
    "警告：当前有 {count} 篇笔记引用了此路径。",
  "action.delete.refWarning.one.multi":
    "警告：当前有 {count} 篇笔记引用了这些路径。",
  "action.delete.refWarning.other.single":
    "警告：当前有 {count} 篇笔记引用了此路径。",
  "action.delete.refWarning.other.multi":
    "警告：当前有 {count} 篇笔记引用了这些路径。",
  "action.delete.busy.one":
    "{count} 个已选文件正在排队或传输中。请等待其完成或先清空待上传队列。",
  "action.delete.busy.other":
    "{count} 个已选文件正在排队或传输中。请等待其完成或先清空待上传队列。",
  "action.delete.folderTitle": "删除文件夹「{name}」（本地与远程）",
  "action.delete.title": "删除本地与远程",
  "action.delete.folderMessage.one":
    "从远程存储和本地库中删除「{name}」内的 {count} 个附件文件吗？非空本地文件将按你的 Obsidian 删除设置处理（非附件文件不会被修改）。",
  "action.delete.folderMessage.other":
    "从远程存储和本地库中删除「{name}」内的 {count} 个附件文件吗？非空本地文件将按你的 Obsidian 删除设置处理（非附件文件不会被修改）。",
  "action.delete.singleLocalMessage":
    "从远程存储删除「{name}」，并按你的 Obsidian 删除设置移除本地副本吗？",
  "action.delete.singlePlaceholderMessage":
    "从远程存储删除「{name}」，并移除其本地 0 字节占位符吗？",
  "action.delete.multiMessage":
    "从远程存储和本地库中删除 {count} 个已选附件文件吗？非空本地文件将按你的 Obsidian 删除设置处理。",
  "action.delete.progress":
    "Attachments On-Demand：正在从远程和本地删除 {count} 个文件...",
  "action.delete.remoteFailure.one": "{count} 个远程删除失败（已保留本地）",
  "action.delete.remoteFailure.other": "{count} 个远程删除失败（已保留本地）",
  "action.delete.localFailure.one": "{count} 个本地删除失败",
  "action.delete.localFailure.other": "{count} 个本地删除失败",
  "action.delete.done.one":
    "Attachments On-Demand：已从本地和远程删除 {count} 个文件。",
  "action.delete.done.other":
    "Attachments On-Demand：已从本地和远程删除 {count} 个文件。",
  "action.delete.doneWithErrors.one":
    "Attachments On-Demand：已删除 {count} 个文件，{details}。",
  "action.delete.doneWithErrors.other":
    "Attachments On-Demand：已删除 {count} 个文件，{details}。",
  "action.staleDelete.busy.one":
    "{count} 个已移动文件仍在新路径排队或上传中。请等待上传完成后再删除旧远程副本。",
  "action.staleDelete.busy.other":
    "{count} 个已移动文件仍在新路径排队或上传中。请等待上传完成后再删除旧远程副本。",
  "action.staleDelete.outside.one":
    "{count} 个已移动文件不在已启用的规则文件夹内（将不会保留远程备份）。",
  "action.staleDelete.outside.other":
    "{count} 个已移动文件不在已启用的规则文件夹内（将不会保留远程备份）。",
  "action.staleDelete.titleSingle": "删除旧远程副本",
  "action.staleDelete.titleMulti": "删除 {count} 个旧远程副本",
  "action.staleDelete.messageSingle":
    "确定删除位于「{oldPath}」的旧远程副本吗？你已移动到「{newPath}」的文件不会被修改。",
  "action.staleDelete.messageMulti":
    "确定删除移动文件后遗留的 {count} 个旧远程副本吗？新位置的文件不会被修改。",
  "action.staleDelete.done.one":
    "Attachments On-Demand：已删除 {count} 个旧远程副本{suffix}。",
  "action.staleDelete.done.other":
    "Attachments On-Demand：已删除 {count} 个旧远程副本{suffix}。",
  "action.staleDelete.failedSuffix": "，{count} 个失败",
};
