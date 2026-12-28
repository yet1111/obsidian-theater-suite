package com.ye.zhijiantheater.ui.screens.reader

import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.ui.TheaterUiState
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull

internal interface ReaderRewriteUndoPort {
    val state: StateFlow<TheaterUiState>
    val streamingLiveState: StateFlow<StreamingLiveState>
    fun activeStreamRequestId(): String?
    fun cancelStreaming()
    fun selectMessageVariant(msg: TheaterMessage, variantId: String)
    fun showToast(msg: String)
}

internal suspend fun restoreReaderRewrite(port: ReaderRewriteUndoPort, bookId: String, sessionId: String, undo: RewriteUndoSnapshot) {
    fun replacedDuringRefresh(): Boolean {
        val active = port.activeStreamRequestId() ?: return false
        return undo.requestId.isNotBlank() && active != undo.requestId
    }

    var superseded = false
    val settled = withTimeoutOrNull(10_000L) {
        val ok = ReaderRewriteLogic.awaitSettlement(
            port.streamingLiveState, bookId, sessionId, undo, port::activeStreamRequestId, port::cancelStreaming,
        )
        if (!ok) {
            superseded = true
            return@withTimeoutOrNull null
        }
        port.state.first { state ->
            val theater = state.session.theater
            replacedDuringRefresh() || theater?.project?.id != bookId || theater.activeSessionId != sessionId ||
                (!state.session.isStreaming && !state.session.isCancelling && !theater.isGenerating && state.session.swipeBusyMsgId == null)
        }
    }
    if (superseded || replacedDuringRefresh()) return
    // A disconnected task can retain an inactive cursor. Inspect its last settled chapter on timeout.
    val session = (settled ?: port.state.value).session
    val theater = session.theater ?: return
    if (theater.project.id != bookId || theater.activeSessionId != sessionId) return
    if (session.isStreaming || session.isCancelling || theater.isGenerating || session.swipeBusyMsgId != null) {
        port.showToast("重写尚未停止，请稍后在版本栏选择原段")
        return
    }
    val msg = theater.messages.firstOrNull { it.id == undo.msgId }
    val previous = msg?.let { ReaderRewriteLogic.previousVariant(it, undo) }
    when {
        msg != null && previous != null && previous != msg.activeVariantId -> port.selectMessageVariant(msg, previous)
        msg?.text == undo.previousText -> port.showToast(if (msg.variants.size < 2) "原段已保留，暂无其他变体" else "已保留原段")
        else -> port.showToast("没有可切回的旧变体，无法恢复原段")
    }
}
