package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.model.ActiveStreamCursor
import com.ye.zhijiantheater.data.model.StreamStage
import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.data.network.ChatStreamEvent

/** A request-only cursor can start recovery, but cannot identify a known task. */
internal fun ActiveStreamCursor.matchesResumeTarget(projectId: String, taskId: String): Boolean =
    this.projectId == projectId && (taskId.isBlank() || this.taskId == taskId)

/** Pure reducer: every delta is published immediately. Animation belongs to the bubble. */
object StreamCursorReducer {
    fun sequence(event: ChatStreamEvent): Int = when (event) {
        is ChatStreamEvent.Ping -> 0
        is ChatStreamEvent.Session -> event.seq
        is ChatStreamEvent.Status -> event.seq
        is ChatStreamEvent.Delta -> event.seq
        is ChatStreamEvent.Snapshot -> event.seq
        is ChatStreamEvent.Done -> event.seq
        is ChatStreamEvent.Cancelled -> event.seq
        is ChatStreamEvent.Error -> event.seq
    }

    fun accepts(state: StreamingLiveState, event: ChatStreamEvent): Boolean {
        val taskId = when (event) {
            is ChatStreamEvent.Ping -> event.taskId
            is ChatStreamEvent.Session -> event.taskId
            is ChatStreamEvent.Snapshot -> event.taskId
            else -> ""
        }
        if (state.taskId.isNotBlank() && taskId.isNotBlank() && state.taskId != taskId) return false
        return if (event is ChatStreamEvent.Snapshot) event.seq >= state.lastSeq
        else sequence(event) <= 0 || sequence(event) > state.lastSeq
    }

    @JvmOverloads
    fun reduce(
        state: StreamingLiveState,
        event: ChatStreamEvent,
        nowMs: Long = System.currentTimeMillis(),
    ): StreamingLiveState {
        if (!accepts(state, event)) return state
        val terminal = event is ChatStreamEvent.Done || event is ChatStreamEvent.Cancelled || event is ChatStreamEvent.Error
        val next = state.copy(
            lastSeq = if (event is ChatStreamEvent.Ping) state.lastSeq else maxOf(state.lastSeq, sequence(event)),
            isResuming = false,
            reconnectAttempt = 0,
            status = if (state.reconnectAttempt > 0) "" else state.status,
            startedAtMs = if (terminal || state.startedAtMs > 0L) state.startedAtMs else nowMs,
            lastPulseAtMs = if (terminal) state.lastPulseAtMs else nowMs,
            serverElapsedMs = when {
                event is ChatStreamEvent.Ping -> maxOf(state.serverElapsedMs, event.elapsedMs)
                // A numbered frame also moves lastPulseAtMs. Carry the clock forward to its new anchor.
                terminal -> state.serverElapsedMs
                else -> state.serverElapsedAt(nowMs)
            },
        )
        return when (event) {
            is ChatStreamEvent.Session -> next.copy(
                active = true,
                sessionId = event.sessionId.ifBlank { state.sessionId },
                taskId = event.taskId.ifBlank { state.taskId },
                mode = event.mode.ifBlank { state.mode.ifBlank { "normal" } },
                targetMsgId = event.targetMsgId.ifBlank { state.targetMsgId },
            )
            is ChatStreamEvent.Snapshot -> next.copy(
                replaceVersion = state.replaceVersion + 1,
                active = true,
                taskId = event.taskId.ifBlank { state.taskId },
                sessionId = event.sessionId.ifBlank { state.sessionId },
                text = event.text.replace("\r", ""),
                status = event.statusLabel,
                stage = if (event.text.isNotEmpty()) StreamStage.WRITING else state.stage,
                mode = event.mode.ifBlank { state.mode.ifBlank { "normal" } },
            )
            is ChatStreamEvent.Delta -> next.copy(
                stage = StreamStage.WRITING, text = state.text + event.text.replace("\r", ""), status = "",
            )
            is ChatStreamEvent.Status -> next.copy(
                stage = StreamStage.fromWire(event.stage) ?: state.stage,
                status = event.label,
                hotPool = event.hotPool ?: state.hotPool,
            )
            is ChatStreamEvent.Ping -> {
                val stage = StreamStage.fromWire(event.stage) ?: state.stage
                next.copy(
                    stage = if (state.text.isNotEmpty() && state.stage == StreamStage.WRITING && stage == StreamStage.THINKING) {
                        StreamStage.WRITING
                    } else stage,
                    status = if (state.text.isEmpty() && event.label.isNotBlank()) event.label else next.status,
                    hotPool = event.hotPool,
                )
            }
            is ChatStreamEvent.Done -> next.copy(
                active = false,
                text = event.text.replace("\r", "").ifBlank { state.text },
                status = "",
            )
            is ChatStreamEvent.Cancelled -> next.copy(
                active = false,
                text = event.partialText.replace("\r", "").ifBlank { state.text },
                status = "",
            )
            is ChatStreamEvent.Error -> next.copy(active = false, status = event.message)
        }
    }
}

internal fun StreamingLiveState.serverElapsedAt(nowMs: Long): Long =
    if (serverElapsedMs > 0L && lastPulseAtMs > 0L) serverElapsedMs + (nowMs - lastPulseAtMs).coerceAtLeast(0L)
    else serverElapsedMs
