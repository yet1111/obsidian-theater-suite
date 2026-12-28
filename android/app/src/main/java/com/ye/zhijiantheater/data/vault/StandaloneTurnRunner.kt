package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.TokenUsage
import com.ye.zhijiantheater.data.model.TurnMode
import com.ye.zhijiantheater.data.model.TurnMessageKind
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.relay.*
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.produceIn
import kotlinx.coroutines.selects.onTimeout
import kotlinx.coroutines.selects.select
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

internal class StandaloneTurnFailure(message: String) : Exception(message)

internal fun failTurn(message: String): Nothing = throw StandaloneTurnFailure(message)

internal enum class StandaloneRecovery { CONTINUE, RETRY }

// Only the relay worker is cancelled. The outer producer owns the partial buffer and its transaction.
internal class StandaloneTurnHandle(val project: String, val gateway: String, val requestId: String) {
    private val terminal = CompletableDeferred<Boolean>()
    fun cancel() = terminal.complete(true)
    suspend fun seal(): Boolean {
        terminal.complete(false)
        return terminal.await()
    }
    suspend fun <T : Any> read(block: suspend () -> T): T? = supervisorScope {
        if (terminal.isCompleted) return@supervisorScope null
        val worker = async { block() }
        try {
            select {
                terminal.onAwait { null }
                worker.onAwait { it }
            }
        } finally {
            worker.cancelAndJoin()
        }
    }
}

internal class StandaloneTurnContext(val gateway: String, val novel: VaultNovelEntity, val session: VaultSessionEntity,
    val all: List<VaultMessageEntity>, val model: String, val requestId: String, val mode: String,
    val credential: ResolvedRelayCredential, val modelId: String, val start: Long) {
    val chain = StandaloneSessionTreeLogic.resolveActiveChain(all, session.headMsgId)
    val bookId get() = novel.bookId
    val sessionId get() = session.sessionId
    fun request(
        system: String,
        turns: List<DirectRelayTurn>,
        systemPromptModeOverride: String? = null,
        cacheContext: DirectRelayCacheContext = DirectRelayCacheContext(ownerKey = gateway, explicitOptionalFields = emptySet()),
    ) = DirectRelayRequest(
        credential.profile, modelId, system, turns,
        systemPromptModeOverride = systemPromptModeOverride,
        cacheContext = cacheContext,
    )
}

