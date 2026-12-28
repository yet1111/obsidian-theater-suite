package com.ye.zhijiantheater.ui.screens.sheets

import com.ye.zhijiantheater.data.backup.BackupKdfProfile

internal enum class BackupOperation(val progress: String, val failureEvent: String) {
    EXPORT("正在加密并写入…", "export_failed"),
    INSPECT("正在校验…", "inspect_failed"),
    RESTORE("正在恢复…", "restore_failed"),
}

private val safeNotices = setOf(
    "书架已离开或正在生成，请重新确认恢复",
    "分舱存档修订校验失败，请先同步完整存档",
    "当前版本不支持活体记忆备份",
    "所选备份已变化，请重新校验",
    "备份源文件已变化",
    "作品逻辑 ID 冲突",
    "剧情文件含运行态字段",
    "剧情文件含远端地址",
    "请等待当前生成结束",
    "当前已有维护任务进行中",
)

private fun Throwable.isOutOfSpace(): Boolean {
    val causes = generateSequence(this) { it.cause }.take(6)
    return causes.mapNotNull { it.message }.any {
        "空间不足" in it || "ENOSPC" in it || it.contains("No space left on device", ignoreCase = true)
    }
}

internal fun BackupOperation.failureMessage(error: Exception, profile: BackupKdfProfile = BackupKdfProfile.STANDARD): String {
    val detail = error.message
    safeNotices.firstOrNull { it == detail }?.let { return it }
    when (detail) {
        "分舱存档修订校验失败" -> return "分舱存档修订校验失败，请先同步完整存档"
        "所选备份已变化" -> return "所选备份已变化，请重新校验"
        "可用堆内存不足", "可用堆内存不足，请改用兼容档位重试" -> {
            return if (this == BackupOperation.EXPORT && profile == BackupKdfProfile.STANDARD) {
                "可用堆内存不足，请释放内存或改用轻量兼容档位重试"
            } else "可用堆内存不足，请释放内存后重试"
        }
    }
    if (error.isOutOfSpace()) return "可用空间不足，请腾出空间后重试"
    return if (this == BackupOperation.EXPORT) "导出失败，请检查可用空间和文件写入权限"
    else "校验或恢复失败，请检查口令、文件完整性和可用空间"
}
