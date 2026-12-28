package com.ye.zhijiantheater.ui.screens.reader

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.ui.components.ReaderChromeTouchSize
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

enum class FollowMode { Attached, Detached }

internal data class PrependAnchor(val originalFirstId: String, val visibleId: String, val offset: Int)
internal data class ReaderPosition(val index: Int, val offset: Int)
internal data class PrependResult(val pending: PrependAnchor?, val position: ReaderPosition? = null)

/** 仅用于角落浮钮的定位。底槽测量、列表 padding 和渐隐均不读取浮钮几何。 */
internal data class ReaderJumpDock(val navBottomClearance: Dp) {
    val touchHeight = ReaderChromeTouchSize
    val gap = 8.dp
    val endPadding = 12.dp
    val bottomPadding = navBottomClearance + gap
}

/** 离开底部时截取本回合正文，状态心跳和未开始吐字的流不触发提示。 */
internal class ReaderStreamArrival(
    private val projectId: String,
    private val sessionId: String,
    atDetach: StreamingLiveState,
) {
    private fun isHere(live: StreamingLiveState) =
        live.active && live.projectId == projectId && live.sessionId == sessionId

    private val baseline = atDetach.takeIf(::isHere)

    fun hasNewContent(live: StreamingLiveState): Boolean {
        if (!isHere(live) || live.text.isBlank()) return false
        return baseline == null || live.taskId != baseline.taskId || live.text != baseline.text
    }
}

internal object ReaderScrollLogic {
    val initialMode = FollowMode.Attached

    fun onGesture(mode: FollowMode, availableY: Float): FollowMode =
        if (availableY > 0.5f) FollowMode.Detached else mode

    fun afterPosition(atBottom: Boolean): FollowMode = if (atBottom) FollowMode.Attached else FollowMode.Detached

    fun jumpDock(availableHeight: Dp, navBottomClearance: Dp = 0.dp): ReaderJumpDock? {
        val dock = ReaderJumpDock(navBottomClearance)
        return dock.takeIf { availableHeight >= it.bottomPadding + it.touchHeight + 96.dp }
    }

    // 面板切换状态早于底槽收起动画结束。立即撤去浮钮，仅在底槽实际高度稳定后恢复。
    @OptIn(FlowPreview::class)
    fun settledJumpDocks(placements: Flow<ReaderJumpDock?>): Flow<ReaderJumpDock?> =
        placements.distinctUntilChanged().debounce { if (it == null) 0L else 64L }

    fun allowBottomButton(mode: ReaderBottomMode, showActionDock: Boolean, imeVisible: Boolean = false): Boolean =
        !imeVisible && !showActionDock && mode != ReaderBottomMode.SETTINGS

    fun shouldShowScrollBottomButton(
        canScrollForward: Boolean,
        distanceFromBottomPx: Int,
        idleThresholdPx: Int,
        streamingDetached: Boolean,
        streamingThresholdPx: Int,
    ): Boolean {
        val threshold = if (streamingDetached) streamingThresholdPx else idleThresholdPx
        return canScrollForward && distanceFromBottomPx >= threshold
    }

    fun viewportShrinkDelta(
        previousHeight: Int,
        currentHeight: Int,
        overlayOpen: Boolean,
        dragging: Boolean,
        followMode: FollowMode,
        composingOrIme: Boolean,
    ): Float {
        if (overlayOpen || dragging || previousHeight <= 0 || currentHeight !in 1 until previousHeight) return 0f
        return if (followMode == FollowMode.Attached || composingOrIme) {
            (previousHeight - currentHeight).toFloat()
        } else 0f
    }

    suspend fun completeJump(index: Int, busy: () -> Boolean, nextFrame: suspend () -> Unit,
        position: suspend (Int) -> Boolean): Boolean {
        if (busy()) return false
        if (index < 0 || position(index)) return true
        if (busy()) return false
        nextFrame()
        return !busy() && position(index)
    }

    fun restorePosition(timelineItems: List<TimelineItem>, messageId: String?, offset: Int): ReaderPosition {
        val id = messageId?.takeIf(String::isNotBlank)?.let(::messageKey)
        val index = timelineItems.indexOfFirst { it.key == id }
        return if (index >= 0) ReaderPosition(index, offset.coerceAtLeast(0)) else ReaderPosition(timelineItems.lastIndex, 0)
    }

    fun prepend(anchor: PrependAnchor?, timelineItems: List<TimelineItem>, loading: Boolean): PrependResult {
        if (anchor == null || loading) return PrependResult(anchor)
        val firstId = timelineItems.firstMessageId()
        val position = if (firstId != null && firstId != anchor.originalFirstId) {
            restorePosition(timelineItems, anchor.visibleId, anchor.offset)
        } else null
        return PrependResult(pending = null, position = position)
    }
}

// Compose can cancel just this child when a drag takes over. Parent cancellation still propagates.
internal suspend fun interruptibleScroll(scroll: suspend () -> Unit): Boolean = coroutineScope {
    val child = launch(start = CoroutineStart.UNDISPATCHED) { scroll() }
    child.join()
    !child.isCancelled
}