internal class StandaloneTurnRunner(
    private val relayClient: DirectRelayClient,
    private val json: Json,
    private val drafts: VaultM2Dao,
    private val clock: () -> Long,
    private val idGenerator: () -> String,
    private val promptReplay: VaultPromptReplayDao?,
    private val txRunner: VaultTransactionRunner,
    private val cacheTelemetry: PromptCacheTelemetry,
    private val promptResolver: StandalonePromptResolver,
    private val memory: EpisodeMemoryEngine?,
    private val verifyGateway: (String) -> Unit,
) {
    suspend fun deleteInterruptedDraft(owner: String, bookId: String, sessionId: String, requestId: String): Boolean =
        StandaloneTurnErrorLogic.deleteDraftWithSnapshot(drafts, promptReplay, txRunner, owner, bookId, sessionId, requestId)

    fun node(turn: StandaloneTurnContext, index: Int, parent: String, role: String, text: String, turnId: String,
        kind: String = "", usage: TokenUsage? = null): VaultMessageEntity {
        val now = clock()
        val time = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(now))
        return VaultMessageEntity(turn.bookId, turn.sessionId, "m_" + idGenerator(), orderIndex = index, parentId = parent,
            role = role, text = text, time = time, tsMs = now, sourceDevice = "android", isOoc = kind == "save" ||
                (role == "user" && TurnMode.fromWireOrNull(turn.mode) == TurnMode.NORMAL &&
                    TurnMessageKindLogic.classifyText(text) == TurnMessageKind.OOC), kind = kind,
            requestId = turn.requestId, turnId = turnId, model = turn.model, usageJson = usage?.let { json.encodeToString(it) })
    }

    private data class Draft(val context: List<VaultMessageEntity>, val user: VaultMessageEntity, val newUser: Boolean)
    private fun draft(turn: StandaloneTurnContext, message: String, targetMsgId: String?, targetUserMsgId: String?): Draft {
        val index = (turn.all.maxOfOrNull { it.orderIndex } ?: -1) + 1
        val mode = TurnMode.fromWireOrNull(turn.mode) ?: failTurn("不支持的本地回合模式")
        return when (mode) {
            TurnMode.SWIPE -> {
                val target = StandaloneSessionTreeLogic.resolveSwipeTarget(turn.all, turn.session.headMsgId, targetMsgId.orEmpty())
                    ?: failTurn("只能重写当前链尾的剧情回复")
                Draft(target.context, target.pairedUser, false)
            }
            TurnMode.EDIT_LAST -> {
                val target = StandaloneSessionTreeLogic.resolveEditLastTarget(turn.all, turn.session.headMsgId, targetUserMsgId.orEmpty())
                    ?: failTurn("只能改写当前轮的玩家末句")
                if (message.isBlank()) failTurn("末句为空")
                Draft(target.context, node(turn, index, target.targetUser.parentId, "user", message, target.targetUser.turnId), true)
            }
            TurnMode.NORMAL -> {
                if (message.isBlank()) failTurn("玩家输入为空")
                Draft(turn.chain, node(turn, index, turn.chain.lastOrNull()?.msgId.orEmpty(), "user", message,
                    "turn_" + idGenerator()), true)
            }
        }
    }

    suspend fun narrate(
        turn: StandaloneTurnContext,
        handle: StandaloneTurnHandle,
        message: String,
        notes: List<String>,
        targetMsgId: String?,
        targetUserMsgId: String?,
        previousDraft: VaultTurnDraftEntity?,
        recovery: StandaloneRecovery?,
        ticket: Pair<String, Long>?,
        emit: suspend (ChatStreamEvent) -> Unit,
    ): ChatStreamEvent {
        ensureNoCredential(turn, listOf(message, targetMsgId.orEmpty(), targetUserMsgId.orEmpty(), previousDraft?.partialText.orEmpty()))
        var durable: VaultTurnDraftEntity? = null
        var writer: DraftProgressWriter? = null
        try {
            val claimed = previousDraft?.let { previous ->
                withContext(NonCancellable) { claimDraftAttempt(turn, previous).also { durable = it } }
            }
            currentCoroutineContext().ensureActive()
            if (claimed != null && claimed.expectedHeadMsgId != turn.session.headMsgId) {
                DraftProgressWriter(claimed, drafts, turn.credential.apiKey, clock, emit).conflict()
                failTurn("会话分支已变化")
            }
            val fresh = draft(turn, message, targetMsgId, targetUserMsgId)
            val row = claimed ?: VaultTurnDraftEntity(
                ownerKey = turn.gateway,
                bookId = turn.bookId,
                sessionId = turn.sessionId,
                requestId = turn.requestId,
                turnId = fresh.user.turnId,
                attempt = 1,
                seq = 0,
                mode = turn.mode,
                targetMsgId = targetMsgId.orEmpty(),
                targetUserMsgId = targetUserMsgId.orEmpty(),
                expectedHeadMsgId = turn.session.headMsgId,
                preallocUserMsgId = fresh.user.msgId,
                preallocAssistantMsgId = "m_" + idGenerator(),
                userText = fresh.user.text,
                partialText = "",
                model = turn.model,
                status = "STREAMING",
                errorReason = "",
                updatedAtMs = clock(),
                expectedHistoryEpoch = turn.session.historyEpoch,
            )
            ensureNoCredential(turn, listOf(row.userText, row.partialText))
            val draft = fresh.copy(user = fresh.user.copy(msgId = row.preallocUserMsgId, turnId = row.turnId))
            val effectiveNotes = if (TurnMode.fromWire(turn.mode) == TurnMode.SWIPE) {
                notes + "请换一种更自然细腻的画面节奏与表达重新演绎本轮，不要重复上一稿的句式。"
            } else notes
            val (resolved, snapshot, legacyHits) = promptResolver.resolveTurnPrompt(
                row, draft.context, turn.session.recapSnapshot, turn.credential.profile.systemPromptMode, effectiveNotes, claimed != null,
                story = !draft.user.isOoc, recapVersion = turn.session.recapVersion,
            )
            ensureNoCredential(turn, listOf(resolved.systemPrompt) + resolved.turns.map { it.content })
            if (claimed == null) {
                withContext(NonCancellable) {
                    if (!beginDraftWithSnapshot(row, snapshot)) failTurn("请求已存在或会话已变化")
                    durable = row
                }
                currentCoroutineContext().ensureActive()
            } else if (snapshot != null) {
                txRunner.run {
                    val owned = drafts.findDraft(row.ownerKey, row.bookId, row.sessionId, row.requestId)
                    if (owned == null || owned.attempt != row.attempt || owned.status != "STREAMING") failTurn("草稿已被接管")
                    if (drafts.session(row.bookId, row.sessionId)?.historyEpoch != row.expectedHistoryEpoch) failTurn("历史已修订")
                    promptReplay?.upsertDraftSnapshot(snapshot)
                }
            }
            val progress = DraftProgressWriter(
                row, drafts, turn.credential.apiKey, clock, emit, recovery == StandaloneRecovery.RETRY, turn.model,
            )
            writer = progress
            return generate(turn, handle, draft, resolved, legacyHits, targetMsgId, progress, recovery, ticket, emit)
        } catch (failure: Exception) {
            val rawMsg = (failure as? StandaloneTurnFailure)?.message ?: (failure as? IOException)?.message
            withContext(NonCancellable) {
                StandaloneTurnErrorLogic.settleFailedDraft(
                    drafts, promptReplay, txRunner, durable, writer, turn.credential.apiKey, clock, emit,
                    previousDraft != null, failure, rawMsg,
                )
            }
            throw failure
        }
    }

    private suspend fun beginDraftWithSnapshot(
        row: VaultTurnDraftEntity, snapshot: VaultPromptDraftSnapshotEntity?,
    ): Boolean = txRunner.run {
        if (!drafts.beginDraft(row)) return@run false
        snapshot?.let { promptReplay?.upsertDraftSnapshot(it) }
        true
    }

    private suspend fun claimDraftAttempt(turn: StandaloneTurnContext, row: VaultTurnDraftEntity) =
        StandaloneTurnErrorLogic.claimRecovery(drafts, promptReplay, txRunner, row, turn.session, clock())

    private suspend fun generate(
        turn: StandaloneTurnContext,
        handle: StandaloneTurnHandle,
        draft: Draft,
        resolved: ResolvedTurnPrompt,
        legacyHits: Map<String, Int>,
        targetMsgId: String?,
        progress: DraftProgressWriter,
        recovery: StandaloneRecovery?,
        ticket: Pair<String, Long>?,
        emit: suspend (ChatStreamEvent) -> Unit,
    ): ChatStreamEvent {
        val turnNumber = draft.context.count { it.isStoryNode() && it.role == "user" } + 1
        emit(ChatStreamEvent.Session(turn.sessionId, "", draft.user.msgId, turn.model, turn.requestId, resolved.appliedNotesCount,
            mode = turn.mode, targetMsgId = targetMsgId.orEmpty()))
        if (resolved.matchedLoreCount > 0) emit(ChatStreamEvent.Status("tool", "已挂载 ${resolved.matchedLoreCount} 条世界书 · 正在入戏…"))
        val prefix = if (recovery == StandaloneRecovery.RETRY) "" else progress.row.partialText
        val turns = if (prefix.isEmpty()) resolved.turns else resolved.turns +
            listOf(DirectRelayTurn("assistant", prefix), DirectRelayTurn("user", "请从断点接续正文，不要重复已有段落。"))
        val sticky = cacheTelemetry.stickyContext(turn.gateway, turn.bookId, turn.sessionId, resolved.promptVersion, resolved.layoutMode)
        val wireReq = turn.request(resolved.systemPrompt, turns, resolved.layoutMode, sticky)
        val preflight = preflightFor(turn, handle)
        verifyGateway(turn.gateway)
        memory?.verifyDispatch(progress.row, requireNotNull(ticket))
        val done = handle.read { readNarration(turn, wireReq, preflight, progress, emit) }
        val cancelled = handle.seal()
        if (cancelled) progress.flush() else progress.complete()
        val usage = done?.usage
        val body = progress.outputBody
        val missingProgress = body.isBlank() || (recovery != null && !progress.hasNewNonBlankOutput)
        if (missingProgress) {
            if (cancelled) {
                progress.interrupt("直连生成已中止")
                if (recovery == null) deleteInterruptedDraft(turn.gateway, turn.bookId, turn.sessionId, turn.requestId)
                return ChatStreamEvent.Cancelled(turn.sessionId, "")
            }
            failTurn("中转站返回空正文")
        }
        val index = (turn.all.maxOfOrNull { it.orderIndex } ?: -1) + if (draft.newUser) 2 else 1
        val assistant = node(turn, index, draft.user.msgId, "assistant", body, draft.user.turnId, usage = usage)
            .copy(msgId = progress.row.preallocAssistantMsgId, isOoc = draft.user.isOoc)
        val additions = if (draft.newUser) listOf(draft.user, assistant) else listOf(assistant)
        val session = advanced(turn, additions, if (draft.user.isOoc) turn.session.turns else turnNumber)
        val radar = when {
            draft.user.isOoc -> null
            promptReplay == null && resolved.injectedLoreIds.isEmpty() -> null
            promptReplay == null -> legacyHits + resolved.injectedLoreIds.associateWith { turnNumber }
            else -> resolved.effectiveLastHits + resolved.injectedLoreIds.associateWith { turnNumber }
        }
        val variants = StandaloneSessionTreeLogic.projectMessagesWithVariants(
            turn.all + additions, listOf(assistant), json,
        ).single().variants
        verifyGateway(turn.gateway)
        val now = clock()
        val radarState = radar?.let {
            LocalStateEntity("vault.lore." + turn.bookId + "." + turn.sessionId, json.encodeToString(it), now)
        }
        memory?.verifyDispatch(progress.row, requireNotNull(ticket))
        val committed = StandaloneTurnErrorLogic.commitDraftWithReplay(
            drafts, promptReplay, txRunner, progress.row, turn.session, session, additions, radarState,
            resolved, draft.user.msgId, assistant.msgId, draft.user.isOoc, json, now,
        )
        if (!committed) failTurn("草稿提交冲突")
        if (!cancelled && !draft.user.isOoc) memory?.schedule(turn.gateway, turn.bookId, turn.sessionId, turn.model)
        recordDiagnostics(preflight, usage, session.headMsgId.takeIf { done != null && !cancelled })
        return if (cancelled) ChatStreamEvent.Cancelled(turn.sessionId, body) else ChatStreamEvent.Done(turn.sessionId,
            "", assistant.msgId, body, turn.model, clock() - turn.start, usage, mode = turn.mode, activeVariantId = assistant.msgId,
            variantCount = variants.size, variants = variants)
    }

    fun preflightFor(
        turn: StandaloneTurnContext, handle: StandaloneTurnHandle, compareAgainstStory: Boolean = true,
    ) = cacheTelemetry.preparePreflight(
        turn.gateway, turn.bookId, turn.sessionId, handle.project, turn.requestId, turn.session.headMsgId, compareAgainstStory,
    )

    fun recordDiagnostics(handle: PromptCacheTelemetry.PreflightHandle, usage: TokenUsage?, committedHead: String?,
        preserveStoryBaseline: Boolean = false) =
        StandaloneTurnErrorLogic.recordDiagnostics(cacheTelemetry, handle, usage, committedHead, preserveStoryBaseline)

    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun readNarration(
        turn: StandaloneTurnContext,
        request: DirectRelayRequest,
        observer: DirectRelayAttemptObserver,
        progress: DraftProgressWriter,
        emit: suspend (ChatStreamEvent) -> Unit,
    ): DirectRelayEvent.Done = coroutineScope {
        ensureNoCredential(turn, listOf(request.systemPrompt) + request.turns.map { it.content })
        val incoming = relayClient.streamChat(request, turn.credential.apiKey, observer)
            .catch { error ->
                val interrupted = StandaloneTurnErrorLogic.toInterruptedEvent(error, turn.credential.apiKey)
                    ?: throw error
                this.emit(interrupted)
            }.produceIn(this)
        try {
            var done: DirectRelayEvent.Done? = null
            while (done == null) {
                select<Unit> {
                    incoming.onReceiveCatching { result ->
                        val event = result.getOrThrow()
                        when (event) {
                            DirectRelayEvent.Thinking -> emit(ChatStreamEvent.Status("thinking", "正在思考…"))
                            is DirectRelayEvent.Delta -> progress.append(event.text)
                            is DirectRelayEvent.Done -> done = event
                            is DirectRelayEvent.Interrupted ->
                                throw DirectRelayFailureException(event.category, event.httpStatus, event.reason)
                        }
                    }
                    if (progress.flushable) onTimeout(progress.waitMs) { progress.flush() }
                }
            }
            requireNotNull(done)
        } finally { incoming.cancel() }
    }

    fun ensureNoCredential(turn: StandaloneTurnContext, texts: List<String>) {
        if ((texts + listOf(turn.model, turn.requestId)).any { it.contains(turn.credential.apiKey) }) failTurn("响应包含敏感凭据")
    }

    fun advanced(turn: StandaloneTurnContext, nodes: List<VaultMessageEntity>, turns: Int) = turn.session.copy(
        headMsgId = nodes.last().msgId, turns = turns, messageCount = turn.all.size + nodes.size,
        updatedAtMs = clock(), model = turn.model)
}
