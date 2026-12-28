package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.util.TheaterLog
import com.ye.zhijiantheater.data.TheaterRepository
import com.ye.zhijiantheater.data.model.ActiveStreamCursor
import com.ye.zhijiantheater.data.model.SessionSource
import com.ye.zhijiantheater.data.model.StreamTransport
import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.data.model.TurnMode
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.network.GatewayAuthException
import com.ye.zhijiantheater.data.network.StreamJobNotFoundException
import com.ye.zhijiantheater.data.network.SseFrameLimitException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.withContext
import java.io.IOException

/** Resolve the final editable story turn from the current session. */
object TurnEditEligibility {
    private fun writable(theater: TheaterResponse): Boolean =
        SessionSource.fromWire(theater.activeSource).isWritableDeviceSource && theater.activeSessionId.isNotBlank()

    fun lastAssistant(theater: TheaterResponse?): TheaterMessage? {
        if (theater == null || !writable(theater)) return null
        // 单机的变体树只能从链尾分叉，回执之后不可回退到旧节点。
        val messages = theater.messages
        val candidate = if (SessionSource.fromWire(theater.activeSource) == SessionSource.LOCAL) messages.lastOrNull() else {
            messages.lastOrNull { it.role == "assistant" && TurnMessageKindLogic.isStory(it) }
        }
        return candidate?.takeIf { it.id.isNotBlank() && it.role == "assistant" && TurnMessageKindLogic.isStory(it) }
    }

    fun canRegenerate(theater: TheaterResponse?, message: TheaterMessage): Boolean =
        theater?.canSend == true && message.role == "assistant" && TurnMessageKindLogic.isStory(message) &&
            lastAssistant(theater)?.id == message.id

    fun lastStoryUser(theater: TheaterResponse): TheaterMessage? =
        theater.messages.lastOrNull { it.role == "user" && TurnMessageKindLogic.isStory(it) }

    fun canEditLastUser(theater: TheaterResponse?, message: TheaterMessage): Boolean {
        if (theater == null || !writable(theater) || message.role != "user" || message.id.isBlank()) return false
        if (!TurnMessageKindLogic.isStory(message) || lastStoryUser(theater)?.id != message.id) return false
        if (SessionSource.fromWire(theater.activeSource) != SessionSource.LOCAL) return true
        val messages = theater.messages
        val head = messages.lastOrNull() ?: return false
        return head.id == message.id || (head.role == "assistant" && TurnMessageKindLogic.isStory(head) &&
            messages.getOrNull(messages.lastIndex - 1)?.id == message.id)
    }

    fun pairedAssistantAfter(theater: TheaterResponse?, userMsgId: String?): TheaterMessage? {
        if (theater == null || userMsgId.isNullOrBlank()) return null
        val msgs = theater.messages
        val uIdx = msgs.indexOfFirst { it.id == userMsgId && it.role == "user" }
        if (uIdx < 0 || !TurnMessageKindLogic.isStory(msgs[uIdx])) return null
        for (i in uIdx + 1 until msgs.size) {
            val m = msgs[i]
            if (!TurnMessageKindLogic.isStory(m)) continue
            if (m.role == "user") break
            if (m.role == "assistant") return m
        }
        return null
    }
}

