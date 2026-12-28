package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.util.TheaterLog
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.*
import kotlinx.coroutines.*
import java.io.IOException

internal class ReceiptSyncCoordinator(
    private val host: TheaterCoordinatorHost,
    private val repo: SendGatewayPort,
    private val streamingCoordinator: StreamingCoordinator,
    private val readCursor: suspend (String) -> ActiveStreamCursor? = { null },
) {
    private val sessionWriter = host.sessionWriter
    private val state = sessionWriter.state

    private companion object {
        const val AUTO_VERIFY_MAX_POLLS = 36
        const val NOT_FOUND_DEGRADE_THRESHOLD = 12
    }

    val control: StreamTurnControl = DefaultStreamTurnControl(host, streamingCoordinator)
    private val verifying = mutableSetOf<String>()
    private val autoVerifyJobs = mutableMapOf<String, Job>()
    val receiptNoteVersions = mutableMapOf<String, Long>()
    val receiptLorePins = mutableMapOf<String, Pair<Long, Set<String>>>()
    private var lastResumeAttemptNs = 0L
    private var lastResumeSessionId = ""

    fun beginVerification(requestId: String): Boolean = verifying.add(requestId)

    fun endVerification(requestId: String) {
        verifying.remove(requestId)
    }

    fun recordReceiptMeta(receipt: SendReceipt, pins: Set<String>? = null) {
        receiptNoteVersions.putIfAbsent(receipt.requestId, host.noteVersionFor(receipt.projectId))
        if (pins != null) receiptLorePins[receipt.requestId] = host.navigationId to pins.toSet()
    }

    fun clearAllAutoVerifyJobs() {
        autoVerifyJobs.values.forEach { it.cancel() }
        autoVerifyJobs.clear()
    }

    fun verifyAllNeedsVerification(projectId: String? = null) {
        val pending = state.value.session.pendingReceipts.values.filter {
            it.status == SendReceiptStatus.NEEDS_VERIFICATION && canVerify(it) &&
                (projectId == null || it.projectId == projectId)
        }
        for (receipt in pending) {
            host.scope.launch { runVerification(receipt.requestId, silent = true) }
            scheduleAutoVerify(receipt.requestId)
        }
    }

    suspend fun settleReceipts(requestIds: Set<String>) {
        for (id in requestIds) {
            val receipt = state.value.session.pendingReceipts[id] ?: continue
            removeReceipt(host.consumeOneShot(receipt))
        }
    }

    fun resumeVisibleTask() {
        if (state.value.connection.standaloneMode) return
        val th = state.value.session.theater ?: return
        if (SessionSource.fromWire(th.activeSource) != SessionSource.APP) return
        if (state.value.session.isStreaming || control.streamJob?.isActive == true) return
        if (lastResumeSessionId == th.activeSessionId && System.nanoTime() - lastResumeAttemptNs < 5_000_000_000L) return
        val nav = host.navigationId
        host.scope.launch {
            val cursor = try {
                readCursor(th.activeSessionId)?.takeIf { it.matchesResumeTarget(th.project.id, th.activeTaskId) }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                TheaterLog.w("ReceiptSyncCoordinator", "cursor_read_failed", err)
                null
            }
            if (nav != host.navigationId || !host.isSessionVisible(th.project.id, th.activeSessionId)) return@launch
            if (th.activeTaskId.isNotBlank() || cursor != null) {
                attachTask(
                    th.project.id,
                    th.activeSessionId,
                    th.activeTaskId.ifBlank { cursor?.taskId.orEmpty() },
                    cursor?.requestId.orEmpty(),
                )
            }
        }
    }

    fun attachTask(
        projectId: String,
        sessionId: String,
        taskId: String,
        requestId: String = "",
        reservedRequestId: String? = null,
    ): Boolean {
        if (usesLocalStatus(sessionId)) return false
        val slotId = reservedRequestId ?: requestId.ifBlank { "attach_${taskId.ifBlank { sessionId }}" }
        if (reservedRequestId != null) {
            if (reservedRequestId != requestId || control.currentStreamRequestId != slotId) return false
        } else if (!control.reserveStream(slotId, projectId, sessionId, preserveBuffer = true, taskId = taskId)) {
            return false
        }
        lastResumeAttemptNs = System.nanoTime()
        lastResumeSessionId = sessionId
        streamingCoordinator.prepare(projectId, sessionId, "正在续接 Mac 后台生成…", taskId, preserveBuffer = true)
        control.streamJob = host.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            var resumedRequest = requestId
            var terminal = false
            try {
                host.startMonitor(state.value.session.theater?.heroineName.orEmpty(), sessionId)
                streamingCoordinator.resumeTaskIfNeeded(projectId, sessionId, taskId, requestId = requestId) { event ->
                    when (event) {
                        is ChatStreamEvent.Session, is ChatStreamEvent.Snapshot -> {
                            val id = if (event is ChatStreamEvent.Session) event.requestId
                                else (event as ChatStreamEvent.Snapshot).requestId
                            resumedRequest = id.ifBlank { resumedRequest }
                            state.value.session.pendingReceipts[resumedRequest]?.let { host.consumeOneShot(it) }
                        }
                        is ChatStreamEvent.Delta, is ChatStreamEvent.Ping -> Unit
                        is ChatStreamEvent.Status -> streamingCoordinator.updateStatus(event.label)
                        is ChatStreamEvent.Done, is ChatStreamEvent.Cancelled -> {
                            terminal = true
                            val live = streamingCoordinator.liveState.value
                            if (host.isSessionVisible(projectId, sessionId) &&
                                live.text.isNotBlank() &&
                                (event is ChatStreamEvent.Done || TurnMode.fromWireOrNull(live.mode) == TurnMode.NORMAL)
                            ) {
                                control.applyStreamAnswer(
                                    projectId, sessionId, resumedRequest, event, live.text,
                                    (event as? ChatStreamEvent.Done)?.model.orEmpty(), live.mode, live.targetMsgId,
                                )
                            }
                            host.finishGeneration(projectId, sessionId)
                            settleReceipts(setOf(resumedRequest))
                            if (event is ChatStreamEvent.Done) {
                                event.pendingArchiveNotice()?.let { host.emitEffect(TheaterEffect.ShowToast(it)) }
                                host.refreshQuota(false)
                                host.refreshUsageLedger()
                                if (host.isAppForeground() && state.value.connection.config.vibrateDone) host.triggerLightHaptic()
                            }
                        }
                        is ChatStreamEvent.Error -> {
                            terminal = true
                            val status = if (event.rolledBack) SendReceiptStatus.FAILED_RETRYABLE else SendReceiptStatus.NEEDS_VERIFICATION
                            val exists = updateExistingReceipt(resumedRequest) { it.copy(status = status, errorDetail = event.message) }
                            if (exists && !event.rolledBack) scheduleAutoVerify(resumedRequest)
                            host.showToast(event.message)
                        }
                    }
                }
            } catch (ce: CancellationException) {
                if (!terminal || resumedRequest in state.value.session.pendingReceipts) {
                    withContext(NonCancellable) {
                        markForVerification(resumedRequest, "续接已中止，请核验服务端状态")
                    }
                }
                throw ce
            } catch (missing: StreamJobNotFoundException) {
                terminal = true
                host.finishGeneration(projectId, sessionId)
                markForVerification(resumedRequest, missing.message.orEmpty())
            } catch (failure: Exception) {
                markForVerification(resumedRequest, failure.message.orEmpty())
                host.showToast(if (terminal) "本地发送记录待同步" else "暂时无法续接：${failure.message}")
            } finally {
                try {
                    host.stopMonitor(sessionId)
                } finally {
                    control.resetStream(slotId, preserveBuffer = !terminal)
                    if (terminal && host.isSessionVisible(projectId, sessionId)) host.refreshTheater(true)
                }
            }
        }
        return true
    }

    internal suspend fun markForVerification(requestId: String, detail: String) {
        try {
            updateExistingReceipt(requestId) { it.copy(status = SendReceiptStatus.NEEDS_VERIFICATION, errorDetail = detail) }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("ReceiptSyncCoordinator", "verification_write_failed", err)
            // updateExistingReceipt publishes the recoverable status before attempting persistence.
        }
        if (state.value.session.pendingReceipts[requestId]?.status == SendReceiptStatus.NEEDS_VERIFICATION) {
            scheduleAutoVerify(requestId)
        }
    }

    fun verifyPendingSend(requestId: String) {
        host.scope.launch { runVerification(requestId, silent = false) }
    }

    private fun usesLocalStatus(sessionId: String) =
        state.value.connection.isLocalWorkspace || state.value.connection.standaloneMode ||
            SessionSource.forSessionId(sessionId) == SessionSource.LOCAL

    private fun canVerify(receipt: SendReceipt): Boolean {
        if (!usesLocalStatus(receipt.sessionId)) return true
        return receipt.projectId == host.activeProjectId &&
            (receipt.sessionId.isBlank() || SessionSource.forSessionId(receipt.sessionId) == SessionSource.LOCAL)
    }

    private fun hasActiveStream(requestId: String) =
        control.currentStreamRequestId == requestId && state.value.session.isStreaming

    private suspend fun runVerification(requestId: String, silent: Boolean): RequestVerifyStatus? {
        val receipt = state.value.session.pendingReceipts[requestId] ?: return null
        if (!canVerify(receipt)) return null
        val local = usesLocalStatus(receipt.sessionId)
        if (hasActiveStream(requestId) && (silent || receipt.status != SendReceiptStatus.NEEDS_VERIFICATION)) return null
        if (!beginVerification(requestId)) return null
        try {
            val result = repo.getRequestStatus(receipt.sessionId, receipt.requestId)
            if (!canVerify(receipt) || local != usesLocalStatus(receipt.sessionId)) return null
            if (!result.ok) throw IOException(result.error ?: "核验失败")
            if (result.requestId.isNotBlank() && result.requestId != requestId) throw IOException("核验请求不匹配")
            if (silent && hasActiveStream(requestId)) return null
            val verified = RequestVerifyStatus.fromWire(result.status)
            TheaterLog.i(
                "Receipt", "verification_result",
                mapOf("requestId" to requestId, "status" to verified.wire, "automatic" to silent),
            )
            when (val nextStatus = SendReceiptStateMachine.afterStatus(verified)) {
                null -> if (verified == RequestVerifyStatus.INTERRUPTED) {
                    settleInterruptedReceipt(receipt)
                } else {
                    removeReceipt(host.consumeOneShot(receipt))
                    if (host.isSessionVisible(receipt.projectId, receipt.sessionId)) host.refreshTheater(true)
                }
                SendReceiptStatus.FAILED_RETRYABLE -> {
                    cancelOtherAutoVerifyJob(requestId, currentCoroutineContext()[Job])
                    val detail = result.error?.takeIf { it.isNotBlank() } ?: "上次发送未成功，可重新发送"
                    val exists = updateExistingReceipt(requestId) {
                        it.copy(status = nextStatus, errorDetail = detail)
                    }
                    if (exists && !silent) host.showToast(detail)
                }
                SendReceiptStatus.NEEDS_VERIFICATION -> if (SendReceiptStateMachine.accepted(verified)) {
                    handleAcceptedStatus(host.consumeOneShot(receipt), verified, result.taskId, silent)
                } else {
                    val exists = updateExistingReceipt(requestId) {
                        it.copy(status = nextStatus, errorDetail = "暂未查到结果，可稍后核验")
                    }
                    if (exists) {
                        scheduleAutoVerify(requestId)
                        if (!silent) host.showToast("暂未查到结果，请稍后刷新")
                    }
                }
                else -> Unit
            }
            return verified
        } catch (ce: CancellationException) {
            throw ce
        } catch (failure: Exception) {
            TheaterLog.w("Receipt", "verification_failed", failure, mapOf("requestId" to requestId))
            markForVerification(requestId, failure.message.orEmpty())
            if (!silent && requestId in state.value.session.pendingReceipts) host.showToast("暂时无法核验，请稍后重试")
            return null
        } finally {
            endVerification(requestId)
        }
    }

    internal suspend fun settleInterruptedReceipt(receipt: SendReceipt) {
        // The durable draft now owns explicit continue/retry. Release the ordinary send receipt.
        if (updateExistingReceipt(receipt.requestId) { it.copy(status = SendReceiptStatus.ACCEPTED) }) {
            removeReceipt(host.consumeOneShot(receipt))
        }
    }

    internal suspend fun handleAcceptedStatus(
        receipt: SendReceipt,
        verified: RequestVerifyStatus,
        taskId: String,
        silent: Boolean,
        reservedRequestId: String? = null,
    ): Boolean {
        val running = verified == RequestVerifyStatus.RUNNING
        val detail = when {
            !running -> "已受理，回复尚未完整落盘"
            usesLocalStatus(receipt.sessionId) -> "本机仍在续写，完成后自动同步"
            else -> "Mac 后台仍在续写，完成后自动同步"
        }
        val exists = updateExistingReceipt(receipt.requestId) {
            it.copy(status = SendReceiptStatus.NEEDS_VERIFICATION, errorDetail = detail)
        }
        if (!exists) return false
        val attach = running && !usesLocalStatus(receipt.sessionId)
        if (attach) sessionWriter.markProjectGenerating(receipt.projectId, receipt.sessionId)
        scheduleAutoVerify(receipt.requestId)
        if (!silent) host.showToast(detail)
        return attach && (reservedRequestId != null || !state.value.session.isStreaming) &&
            attachTask(receipt.projectId, receipt.sessionId, taskId, receipt.requestId, reservedRequestId)
    }

    fun scheduleAutoVerify(requestId: String) {
        if (autoVerifyJobs[requestId]?.isActive == true) return
        autoVerifyJobs[requestId] = host.scope.launch {
            try {
                var consecutiveNotFound = 0
                repeat(AUTO_VERIFY_MAX_POLLS) {
                    delay(2_500)
                    if (!needsPolling(requestId)) return@launch
                    val status = runVerification(requestId, silent = true)
                    if (!needsPolling(requestId)) return@launch
                    if (status != null) {
                        consecutiveNotFound = if (SendReceiptStateMachine.isNotFoundStatus(status)) consecutiveNotFound + 1 else 0
                    }
                    if (consecutiveNotFound >= NOT_FOUND_DEGRADE_THRESHOLD) {
                        updateExistingReceiptBestEffort(requestId) { latest ->
                            if (needsPolling(requestId)) {
                                latest.copy(
                                    status = SendReceiptStatus.FAILED_RETRYABLE,
                                    errorDetail = "多次核验未查到服务端记录，可重新发送",
                                )
                            } else latest
                        }
                        return@launch
                    }
                }
                updateExistingReceiptBestEffort(requestId) { latest ->
                    if (needsPolling(requestId)) {
                        latest.copy(errorDetail = "自动核验已暂停，请点击手动核验或刷新")
                    } else latest
                }
            } finally {
                val self = currentCoroutineContext()[Job]
                if (autoVerifyJobs[requestId] === self) autoVerifyJobs.remove(requestId)
            }
        }
    }

    private suspend fun updateExistingReceiptBestEffort(
        requestId: String,
        transform: (SendReceipt) -> SendReceipt,
    ) {
        try {
            updateExistingReceipt(requestId, transform)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("ReceiptSyncCoordinator", "receipt_update_failed", err)
            // In-memory state is already updated before persistence.
        }
    }

    private fun needsPolling(requestId: String): Boolean =
        !hasActiveStream(requestId) && state.value.session.pendingReceipts[requestId]?.let {
            it.status == SendReceiptStatus.NEEDS_VERIFICATION && canVerify(it)
        } == true

    private fun cancelOtherAutoVerifyJob(requestId: String, currentJob: Job?) {
        val existing = autoVerifyJobs[requestId] ?: return
        if (existing !== currentJob) {
            autoVerifyJobs.remove(requestId)
            existing.cancel()
        }
    }

    fun dismissPendingSend(requestId: String) {
        val receipt = state.value.session.pendingReceipts[requestId] ?: return
        if (receipt.status == SendReceiptStatus.SENDING || receipt.status == SendReceiptStatus.ACCEPTED || requestId in verifying) return
        autoVerifyJobs.remove(requestId)?.cancel()
        host.scope.launch {
            try {
                removeReceipt(receipt)
            } catch (ce: CancellationException) {
                throw ce
            } catch (failure: Exception) {
                host.showToast("发送记录清理失败：${failure.message}")
            }
        }
    }

    internal suspend fun updateExistingReceipt(requestId: String, transform: (SendReceipt) -> SendReceipt): Boolean {
        if (requestId.isBlank()) return false
        return writeReceipt(requestId) { current -> current?.let(transform) }
    }

    suspend fun storeReceipt(receipt: SendReceipt) {
        writeReceipt(receipt.requestId) { receipt }
    }

    private suspend fun writeReceipt(requestId: String, edit: (SendReceipt?) -> SendReceipt?): Boolean {
        var updated = false
        host.localWrite {
            val receipt = edit(state.value.session.pendingReceipts[requestId]) ?: return@localWrite
            sessionWriter.updateSession { it.copy(pendingReceipts = it.pendingReceipts + (requestId to receipt)) }
            val projectReceipts = state.value.session.pendingReceipts.values.filter { it.projectId == receipt.projectId }
            repo.savePendingReceipts(receipt.projectId, projectReceipts)
            TheaterLog.i("Receipt", "receipt_saved", mapOf("requestId" to requestId, "status" to receipt.status.name))
            updated = true
        }
        return updated
    }

    suspend fun removeReceipt(receipt: SendReceipt) {
        val id = receipt.requestId
        val job = currentCoroutineContext()[Job]
        host.localWrite {
            val remaining = state.value.session.pendingReceipts.values.filter { it.projectId == receipt.projectId && it.requestId != id }
            // Remove the durable reconciliation record last so a partial cleanup survives a restart.
            repo.deleteSendDirectorNotes(receipt.projectId, id)
            repo.deleteSendOptions(receipt.projectId, id)
            repo.savePendingReceipts(receipt.projectId, remaining)
            TheaterLog.i("Receipt", "receipt_cleared", mapOf("requestId" to id))
            sessionWriter.updateSession { it.copy(pendingReceipts = it.pendingReceipts - id) }
            cancelOtherAutoVerifyJob(id, job)
            receiptNoteVersions.remove(id)
            receiptLorePins.remove(id)
            streamingCoordinator.clearSettledCursorIfMatches(receipt.sessionId, id)
        }
    }
}
