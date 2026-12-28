package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.VaultArchiveSnapshotEntity
import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.model.SyncPushTurnItem
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.relay.DirectRelayAttemptObserver
import com.ye.zhijiantheater.data.relay.DirectRelayClient
import com.ye.zhijiantheater.data.relay.DirectRelayTurn
import com.ye.zhijiantheater.data.savecore.*
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

internal class StandaloneArchiveSaver(
    private val store: StandaloneVaultStore,
    private val relayClient: DirectRelayClient,
    private val json: Json,
    private val clock: () -> Long,
    private val idGenerator: () -> String,
    private val promptResolver: StandalonePromptResolver,
    private val turnRunner: StandaloneTurnRunner,
    private val verifyGateway: (String) -> Unit,
) {
    data class SaveBase(val rev: String, val files: Map<String, String>)

    suspend fun writableBase(novel: VaultNovelEntity): SaveBase {
        val head = store.archiveHead(novel.bookId) ?: failTurn("缺少当前头存档")
        val files = head.files()
        if (novel.offlineLayout(files, store.macForkHead(novel.bookId)) == ArchiveLayout.LAYERED) {
            failTurn(LAYERED_ARCHIVE_READ_ONLY)
        }
        if (head.rev != novel.archiveRev || head.rev != SaveCore.canonicalRev(files)) failTurn("存档头修订校验失败")
        return SaveBase(head.rev, files)
    }

    private suspend fun proposal(
        turn: StandaloneTurnContext,
        head: SaveBase,
        covered: List<SaveTurnRef>,
        observer: DirectRelayAttemptObserver,
        emit: suspend (ChatStreamEvent) -> Unit,
    ): SaveApplyResult.Success {
        val files = head.files
        val archetype = BookArchetype.entries.find { it.wire == turn.novel.archetype } ?: failTurn("未知书目类型")
        val playerName = promptResolver.identity(turn.gateway, turn.novel)?.playerName ?: turn.novel.playerName
        val prompt = LocalSavePromptBuilder.buildSaveProposalPrompt(archetype, turn.requestId, head.rev, files, covered,
            playerName, turn.novel.heroineName)
        var instruction = prompt
        val saveEffort = StandaloneTurnErrorLogic.capSaveEffort(turn.credential.profile.reasoningEffort)
        val profile = turn.credential.profile
        val saveMaxTokens = if (profile.protocol.equals("anthropic", ignoreCase = true)) {
            maxOf(profile.maxTokens ?: 4096, 4096)
        } else profile.maxTokens
        repeat(2) { attempt ->
            verifyGateway(turn.gateway)
            emit(ChatStreamEvent.Status("save", if (attempt == 0) "正在生成结构化存档提案…" else "正在按校验结果修正存档提案…"))
            val request = turn.request("仅输出 SaveProposalEnvelope v1 JSON。", listOf(DirectRelayTurn("user", instruction)))
                .copy(reasoningEffortOverride = saveEffort, maxTokensOverride = saveMaxTokens)
            turnRunner.ensureNoCredential(turn, listOf(instruction))
            val result = relayClient.completeText(request, turn.credential.apiKey, observer)
            if (result.finishReason != null && result.finishReason != "stop") {
                failTurn(if (result.finishReason == "length") SaveCoreErrorCode.TRUNCATED_OUTPUT.userMessage()
                    else "中转站提前结束了存档回复，请重试")
            }
            turnRunner.ensureNoCredential(turn, listOf(result.text))
            emit(ChatStreamEvent.Status("save", "正在校验并写入故事存档…"))
            when (val applied = SaveCore.applySaveProposal(SaveApplyRequest(turn.bookId, archetype, files, covered,
                result.text, playerName, turn.novel.heroineName))) {
                is SaveApplyResult.Success -> {
                    if (applied.opId != turn.requestId) failTurn(SaveCoreErrorCode.OP_ID_CONFLICT.userMessage())
                    return applied
                }
                is SaveApplyResult.Failure -> {
                    if (attempt != 0 || applied.errorCode !in LocalSavePromptBuilder.repairable) failTurn(applied.errorCode.userMessage())
                    instruction = prompt + "\n\n" +
                        LocalSavePromptBuilder.buildRepairPrompt(result.text, applied.errorCode, applied.message)
                }
            }
        }
        failTurn("存档校验失败")
    }

    suspend fun save(
        turn: StandaloneTurnContext,
        head: SaveBase,
        handle: StandaloneTurnHandle,
        command: String,
        emit: suspend (ChatStreamEvent) -> Unit,
    ): ChatStreamEvent {
        val snapshots = store.archiveSnapshots(turn.bookId)
        if (snapshots.singleOrNull { it.isHead }?.rev != head.rev) failTurn(SaveCoreErrorCode.EXTERNAL_CONFLICT.userMessage())
        val covered = StandaloneSessionTreeLogic.findUnarchivedCoveredTurns(turn.chain, snapshots)
        if (covered.none { it.role == "user" } || covered.none { it.role == "assistant" }) {
            if (handle.seal()) return ChatStreamEvent.Cancelled(turn.sessionId, "")
            return ChatStreamEvent.Done(turn.sessionId, "", "", "没有新的剧情轮次", turn.model, 0, null, archiveUpdated = false)
        }
        emit(ChatStreamEvent.Session(turn.sessionId, "", "", turn.model, turn.requestId, mode = "normal"))
        val preflight = turnRunner.preflightFor(turn, handle, compareAgainstStory = false)
        val applied = handle.read { proposal(turn, head, covered, preflight, emit) }
        if (handle.seal() || applied == null) return ChatStreamEvent.Cancelled(turn.sessionId, "")
        turnRunner.ensureNoCredential(turn, applied.files.values + command + applied.envelopeJson)
        val now = clock()
        val novel = LocalSavePromptBuilder.applyArchiveMetaToNovel(turn.novel, applied.files, applied.newVersion, now, json)
        val snapshot = VaultArchiveSnapshotEntity(
            bookId = turn.bookId,
            rev = applied.newRev,
            isHead = true,
            version = novel.version,
            filesJson = json.encodeToString(applied.files),
            saveId = applied.saveId,
            opId = applied.opId,
            parentRev = applied.baseRev,
            coversUpToMsgId = covered.last().id,
            coveredTurnRefsJson = json.encodeToString(covered.map { it.id }),
            sourceDevice = "android",
            createdAtMs = now,
            envelopeJson = applied.envelopeJson,
            coveredTurnsJson = json.encodeToString(covered.map { SyncPushTurnItem(it.id, it.role, it.text) }),
        )
        val index = (turn.all.maxOfOrNull { it.orderIndex } ?: -1) + 1
        val turnId = "turn_" + idGenerator()
        val user = turnRunner.node(turn, index, turn.chain.last().msgId, "user", command, turnId, "save")
        val summary = "已存档 · v${novel.version}"
        val assistant = turnRunner.node(turn, index + 1, user.msgId, "assistant", summary, turnId, "save")
            .copy(saveSummary = novel.stopPoint)
        val nodes = listOf(user, assistant)
        verifyGateway(turn.gateway)
        val session = turnRunner.advanced(turn, nodes, turn.session.turns)
        if (!store.commitLocalArchiveSave(turn.bookId, applied.baseRev, novel, snapshot, session, nodes)) {
            failTurn(SaveCoreErrorCode.EXTERNAL_CONFLICT.userMessage())
        }
        turnRunner.recordDiagnostics(preflight, null, assistant.msgId, preserveStoryBaseline = true)
        return ChatStreamEvent.Done(turn.sessionId, "", assistant.msgId, summary, turn.model, clock() - turn.start,
            null, archiveUpdated = true, archiveVersion = novel.version)
    }
}