/** Apply terminal text atomically, replacing the original turn for swipe/edit instead of appending it. */
object StreamMessageReducer {
    fun apply(
        theater: TheaterResponse,
        event: ChatStreamEvent,
        answer: String,
        fallbackModel: String,
        mode: String,
        targetMsgId: String,
        requestId: String,
        now: Long = System.currentTimeMillis(),
    ): TheaterResponse {
        val done = event as? ChatStreamEvent.Done
        val resolvedMode = TurnMode.fromWire(done?.mode?.takeUnless { it == TurnMode.NORMAL.wire } ?: mode)
        val replacing = resolvedMode.isReplacing
        val completed = theater.copy(isGenerating = false, activeTaskId = "")
        val serverId = done?.msgId.orEmpty()
        val serverRow = if (serverId.isBlank()) null else theater.messages.firstOrNull { it.id == serverId }
        if (replacing) {
            if (serverRow != null && !TurnMessageKindLogic.isStory(serverRow)) return completed
            if (targetMsgId.isNotBlank() && theater.messages.any { it.id == targetMsgId && !TurnMessageKindLogic.isStory(it) }) {
                return completed
            }
        }
        val existing = when (resolvedMode) {
            TurnMode.SWIPE -> {
                val target = targetMsgId.ifBlank { TurnEditEligibility.lastAssistant(theater)?.id.orEmpty() }
                if (target.isBlank()) return completed
                theater.messages.firstOrNull { it.id == target } ?: return completed
            }
            TurnMode.EDIT_LAST -> {
                val user = TurnEditEligibility.lastStoryUser(theater)
                val paired = TurnEditEligibility.pairedAssistantAfter(theater, user?.id)
                // 回放时明确指向另一轮的结果不能覆盖当前配对。无配对且产生新 ID 时追加回复。
                if (serverRow != null && serverRow.id != paired?.id) return completed
                paired
            }
            TurnMode.NORMAL -> serverRow
        }
        if (replacing && existing != null && existing.role != "assistant") return completed
        val clearExistingReceipt = existing != null
        val base = existing ?: TheaterMessage(
            id = done?.msgId?.ifBlank { "cancel_$requestId" } ?: "cancel_$requestId",
            time = java.text.SimpleDateFormat("HH:mm", java.util.Locale.getDefault()).format(java.util.Date(now)),
            tsMs = now,
            requestId = requestId,
        )
        val message = base.copy(
            text = answer,
            isOoc = base.isOoc || done?.hasPendingArchive == true,
            model = done?.model?.ifBlank { fallbackModel } ?: fallbackModel,
            usage = done?.usage,
            activeVariantId = done?.activeVariantId.orEmpty(),
            variants = done?.variants.orEmpty(),
            mountReceipt = if (clearExistingReceipt) null else base.mountReceipt,
            mountReceiptBoundMsgId = if (clearExistingReceipt) null else base.mountReceiptBoundMsgId,
        )
        var messages = if (existing != null) theater.messages.map { if (it.id == existing.id) message else it }
            else theater.messages + message
        val activeVariant = done?.variants?.firstOrNull { it.id == done.activeVariantId }
        if (resolvedMode == TurnMode.EDIT_LAST && activeVariant != null && activeVariant.userText.isNotBlank()) {
            val assistantIndex = messages.indexOfFirst { it.id == message.id }
            val userIndex = (assistantIndex - 1 downTo 0).firstOrNull {
                messages[it].role == "user" && TurnMessageKindLogic.isStory(messages[it])
            }
            if (userIndex != null) messages = messages.mapIndexed { index, msg ->
                if (index == userIndex) msg.copy(text = activeVariant.userText) else msg
            }
        }
        return completed.copy(messages = messages)
    }
}

