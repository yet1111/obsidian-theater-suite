package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.util.TheaterLog
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.data.StreamSendOptions
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.onCompletion
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** All POST variants differ only in this immutable transaction specification. */
internal data class StreamTurnSpec(
    val receipt: SendReceipt,
    val notes: List<String> = emptyList(),
    val clearDraft: Boolean = false,
    val mode: String = "normal",
    val targetMsgId: String? = null,
    val targetUserMsgId: String? = null,
    val modelOverride: String? = null,
    val reservedRequestId: String? = null,
    val initialStatus: String = "",
    val statusPrefix: String = "",
    val keepActiveOnDone: Boolean = false,
    val applyAnswerToTheater: Boolean = true,
    val createSessionIfBlank: Boolean = true,
    val showOptimisticBubble: Boolean = true,
) {
    val turnMode: TurnMode get() = TurnMode.fromWire(mode)

    // 未知模式也要原样透传，但不得放宽仅普通回合允许的 ACK、取消与回滚处理。
    val isExplicitNormal: Boolean get() = TurnMode.fromWireOrNull(mode) == TurnMode.NORMAL
}

internal sealed interface StreamTurnOutcome {
    data class Completed(
        val receipt: SendReceipt,
        val doneText: String,
        val done: ChatStreamEvent.Done?,
    ) : StreamTurnOutcome {
        val cancelled: Boolean get() = done == null
    }

    data class Failed(val receipt: SendReceipt, val message: String) : StreamTurnOutcome
    data object Rejected : StreamTurnOutcome
}

