package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.network.ChatStreamEvent

internal val ChatStreamEvent.Done.hasPendingArchive: Boolean
    get() = archivePartialBatch || archiveRemainingTurns != 0

/** 未写入时网关也可能报告剩余轮次，不能据此把失败说成本批成功。 */
internal fun ChatStreamEvent.Done.pendingArchiveNotice(): String? {
    if (!hasPendingArchive) return null
    val result = if (archiveUpdated == true) "本批已存档" else "本次存档未确认"
    val remaining = if (archiveRemainingTurns > 0) "仍有 $archiveRemainingTurns 条待续存" else "仍有剧情待续存"
    return "$result，$remaining，请留在原章节继续发送 ((存档))"
}