class StreamingCoordinator internal constructor(
    private val saveCursor: suspend (ActiveStreamCursor) -> Unit,
    private val clearSavedCursor: suspend (String) -> Unit,
    private val readCursor: suspend (String) -> ActiveStreamCursor?,
    private val resumeStream: (String, String, String, Int) -> Flow<ChatStreamEvent>,
    private val resolveConnection: suspend () -> Unit,
    private val onActivityChanged: (ActiveStreamMeta) -> Unit = {},
) {
    constructor(repo: TheaterRepository, onActivityChanged: (ActiveStreamMeta) -> Unit = {}) : this(
        saveCursor = { repo.saveActiveStreamCursor(it) },
        clearSavedCursor = { repo.clearActiveStreamCursor(it) },
        readCursor = { repo.getActiveStreamCursor(it) },
        resumeStream = { task, session, request, seq -> repo.resumeStream(task, session, request, seq) },
        resolveConnection = { repo.gateway.resolveConnection(repo.lastMdnsUrl) },
        onActivityChanged = onActivityChanged,
    )

    private companion object {
        const val MAX_TOTAL_RETRIES = 8
        val RESUME_BACKOFF_MS = longArrayOf(600L, 1500L, 3000L, 6000L, 10000L)
    }

    private val _liveState = MutableStateFlow(StreamingLiveState())
    val liveState: StateFlow<StreamingLiveState> = _liveState.asStateFlow()
    private var collecting = false
    private var requestId = ""
    private var lastPersistedNs = 0L

    private var lastActivity = ActiveStreamMeta()

    private fun publishLive(next: StreamingLiveState) {
        _liveState.value = next
        val meta = ActiveStreamMeta(next.active, next.projectId, next.sessionId)
        if (meta != lastActivity) {
            lastActivity = meta
            onActivityChanged(meta)
        }
    }

    private fun StreamingLiveState.matchesTask(projectId: String, sessionId: String, taskId: String): Boolean =
        taskId.isNotBlank() && this.taskId == taskId && this.projectId == projectId && this.sessionId == sessionId

    fun reserve(projectId: String = "", sessionId: String = "", preserveBuffer: Boolean = false, taskId: String = "") {
        beginStream(projectId, sessionId, "", taskId, preserveBuffer)
    }

    fun prepare(
        projectId: String, sessionId: String, status: String = "", taskId: String = "", preserveBuffer: Boolean = false,
        transport: StreamTransport = StreamTransport.GATEWAY,
    ) {
        beginStream(projectId, sessionId, status, taskId, preserveBuffer, transport)
    }

    private fun beginStream(
        projectId: String, sessionId: String, status: String, taskId: String, preserveBuffer: Boolean,
        transport: StreamTransport = StreamTransport.GATEWAY,
    ) {
        val cur = _liveState.value
        val now = System.currentTimeMillis()
        val next = if (preserveBuffer && cur.matchesTask(projectId, sessionId, taskId)) {
            cur.copy(
                active = true, isResuming = true, reconnectAttempt = 0,
                status = if (cur.reconnectAttempt > 0) status else cur.status.ifBlank { status },
                lastPulseAtMs = now, serverElapsedMs = cur.serverElapsedAt(now),
            )
        } else {
            StreamingLiveState(active = true, projectId = projectId, sessionId = sessionId, status = status,
                startedAtMs = now, lastPulseAtMs = now, transport = transport)
        }
        publishLive(next)
    }

    fun deactivatePreservingBuffer() {
        val cur = _liveState.value
        if (cur.taskId.isBlank()) reset() else publishLive(cur.copy(active = false, isResuming = false))
    }

    suspend fun clearSettledCursorIfMatches(sessionId: String, requestId: String) {
        if (sessionId.isBlank() || requestId.isBlank()) return
        val saved = try {
            readCursor(sessionId)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("StreamingCoordinator", "settled_cursor_read_failed", err)
            null
        }
        if (saved?.requestId == requestId) {
            try {
                clearSavedCursor(sessionId)
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                TheaterLog.w("StreamingCoordinator", "settled_cursor_clear_failed", err)
                // Best-effort cleanup of settled cursor.
            }
        }
        val cur = _liveState.value
        if (!collecting && !cur.active && this.requestId == requestId && cur.sessionId == sessionId) {
            reset()
        }
    }

    fun updateSessionId(sessionId: String) {
        publishLive(_liveState.value.copy(sessionId = sessionId))
    }

    fun updateStatus(status: String) {
        publishLive(_liveState.value.copy(status = status))
    }

    fun reset() {
        publishLive(StreamingLiveState())
    }

    private suspend fun persist() {
        val state = _liveState.value
        if (state.taskId.isBlank() || state.sessionId.isBlank()) return
        try {
            saveCursor(ActiveStreamCursor(state.projectId, state.sessionId, state.taskId,
                requestId, state.lastSeq, state.mode, state.targetMsgId, System.currentTimeMillis()))
            lastPersistedNs = System.nanoTime()
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("StreamingCoordinator", "cursor_save_failed", err)
            // Disk failure must never abort a live generation.
        }
    }

    private suspend fun clearCursor() {
        try {
            clearSavedCursor(_liveState.value.sessionId)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("StreamingCoordinator", "cursor_clear_failed", err)
            // The next theater refresh can reconcile an old cursor.
        }
    }

    suspend fun collect(
        projectId: String,
        sessionId: String,
        requestId: String,
        source: Flow<ChatStreamEvent>,
        mode: String = TurnMode.NORMAL.wire,
        targetMsgId: String = "",
        taskId: String = "",
        afterSeq: Int = 0,
        initialStatus: String = "",
        keepActiveOnComplete: Boolean = false,
        transport: StreamTransport = StreamTransport.GATEWAY,
        onEvent: suspend (ChatStreamEvent) -> Unit,
    ) {
        check(!collecting) { "A stream is already attached" }
        collecting = true
        this.requestId = requestId
        val previous = _liveState.value
        val retainBuffer = previous.matchesTask(projectId, sessionId, taskId)
        val now = System.currentTimeMillis()
        val base = if (retainBuffer) previous else StreamingLiveState(startedAtMs = now)
        val initial = base.copy(
            active = true,
            projectId = projectId,
            sessionId = sessionId,
            taskId = taskId,
            transport = transport,
            lastSeq = if (retainBuffer) afterSeq else 0,
            mode = mode,
            targetMsgId = targetMsgId,
            reconnectAttempt = 0,
            lastPulseAtMs = now,
            serverElapsedMs = base.serverElapsedAt(now),
            status = if (retainBuffer && previous.reconnectAttempt == 0) previous.status else initialStatus,
            isResuming = taskId.isNotBlank(),
        )
        publishLive(initial)
        var consecutiveRetries = 0
        var recovering = taskId.isNotBlank()
        var terminal = false
        var completedWithDone = false
        var completedNormally = false
        try {
            // Retrying this wrapper switches to GET resume. The original POST is never replayed.
            flow {
                if (recovering) {
                    val live = _liveState.value
                    TheaterLog.i("Streaming", "resume_stream", mapOf("requestId" to this@StreamingCoordinator.requestId))
                    emitAll(resumeStream(live.taskId, live.sessionId, this@StreamingCoordinator.requestId, live.lastSeq))
                } else emitAll(source)
                if (!terminal) throw IOException("流式连接提前结束")
            }.retryWhen { cause, totalRetries ->
                val retry = !terminal && totalRetries < MAX_TOTAL_RETRIES && cause is IOException && cause !is GatewayAuthException &&
                    cause !is StreamJobNotFoundException && cause !is SseFrameLimitException &&
                    _liveState.value.taskId.isNotBlank() && consecutiveRetries < RESUME_BACKOFF_MS.size
                if (retry) {
                    val waitMs = RESUME_BACKOFF_MS[consecutiveRetries++]
                    TheaterLog.w("Streaming", "retry_backoff", cause, mapOf("retry" to totalRetries + 1, "delayMs" to waitMs))
                    recovering = true
                    publishLive(_liveState.value.copy(
                        isResuming = true,
                        reconnectAttempt = consecutiveRetries,
                        maxReconnectAttempts = RESUME_BACKOFF_MS.size,
                        status = "连接中断 · 正在重连 ($consecutiveRetries/${RESUME_BACKOFF_MS.size})…",
                    ))
                    delay(waitMs)
                    try {
                        resolveConnection()
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: IOException) {
                        // Resume may still reach the current origin.
                    }
                }
                retry
            }.catch { cause ->
                // Only upstream close errors are harmless after an accepted terminal frame.
                if (!terminal || cause !is IOException) throw cause
            }.collect { event ->
                if (terminal || !StreamCursorReducer.accepts(_liveState.value, event)) return@collect
                consecutiveRetries = 0
                val reduced = StreamCursorReducer.reduce(_liveState.value, event)
                publishLive(if (keepActiveOnComplete && event is ChatStreamEvent.Done)
                    reduced.copy(active = true) else reduced)
                if (event is ChatStreamEvent.Session && event.requestId.isNotBlank()) this.requestId = event.requestId
                if (event is ChatStreamEvent.Snapshot && event.requestId.isNotBlank()) this.requestId = event.requestId
                terminal = event is ChatStreamEvent.Done || event is ChatStreamEvent.Cancelled || event is ChatStreamEvent.Error
                if (terminal) {
                    completedWithDone = event is ChatStreamEvent.Done
                    val status = when (event) {
                        is ChatStreamEvent.Done -> "done"
                        is ChatStreamEvent.Cancelled -> "cancelled"
                        is ChatStreamEvent.Error -> "error"
                        else -> "other"
                    }
                    TheaterLog.i("Streaming", "stream_terminal", mapOf("requestId" to this.requestId, "status" to status))
                    clearCursor()
                } else if (event !is ChatStreamEvent.Ping &&
                    (event is ChatStreamEvent.Session || System.nanoTime() - lastPersistedNs >= 400_000_000L)
                ) {
                    persist()
                }
                onEvent(event)
            }
            if (!terminal) throw IOException("流式连接提前结束")
            completedNormally = keepActiveOnComplete && completedWithDone
        } catch (ce: CancellationException) {
            throw ce
        } catch (missing: StreamJobNotFoundException) {
            terminal = true
            clearCursor()
            throw missing
        } finally {
            try {
                withContext(NonCancellable) { if (!terminal) persist() }
            } finally {
                publishLive(_liveState.value.copy(active = completedNormally, isResuming = false))
                collecting = false
            }
        }
    }

    /** Returns false when another collector already owns the task. Replays from zero after process death
     * because a persisted sequence without its text buffer cannot reconstruct missed deltas. */
    suspend fun resumeTaskIfNeeded(
        projectId: String, sessionId: String, taskId: String = "", afterSeq: Int = 0, requestId: String = "",
        onEvent: suspend (ChatStreamEvent) -> Unit,
    ): Boolean {
        if (collecting || sessionId.isBlank()) return false
        val saved = readCursor(sessionId)?.takeIf {
            it.matchesResumeTarget(projectId, taskId) &&
                (requestId.isBlank() || it.requestId.isBlank() || it.requestId == requestId)
        }
        if (collecting) return false
        val task = taskId.ifBlank { saved?.taskId.orEmpty() }
        val request = requestId.ifBlank { saved?.requestId.orEmpty() }
        if (task.isBlank() && request.isBlank()) return false
        val sameTask = saved?.taskId == task
        val live = _liveState.value
        val liveSameTask = live.matchesTask(projectId, sessionId, task)
        collect(
            projectId, sessionId, request,
            source = if (task.isBlank()) resumeStream("", sessionId, request, 0) else emptyFlow(),
            taskId = task,
            afterSeq = if (liveSameTask) maxOf(afterSeq, live.lastSeq) else 0,
            mode = if (liveSameTask) live.mode else if (sameTask) saved?.mode ?: TurnMode.NORMAL.wire else TurnMode.NORMAL.wire,
            targetMsgId = if (liveSameTask) live.targetMsgId else if (sameTask) saved?.targetMsgId.orEmpty() else "",
            initialStatus = _liveState.value.status,
            onEvent = onEvent,
        )
        return true
    }
}