/** One instance owns the reservation, optimistic changes and settlement of a single POST. */
internal class SendTurnTransaction(
    private val host: TheaterCoordinatorHost,
    private val repo: SendGatewayPort,
    private val streaming: StreamingCoordinator,
    private val receipts: ReceiptSyncCoordinator,
    private val spec: StreamTurnSpec,
) {
    private val sessionWriter = host.sessionWriter
    private val state = sessionWriter.state

    private val useMacMonitor = state.value.connection.let {
        AppEdition.allowMacGateway && !it.standaloneMode && !it.isLocalWorkspace &&
            SessionSource.forSessionId(spec.receipt.sessionId) != SessionSource.LOCAL
    }
    private val transport = if (useMacMonitor) StreamTransport.GATEWAY else StreamTransport.DIRECT
    private val sendNav = host.navigationId
    private val draftAtSend = host.composerText.value
    private val draftRevision = host.draftVersion
    private val original = state.value.session.theater
    private val heroine = original?.heroineName.orEmpty()
    private val status = spec.initialStatus.ifBlank { "${heroine.ifBlank { "她" }}正在构思…" }
    private val model = spec.modelOverride ?: host.effectiveModel()
    private val consumedPins = receipts.receiptLorePins[spec.receipt.requestId]
        ?.takeIf { it.first == sendNav && host.activeProjectId == spec.receipt.projectId }
        ?.let { state.value.director.pinnedLoreCardIds.intersect(it.second) }.orEmpty()
    private var clearedDraftRevision: Long? = null
    private var receipt = spec.receipt.copy(status = SendReceiptStatus.SENDING, errorDetail = "")
    private var serverAcked = false
    private var terminalEvent: ChatStreamEvent? = null
    private val serverTerminal get() = terminalEvent != null
    private var outcome: StreamTurnOutcome = StreamTurnOutcome.Rejected
    private val localSettled get() = outcome is StreamTurnOutcome.Completed

    suspend fun execute(afterDone: (suspend (StreamTurnOutcome.Completed) -> Unit)?): StreamTurnOutcome {
        try {
            prepare()
            collect()
            val completed = outcome as? StreamTurnOutcome.Completed
            if (completed != null && !completed.cancelled) afterDone?.invoke(completed)
        } catch (ce: CancellationException) {
            withContext(NonCancellable) {
                host.finishGeneration(receipt.projectId, receipt.sessionId)
                if (!serverTerminal || !localSettled && terminalEvent !is ChatStreamEvent.Error) {
                    receipts.markForVerification(receipt.requestId, "连接已中止，请核验服务端状态")
                }
            }
            throw ce
        } catch (duplicate: DuplicateChatRequestException) {
            handleDuplicate(duplicate)
        } catch (failure: Exception) {
            handleFailure(failure)
        } finally {
            try {
                if (spec.turnMode == TurnMode.EDIT_LAST && receipt.status != SendReceiptStatus.FAILED_RETRYABLE) {
                    sessionWriter.updateSession { cur ->
                        if (cur.editingLastUserMsgId == spec.targetUserMsgId) cur.copy(editingLastUserMsgId = null) else cur
                    }
                }
                val refresh = terminalEvent is ChatStreamEvent.Cancelled ||
                    terminalEvent is ChatStreamEvent.Done && spec.applyAnswerToTheater
                if (refresh && host.isSessionVisible(receipt.projectId, receipt.sessionId)) {
                    refreshSettledSession()
                }
            } finally {
                try {
                    if (useMacMonitor) host.stopMonitor(receipt.sessionId)
                } finally {
                    receipts.control.resetStream(receipt.requestId, preserveBuffer = !serverTerminal)
                    host.recomputeSearch()
                }
            }
        }
        return outcome
    }

    private suspend fun refreshSettledSession() {
        try {
            val source = SessionSource.forSessionId(receipt.sessionId).wire
            host.loadTheaterInternal(receipt.projectId, receipt.sessionId, source, silent = true)
        } catch (ce: CancellationException) {
            throw ce
        } catch (failure: Exception) {
            host.emitEffect(TheaterEffect.ShowToast("章节刷新失败：${failure.message}"))
        }
    }

    private suspend fun prepare() {
        receipts.recordReceiptMeta(receipt)
        sessionWriter.consumePinnedLoreCards(consumedPins)
        host.emitEffect(TheaterEffect.CloseActionDock)
        streaming.prepare(receipt.projectId, receipt.sessionId, status, transport = transport)
        host.localWrite {
            repo.saveSendDirectorNotes(receipt.projectId, receipt.requestId, spec.notes)
            val options = StreamSendOptions(spec.mode, spec.targetMsgId, spec.targetUserMsgId, model)
            repo.saveSendOptions(receipt.projectId, receipt.requestId, options)
        }
        receipts.storeReceipt(receipt)
        if (receipt.sessionId.isBlank() && spec.createSessionIfBlank) createFirstSession()
        if (spec.clearDraft && isViewingTurn() && host.composerText.value == draftAtSend && host.draftVersion == draftRevision) {
            host.updateComposerText("")
            clearedDraftRevision = host.draftVersion
        }
        if (spec.showOptimisticBubble && isViewingTurn()) showOptimisticBubble()
        if (spec.clearDraft && host.activeProjectId == receipt.projectId) host.persistVisibleProject()
        host.recomputeSearch()
        if (useMacMonitor) host.startMonitor(heroine, receipt.sessionId)
    }

    private suspend fun createFirstSession() {
        val created = repo.createSession(receipt.projectId, model = model)
        val session = created.session
        if (!created.ok || session == null) throw IOException(created.error ?: "开启新局失败")
        receipt = receipt.copy(sessionId = session.id)
        receipts.storeReceipt(receipt)
        streaming.updateSessionId(session.id)
        val selection = SessionNavigationLogic.createdSession(
            sendNav, host.navigationId, receipt.projectId, host.activeProjectId, session.id, source = session.source,
        ) ?: return
        host.desiredSessionId = selection.sessionId
        host.desiredSource = selection.source
        sessionWriter.updateSession { it.copy(loadedMessageLimit = 80) }
        host.loadTheaterInternal(receipt.projectId, selection.sessionId, selection.source, silent = true)
    }

    private fun isViewingTurn() = sendNav == host.navigationId && host.isSessionVisible(receipt.projectId, receipt.sessionId)

    private fun showOptimisticBubble() {
        if (spec.turnMode == TurnMode.SWIPE) return
        sessionWriter.updateSession { cur ->
            val th = cur.theater ?: return@updateSession cur
            val messages = if (spec.turnMode == TurnMode.EDIT_LAST) {
                th.messages.map { if (it.id == spec.targetUserMsgId) it.copy(text = receipt.text) else it }
            } else {
                val now = System.currentTimeMillis()
                val bubble = TheaterMessage(
                    receipt.localMsgId, "user", receipt.text, SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(now)),
                    now, isOoc = DirectorNoteComposer.isOoc(receipt.text), requestId = receipt.requestId,
                )
                th.messages.filterNot { it.id == receipt.localMsgId || it.requestId == receipt.requestId } + bubble
            }
            cur.copy(theater = th.copy(messages = messages))
        }
    }

    private suspend fun collect() {
        val replaceId = spec.targetMsgId?.takeIf(String::isNotBlank)
            ?: if (spec.turnMode == TurnMode.EDIT_LAST) {
                TurnEditEligibility.pairedAssistantAfter(original, spec.targetUserMsgId)?.id.orEmpty()
            } else ""
        val source = repo.streamChat(
            receipt.projectId, receipt.sessionId, receipt.text, model, receipt.requestId,
            spec.notes, spec.mode, spec.targetMsgId, spec.targetUserMsgId,
        ).onCompletion { cause ->
            if (cause == null && !serverTerminal) throw UnconfirmedSendIOException("流式连接提前结束")
        }
        streaming.collect(
            receipt.projectId, receipt.sessionId, receipt.requestId, source, spec.mode, replaceId,
            initialStatus = status, keepActiveOnComplete = spec.keepActiveOnDone, transport = transport,
        ) { event ->
            when (event) {
                is ChatStreamEvent.Session -> acknowledge(event.requestId, event.sessionId, event.userMsgId, event.directorNotesCount > 0)
                is ChatStreamEvent.Snapshot -> acknowledge(event.requestId, event.sessionId, null, true)
                is ChatStreamEvent.Status -> streaming.updateStatus(spec.statusPrefix + event.label)
                is ChatStreamEvent.Delta, is ChatStreamEvent.Ping -> Unit
                is ChatStreamEvent.Done, is ChatStreamEvent.Cancelled -> {
                    terminalEvent = event
                    outcome = completeTurn(event)
                    notifyCompletion(event)
                }
                is ChatStreamEvent.Error -> {
                    terminalEvent = event
                    host.finishGeneration(receipt.projectId, receipt.sessionId)
                    receipt = SendReceiptStateMachine.afterError(receipt, event)
                    if (event.interruptedDraft) {
                        if (isViewingTurn()) removeOptimisticBubble()
                        receipts.settleInterruptedReceipt(receipt)
                    } else {
                        receipts.storeReceipt(receipt)
                        if (event.rolledBack) restoreTurn() else verifyUncertainSend()
                    }
                    outcome = StreamTurnOutcome.Failed(receipt, event.message)
                    host.emitEffect(TheaterEffect.ShowToast(event.message))
                }
            }
        }
        if (!serverTerminal) throw UnconfirmedSendIOException("流式连接提前结束")
    }

    private suspend fun acknowledge(eventId: String, sessionId: String, userMsgId: String?, notesAccepted: Boolean) {
        if (eventId.isNotBlank() && eventId != receipt.requestId) throw UnconfirmedSendIOException("服务端请求回执不匹配")
        serverAcked = true
        val oldSid = receipt.sessionId
        receipt = receipt.copy(sessionId = sessionId.ifBlank { oldSid }, status = SendReceiptStatus.ACCEPTED)
        sessionWriter.updateSession { cur ->
            val th = cur.theater
            val editing = cur.editingLastUserMsgId.takeUnless { spec.turnMode == TurnMode.EDIT_LAST && it == spec.targetUserMsgId }
            val updated = if (th != null && host.isSessionVisible(receipt.projectId, oldSid)) {
                val messages = if (userMsgId != null && spec.isExplicitNormal) {
                    th.messages.map { if (it.id == receipt.localMsgId) it.copy(id = userMsgId.ifBlank { it.id }) else it }
                } else th.messages
                th.copy(activeSessionId = receipt.sessionId, messages = messages)
            } else th
            cur.copy(editingLastUserMsgId = editing, theater = updated)
        }
        receipts.storeReceipt(receipt)
        if (notesAccepted || receipt.attachedOneShotNote.isBlank()) receipt = host.consumeOneShot(receipt)
    }

    private suspend fun completeTurn(event: ChatStreamEvent): StreamTurnOutcome.Completed {
        val done = event as? ChatStreamEvent.Done
        val answer = (done?.text ?: (event as ChatStreamEvent.Cancelled).partialText).ifBlank { streaming.liveState.value.text }
        if (spec.applyAnswerToTheater && host.isSessionVisible(receipt.projectId, receipt.sessionId) &&
            answer.isNotBlank() && (done != null || spec.isExplicitNormal)
        ) {
            receipts.control.applyStreamAnswer(
                receipt.projectId, receipt.sessionId, receipt.requestId, event, answer, model, spec.mode,
                spec.targetMsgId ?: TurnEditEligibility.lastAssistant(original)?.id.orEmpty(),
            )
        }
        host.finishGeneration(receipt.projectId, receipt.sessionId)
        receipt = host.consumeOneShot(receipt)
        receipts.removeReceipt(receipt)
        return StreamTurnOutcome.Completed(receipt, answer.trim(), done)
    }

    private fun notifyCompletion(event: ChatStreamEvent) {
        if (event !is ChatStreamEvent.Done) {
            host.emitEffect(TheaterEffect.ShowToast(if (spec.applyAnswerToTheater) "已停止生成" else "已取消存档与开新局"))
            return
        }
        if (!spec.applyAnswerToTheater) return
        if (host.isAppForeground() && state.value.connection.config.vibrateDone) host.emitEffect(TheaterEffect.TriggerLightHaptic)
        val notice = event.pendingArchiveNotice() ?: when (event.archiveUpdated) {
            true -> "已同步写入存档${event.archiveVersion?.let { "（v$it）" }.orEmpty()}"
            false -> "提醒：存档文件未发生更新，请查看回复说明"
            null -> null
        }
        notice?.let { host.emitEffect(TheaterEffect.ShowToast(it)) }
        val conn = state.value.connection
        if (!conn.standaloneMode) {
            host.refreshQuota(false)
        }
        if (!conn.standaloneMode || conn.isLocalWorkspace) {
            host.refreshUsageLedger()
        }
    }

    private suspend fun handleDuplicate(duplicate: DuplicateChatRequestException) {
        receipt = SendReceiptStateMachine.afterDuplicate(receipt, duplicate)
        try {
            receipts.storeReceipt(receipt)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("SendTurnTransaction", "duplicate_receipt_write_failed", err)
            host.emitEffect(TheaterEffect.ShowToast("发送记录暂未写入本地，正在核验服务端状态"))
        }
        if (duplicate.code == "IN_PROGRESS") {
            try {
                receipt = host.consumeOneShot(receipt)
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                TheaterLog.w("SendTurnTransaction", "duplicate_note_cleanup_failed", err)
                // Keep verification running even if local note cleanup fails.
            }
            host.emitEffect(TheaterEffect.ShowToast("该条消息已受理，后台仍在续写中"))
        }
        verifyUncertainSend()
        outcome = StreamTurnOutcome.Failed(receipt, duplicate.message.orEmpty())
    }

    private fun verifyUncertainSend() {
        receipts.verifyPendingSend(receipt.requestId)
        receipts.scheduleAutoVerify(receipt.requestId)
    }

    private suspend fun handleFailure(failure: Exception) {
        if (serverTerminal) {
            if (!localSettled) receipts.markForVerification(receipt.requestId, "本地发送记录待同步")
            val message = when {
                !spec.applyAnswerToTheater -> "存完档再开新局未完成：${failure.message}"
                !localSettled -> "本地发送记录待同步，将自动核验"
                else -> "回复已完成，后续同步失败：${failure.message}"
            }
            host.emitEffect(TheaterEffect.ShowToast(message))
        } else {
            receipt = SendReceiptStateMachine.afterException(receipt, serverAcked || failure is SseFrameLimitException, failure)
            if (receipt.status == SendReceiptStatus.FAILED_RETRYABLE) restoreTurn()
            try {
                receipts.storeReceipt(receipt)
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                TheaterLog.w("SendTurnTransaction", "failure_receipt_write_failed", err)
                host.emitEffect(TheaterEffect.ShowToast("发送记录暂未写入本地，请保留当前页面"))
            }
            if (failure is GatewayAuthException) {
                sessionWriter.requireReauth(failure.message)
            }
            if (receipt.status == SendReceiptStatus.NEEDS_VERIFICATION) {
                verifyUncertainSend()
                host.emitEffect(TheaterEffect.ShowToast("连接曾中断，正在核验服务端状态防重发…"))
            } else {
                host.emitEffect(TheaterEffect.ShowToast("未送达：${failure.message ?: "请检查连接后重试"}"))
            }
        }
        val pending = state.value.session.pendingReceipts[receipt.requestId] ?: receipt
        outcome = StreamTurnOutcome.Failed(pending, failure.message.orEmpty())
    }

    private fun restoreTurn() {
        if (host.navigationId == sendNav && host.activeProjectId == receipt.projectId) {
            sessionWriter.restorePinnedLoreCards(consumedPins)
        }
        if (!isViewingTurn()) return
        if (spec.clearDraft && clearedDraftRevision == host.draftVersion && host.composerText.value.isBlank()) {
            host.updateComposerText(draftAtSend)
        }
        removeOptimisticBubble()
        host.persistVisibleProject()
    }

    private fun removeOptimisticBubble() {
        if (spec.showOptimisticBubble) {
            sessionWriter.updateSession { cur ->
                val th = cur.theater ?: return@updateSession cur
                val messages = if (spec.isExplicitNormal) th.messages.filterNot { it.requestId == receipt.requestId }
                    else original?.messages ?: th.messages
                cur.copy(
                    theater = th.copy(messages = messages),
                    editingLastUserMsgId = if (spec.turnMode == TurnMode.EDIT_LAST) spec.targetUserMsgId else cur.editingLastUserMsgId,
                )
            }
        }
    }
}
