package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.StreamSendOptions
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.*
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.LAYERED_ARCHIVE_READ_ONLY
import com.ye.zhijiantheater.data.vault.LocalSavePromptBuilder
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.withLock
import java.io.IOException
import java.util.UUID

internal class SendOrchestrator(
    private val host: TheaterCoordinatorHost,
    private val repo: SendGatewayPort,
    private val streamingCoordinator: StreamingCoordinator,
    private val receipts: ReceiptSyncCoordinator,
    createBlankSession: (Boolean, String) -> Unit = { _, _ -> },
) : StreamTurnControl by receipts.control {
    private val sessionWriter = host.sessionWriter
    private val state = sessionWriter.state
    override val currentStreamRequestId: String? get() = receipts.control.currentStreamRequestId
    private val volumeSeal = VolumeSealCoordinator(host, repo, streamingCoordinator, createBlankSession, ::launchTurn, receipts.control)

    private fun launchTurn(
        spec: StreamTurnSpec,
        afterDone: (suspend (StreamTurnOutcome.Completed) -> Unit)? = null,
    ): Boolean {
        val id = spec.receipt.requestId
        if (spec.reservedRequestId != null) {
            if (spec.reservedRequestId != id || currentStreamRequestId != id) return false
        } else if (!reserveStream(id)) return false
        // Enter before returning so immediate cancellation cannot strand the reservation.
        streamJob = host.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            executeStreamTurn(spec.copy(reservedRequestId = id), afterDone)
        }
        return true
    }

    internal suspend fun executeStreamTurn(
        spec: StreamTurnSpec,
        onDoneBeforeCleanup: (suspend (StreamTurnOutcome.Completed) -> Unit)? = null,
    ): StreamTurnOutcome {
        val id = spec.receipt.requestId
        if (spec.reservedRequestId != null) {
            if (spec.reservedRequestId != id || currentStreamRequestId != id) return StreamTurnOutcome.Rejected
        } else if (!reserveStream(id)) {
            return StreamTurnOutcome.Rejected
        }
        return SendTurnTransaction(host, repo, streamingCoordinator, receipts, spec).execute(onDoneBeforeCleanup)
    }

    private fun blockOfflineSave(projectId: String, text: String): Boolean {
        val current = state.value
        val theater = current.session.theater ?: return false
        if (!current.connection.standaloneMode || theater.project.id != projectId ||
            theater.offlineArchiveLayout != ArchiveLayout.LAYERED || !LocalSavePromptBuilder.isArchiveCommand(text)
        ) return false
        host.emitEffect(TheaterEffect.ShowToast(LAYERED_ARCHIVE_READ_ONLY))
        return true
    }

    fun sendMessage(overrideText: String? = null) {
        val st = state.value
        val th = st.session.theater ?: return
        if (st.session.isStreaming || st.session.swipeBusyMsgId != null || currentStreamRequestId != null) {
            host.emitEffect(TheaterEffect.ShowToast("当前正在处理上一轮，请稍候"))
            return
        }
        val text = (overrideText ?: host.composerText.value).trim()
        if (text.isEmpty() || blockOfflineSave(th.project.id, text)) return
        val editId = st.session.editingLastUserMsgId.takeIf { overrideText == null }
        if (editId != null) {
            if (TurnMessageKindLogic.classifyText(text) != TurnMessageKind.STORY) {
                host.emitEffect(TheaterEffect.ShowToast("请先退出正文编辑，再发送场外指令"))
                return
            }
            val edited = th.messages.firstOrNull { it.id == editId }
            if (edited == null || !TurnEditEligibility.canEditLastUser(th, edited)) {
                cancelEditLastUserMessage()
                host.emitEffect(TheaterEffect.ShowToast("只能编辑当前 App 章节最后一条发言"))
                return
            }
        }
        val sessionIdForCheck = if (th.canSend || editId != null) th.activeSessionId else ""
        val existingPending = st.session.pendingReceipts.values.firstOrNull {
            it.projectId == th.project.id && it.belongsToMode(st.connection.standaloneMode) &&
                (it.sessionId == sessionIdForCheck || it.sessionId.isBlank()) &&
                it.text == text
        }
        if (existingPending != null) {
            when (existingPending.status) {
                SendReceiptStatus.FAILED_RETRYABLE -> {
                    retryPendingSend(existingPending.requestId)
                }
                SendReceiptStatus.NEEDS_VERIFICATION -> {
                    val detail = if (st.connection.standaloneMode) "该条消息结果待确认，正在核验本地状态以防重复推进…"
                        else "该条消息结果待确认，正在向 Mac 核验以防重复推进…"
                    host.emitEffect(TheaterEffect.ShowToast(detail))
                    receipts.verifyPendingSend(existingPending.requestId)
                }
                else -> host.emitEffect(TheaterEffect.ShowToast("该条消息正在处理中，请稍候"))
            }
            return
        }
        val isOoc = DirectorNoteComposer.isOoc(text)
        val pinnedCards = th.lore?.cards.orEmpty().filter { it.id in st.director.pinnedLoreCardIds }
        val matchedCustom = LorebookLogic.matchLocalLore(st.director.localLoreEntries, text)
        val notes = if (isOoc) emptyList() else LorebookLogic.buildCombinedDirectorNotes(
            st.director.oneShotDirectorNote, st.director.memoryPins, pinnedCards, matchedCustom,
        )
        val requestId = newSendRequestId()
        val receipt = SendReceipt(
            requestId = requestId,
            projectId = th.project.id,
            sessionId = sessionIdForCheck,
            localMsgId = "local_$requestId",
            text = text,
            status = SendReceiptStatus.SENDING,
            attachedOneShotNote = if (isOoc) "" else st.director.oneShotDirectorNote,
        )
        if (!isOoc) receipts.recordReceiptMeta(receipt, state.value.director.pinnedLoreCardIds)
        launchTurn(
            StreamTurnSpec(
                receipt, notes, clearDraft = overrideText == null,
                mode = if (editId != null) TurnMode.EDIT_LAST.wire else TurnMode.NORMAL.wire,
                targetUserMsgId = editId,
            ),
        )
    }

    private fun canRetryTurn(receipt: SendReceipt, options: StreamSendOptions): Boolean {
        val book = state.value.session.theater?.takeIf {
            it.project.id == receipt.projectId && it.activeSessionId == receipt.sessionId
        }
        val allowed = when (TurnMode.fromWire(options.mode)) {
            TurnMode.NORMAL -> return !blockOfflineSave(receipt.projectId, receipt.text)
            TurnMode.SWIPE -> TurnEditEligibility.lastAssistant(book)?.id?.let { it == options.targetMsgId } == true
            TurnMode.EDIT_LAST -> TurnMessageKindLogic.classifyText(receipt.text) == TurnMessageKind.STORY &&
                book?.messages?.firstOrNull { it.id == options.targetUserMsgId }
                    ?.let { TurnEditEligibility.canEditLastUser(book, it) } == true
        }
        if (!allowed) host.emitEffect(TheaterEffect.ShowToast("重试目标已不是当前可编辑的剧情"))
        return allowed
    }

    fun retryPendingSend(requestId: String) {
        val receipt = state.value.session.pendingReceipts[requestId] ?: return
        if (!receipt.belongsToMode(state.value.connection.standaloneMode)) return
        if (!SendReceiptStateMachine.canRetry(receipt.status)) {
            receipts.verifyPendingSend(requestId)
            return
        }
        if (!reserveStream(requestId)) return
        host.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            var handedOff = false
            try {
                val notes = repo.getSendDirectorNotes(receipt.projectId, requestId)
                val options = repo.getSendOptions(receipt.projectId, requestId)
                if (!canRetryTurn(receipt, options)) return@launch
                handedOff = launchTurn(
                    StreamTurnSpec(
                        SendReceiptStateMachine.retry(receipt), notes,
                        clearDraft = host.activeProjectId == receipt.projectId && host.composerText.value.trim() == receipt.text,
                        mode = options.mode, targetMsgId = options.targetMsgId, targetUserMsgId = options.targetUserMsgId,
                        modelOverride = options.model.ifBlank { null }, reservedRequestId = requestId,
                    ),
                )
            } catch (ce: CancellationException) {
                throw ce
            } catch (failure: Exception) {
                host.emitEffect(TheaterEffect.ShowToast("无法读取重试记录：${failure.message}"))
            } finally {
                if (!handedOff) resetStream(requestId)
            }
        }
    }

    fun cancelStreaming() {
        val sid = state.value.session.streamingSessionId
        if (sid.isBlank()) return
        if (state.value.session.isCancelling) return
        val cancelReqId = currentStreamRequestId ?: return
        streamingCoordinator.updateStatus("正在停止生成…")
        sessionWriter.updateSession { it.copy(isCancelling = true) }
        host.scope.launch {
            try {
                val res = repo.cancelChat(sid)
                if (!res.ok) {
                    sessionWriter.updateSession { it.copy(isCancelling = false) }
                    host.emitEffect(TheaterEffect.ShowToast(res.error ?: "停止请求失败，请重试"))
                    return@launch
                }
                delay(1800)
                val session = state.value.session
                if (session.isStreaming && session.streamingSessionId == sid && currentStreamRequestId == cancelReqId) {
                    streamJob?.cancelAndJoin()
                    resetStream(cancelReqId)
                    host.refreshTheater(silent = true)
                    state.value.session.pendingReceipts.values.filter {
                        it.sessionId == sid && it.status == SendReceiptStatus.NEEDS_VERIFICATION
                    }.forEach { receipts.verifyPendingSend(it.requestId) }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (t: Exception) {
                sessionWriter.updateSession { it.copy(isCancelling = false) }
                host.emitEffect(TheaterEffect.ShowToast(t.message ?: "停止失败，请检查网络连接"))
            }
        }
    }

    fun sendQuickSave() {
        sendMessage("((存档))")
    }

    fun rewriteLastTurn() = swipeRegenerateLastTurn(null)

    fun swipeRegenerateLastTurn(modelOverride: String? = null) {
        val st = state.value
        val th = st.session.theater ?: return
        if (st.session.isStreaming || st.session.swipeBusyMsgId != null || th.isGenerating || currentStreamRequestId != null) return
        if (st.connection.standaloneMode && !th.canSend) return
        val last = TurnEditEligibility.lastAssistant(th) ?: run {
            host.emitEffect(TheaterEffect.ShowToast("还没有可重写的上一轮正文"))
            return
        }
        val requestId = newSendRequestId()
        val receipt = SendReceipt(requestId, th.project.id, th.activeSessionId, "local_$requestId", "", SendReceiptStatus.SENDING)
        launchTurn(StreamTurnSpec(receipt, mode = TurnMode.SWIPE.wire, targetMsgId = last.id, modelOverride = modelOverride))
    }

    fun selectMessageVariant(msg: TheaterMessage, variantId: String) {
        val st = state.value
        val th = st.session.theater ?: return
        if (st.connection.standaloneMode && !th.canSend) return
        val current = th.messages.firstOrNull { it.id == msg.id } ?: return
        if (!TurnMessageKindLogic.isStory(msg) || !TurnMessageKindLogic.isStory(current)) return
        if (st.session.isStreaming || th.isGenerating || st.session.swipeBusyMsgId != null ||
            !SessionSource.fromWire(th.activeSource).isWritableDeviceSource ||
            current.role != "assistant" || variantId == current.activeVariantId || current.variants.none { it.id == variantId }) return
        val nav = host.navigationId
        sessionWriter.updateSession { it.copy(swipeBusyMsgId = msg.id) }
        host.scope.launch {
            try {
                val response = repo.selectSwipeVariant(th.activeSessionId, msg.id, variantId)
                if (!response.ok) throw IOException(response.error ?: "切换版本失败")
                if ((response.sessionId.isNotBlank() && response.sessionId != th.activeSessionId) ||
                    (response.msgId.isNotBlank() && response.msgId != msg.id)) throw IOException("版本响应与当前消息不匹配")
                if (nav != host.navigationId || state.value.session.theater?.activeSessionId != th.activeSessionId) return@launch
                sessionWriter.updateSession { cur ->
                    val theater = cur.theater ?: return@updateSession cur
                    val pairedUserId = response.pairedUserMsgId.takeIf(String::isNotBlank)
                    val messages = theater.messages.map {
                        if (it.id != msg.id && (pairedUserId == null || it.id != pairedUserId)) return@map it
                        if (!TurnMessageKindLogic.isStory(it)) return@map it
                        when (it.id) {
                            msg.id -> it.copy(
                                text = response.text,
                                model = response.model,
                                activeVariantId = response.activeVariantId,
                                variants = response.variants,
                                mountReceipt = null,
                                mountReceiptBoundMsgId = null,
                            )
                            pairedUserId -> if (response.pairedUserText.isNotBlank()) {
                                it.copy(text = response.pairedUserText)
                            } else it
                            else -> it
                        }
                    }
                    cur.copy(theater = theater.copy(messages = messages))
                }
                host.recomputeSearch()
                host.refreshTheater(true)
            } catch (ce: CancellationException) {
                throw ce
            } catch (failure: Exception) {
                host.emitEffect(TheaterEffect.ShowToast(failure.message ?: "切换版本失败"))
            } finally {
                sessionWriter.updateSession {
                    if (it.swipeBusyMsgId == msg.id) it.copy(swipeBusyMsgId = null) else it
                }
            }
        }
    }

    fun startEditLastUserMessage(msg: TheaterMessage) {
        val st = state.value
        if (st.session.isStreaming || st.session.swipeBusyMsgId != null || st.session.theater?.isGenerating == true) return
        if (st.connection.standaloneMode && st.session.theater?.canSend != true) return
        if (!TurnEditEligibility.canEditLastUser(st.session.theater, msg)) return
        val current = st.session.theater?.messages?.firstOrNull { it.id == msg.id } ?: return
        host.updateComposerText(current.text)
        sessionWriter.updateSession { it.copy(editingLastUserMsgId = current.id) }
        host.persistVisibleProject()
    }

    fun cancelEditLastUserMessage() {
        sessionWriter.updateSession { it.copy(editingLastUserMsgId = null) }
    }

    fun openRetryWithChannel(requestId: String) {
        if (state.value.session.pendingReceipts[requestId] == null) return
        host.emitEffect(TheaterEffect.OpenModelsSheet(state.value.relay.relays.isNotEmpty(), requestId))
    }

    fun cancelRetryWithChannel() {
        host.emitEffect(TheaterEffect.ClearModelsRetrySheet)
    }

    fun retryPendingSendWithModel(requestId: String, modelId: String) {
        val receipt = state.value.session.pendingReceipts[requestId] ?: return
        if (!receipt.belongsToMode(state.value.connection.standaloneMode)) return
        if (!reserveStream(requestId)) return
        if (!receipts.beginVerification(requestId)) {
            resetStream(requestId)
            return
        }
        host.emitEffect(TheaterEffect.CloseModelsSheet)
        host.scope.launch(start = CoroutineStart.UNDISPATCHED) {
            var handedOff = false
            try {
                val status = repo.getRequestStatus(receipt.sessionId, receipt.requestId)
                if (!status.ok) throw IOException(status.error ?: "核验失败")
                if (status.requestId.isNotBlank() && status.requestId != requestId) throw IOException("核验请求不匹配")
                when (val verified = RequestVerifyStatus.fromWire(status.status)) {
                    RequestVerifyStatus.RUNNING -> {
                        handedOff = receipts.handleAcceptedStatus(
                            host.consumeOneShot(receipt), verified, status.taskId, silent = false, reservedRequestId = requestId,
                        )
                    }
                    RequestVerifyStatus.INTERRUPTED -> receipts.settleInterruptedReceipt(receipt)
                    RequestVerifyStatus.COMPLETED -> {
                        receipts.removeReceipt(host.consumeOneShot(receipt))
                        if (host.activeProjectId == receipt.projectId) host.refreshTheater(true)
                    }
                    RequestVerifyStatus.UNKNOWN, RequestVerifyStatus.NOT_FOUND,
                    RequestVerifyStatus.FAILED, RequestVerifyStatus.ROLLED_BACK -> {
                        val options = repo.getSendOptions(receipt.projectId, receipt.requestId)
                        if (!canRetryTurn(receipt, options)) return@launch
                        val notes = repo.getSendDirectorNotes(receipt.projectId, receipt.requestId)
                        host.prefsMutex.withLock { host.bindModel(receipt.projectId, receipt.sessionId, modelId) }
                        val retry = receipt.copy(status = SendReceiptStatus.SENDING, errorDetail = "")
                        handedOff = launchTurn(
                            StreamTurnSpec(
                                retry, notes, mode = options.mode, targetMsgId = options.targetMsgId,
                                targetUserMsgId = options.targetUserMsgId, modelOverride = modelId, reservedRequestId = requestId,
                            ),
                        )
                    }
                    RequestVerifyStatus.ACCEPTED_INCOMPLETE, RequestVerifyStatus.UNRECOGNIZED -> {
                        val detail = if (verified == RequestVerifyStatus.ACCEPTED_INCOMPLETE) {
                            host.consumeOneShot(receipt)
                            "已受理，回复尚未完整落盘"
                        } else null
                        if (receipts.updateExistingReceipt(requestId) { cur ->
                            cur.copy(status = SendReceiptStatus.NEEDS_VERIFICATION, errorDetail = detail ?: cur.errorDetail)
                        }) {
                            receipts.scheduleAutoVerify(requestId)
                            host.emitEffect(TheaterEffect.ShowToast("该条消息已受理或状态未明，请稍后核验，已阻止重复发送"))
                        }
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (failure: Exception) {
                host.emitEffect(TheaterEffect.ShowToast("无法重试：${failure.message}"))
            } finally {
                if (!handedOff) {
                    resetStream(requestId)
                    if (state.value.session.pendingReceipts[requestId]?.status == SendReceiptStatus.NEEDS_VERIFICATION) {
                        receipts.scheduleAutoVerify(requestId)
                    }
                }
                receipts.endVerification(requestId)
            }
        }
    }

    fun extractLastStoryTurn(th: TheaterResponse): String = volumeSeal.extractLastStoryTurn(th)

    fun saveArchiveAndStartNewSession(archiveOld: Boolean = true) = volumeSeal.start(archiveOld)
}

internal fun newSendRequestId(): String = "req_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(12)}"
