package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.persona.PlayerIdentityResolver
import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.network.DuplicateChatRequestException
import com.ye.zhijiantheater.data.relay.*
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.UnsupportedArchiveLayoutException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.serialization.json.Json
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class StandaloneVaultEngine(
    private val store: StandaloneVaultStore, private val credentials: VaultRelayCredentialStore,
    private val relayClient: DirectRelayClient, private val json: Json, private val currentGateway: () -> String,
    private val drafts: VaultM2Dao,
    private val clock: () -> Long = System::currentTimeMillis,
    private val idGenerator: () -> String = { UUID.randomUUID().toString().replace("-", "") },
    private val promptReplay: VaultPromptReplayDao? = null,
    private val txRunner: VaultTransactionRunner = VaultTransactionRunner.DIRECT,
    private val cacheTelemetry: PromptCacheTelemetry = PromptCacheTelemetry(),
    effectiveIdentityResolver: PlayerIdentityResolver = { _, _ -> null },
    private val memory: EpisodeMemoryEngine? = null,
    private val readLayeredArchives: Boolean = true,
    private val episodeDao: VaultEpisodeDao? = null,
) {
    private val promptResolver = StandalonePromptResolver(
        store, promptReplay, txRunner, json, effectiveIdentityResolver, memory, readLayeredArchives,
    )
    private val turnRunner = StandaloneTurnRunner(
        relayClient, json, drafts, clock, idGenerator, promptReplay, txRunner,
        cacheTelemetry, promptResolver, memory, ::verifyGateway,
    )
    private val archiveSaver = StandaloneArchiveSaver(
        store, relayClient, json, clock, idGenerator, promptResolver, turnRunner, ::verifyGateway,
    )

    private fun verifyGateway(gateway: String) {
        if (gateway.isBlank() || currentGateway() != gateway) failTurn("金库网关身份已变化")
    }

    private val startupLock = kotlinx.coroutines.sync.Mutex()
    private val recoveredOwners = mutableSetOf<String>()
    suspend fun recoverInterruptedDrafts(ownerKey: String) {
        startupLock.lock()
        try {
            if (ownerKey !in recoveredOwners) {
                drafts.markStreamingDraftsInterruptedOnStartup(ownerKey, clock())
                recoveredOwners.add(ownerKey)
            }
        } finally { startupLock.unlock() }
    }

    private val active = ConcurrentHashMap<String, StandaloneTurnHandle>()

    suspend fun listUsableRelays(): List<RelayProfile> {
        val gateway = currentGateway()
        if (gateway.isBlank()) return emptyList()
        val profiles = credentials.listMaskedProfiles(gateway)
        return if (gateway == currentGateway()) profiles.filter { it.enabled } else emptyList()
    }

    suspend fun hasUsableRelays() = listUsableRelays().isNotEmpty()

    suspend fun createLocalSession(projectId: String, title: String, model: String, recapText: String): CreateSessionResponse {
        val gateway = currentGateway()
        val novel = store.novel(projectId, gateway) ?: return CreateSessionResponse(error = "找不到本地书目")
        val seed = idGenerator()
        val hex = seed.replace("-", "").lowercase().take(12)
        val suffix = if (hex.matches(Regex("[0-9a-f]{12}"))) hex else
            UUID.nameUUIDFromBytes(seed.toByteArray(Charsets.UTF_8)).toString().replace("-", "").take(12)
        val id = "local_" + suffix
        val now = clock()
        val recap = recapText.ifBlank { novel.stopPoint }
            .takeUnless { RecapGuardLogic.isFreshStartVersion(novel.version) }.orEmpty()
        val session = VaultSessionEntity(novel.bookId, id, SessionSource.LOCAL.wire, title, model, createdAtMs = now, updatedAtMs = now,
            recapSnapshot = recap, recapVersion = novel.version, recapStoryDate = novel.storyDate)
        verifyGateway(gateway)
        store.writeSession(null, session)
        return CreateSessionResponse(true, session = UnifiedSession(id, SessionSource.LOCAL.wire, title = title, model = model,
            lastModifiedMs = now, canSend = true))
    }

    private suspend fun localSession(projectId: String, sessionId: String, gateway: String): VaultSessionEntity? =
        store.novel(projectId, gateway)?.let { store.session(it.bookId, sessionId) }
            ?.takeIf { SessionSource.fromWire(it.source) == SessionSource.LOCAL }

    suspend fun updateLocalSession(projectId: String, sessionId: String, title: String? = null, archived: Boolean? = null,
        model: String? = null): GenericOkResponse {
        val gateway = currentGateway()
        val novel = store.novel(projectId, gateway) ?: return GenericOkResponse(error = "找不到本地书目")
        verifyGateway(gateway)
        return if (store.updateLocalSessionMeta(novel.bookId, sessionId, title, archived, model, clock())) GenericOkResponse(true)
        else GenericOkResponse(error = "找不到本地会话")
    }

    suspend fun selectLocalSwipeVariant(projectId: String, sessionId: String, msgId: String, variantId: String): SwipeSelectResponse {
        val gateway = currentGateway()
        val session = localSession(projectId, sessionId, gateway) ?: return SwipeSelectResponse(error = "找不到本地会话")
        val all = store.messages(session.bookId, sessionId)
        val choice = StandaloneSessionTreeLogic.resolveVariantSwitch(all, session.headMsgId, msgId, variantId, json)
            ?: return SwipeSelectResponse(error = "当前轮次无法切换到该变体")
        val hits = promptReplay?.let {
            val chain = StandaloneSessionTreeLogic.resolveActiveChain(all, choice.target.msgId)
            val snapshots = it.listTurnSnapshots(gateway, session.bookId, sessionId)
            val window = LocalPromptCacheLogic.buildReplayWindow(chain, snapshots, json)
            if (window.hasLegacyUserPrefix) window.lastHitTurns(store.loreLastHitTurns(session.bookId, sessionId))
            else window.branchLastHitTurns
        }
        verifyGateway(gateway)
        store.writeSession(session, session.copy(headMsgId = choice.target.msgId, updatedAtMs = clock()), lastHitTurns = hits)
        return choice.response
    }
    suspend fun readStandaloneTheater(projectId: String, sessionId: String?, source: String?, limit: Int): TheaterResponse? {
        val gateway = currentGateway().takeIf { it.isNotBlank() } ?: return null
        val novel = store.novel(projectId, gateway) ?: return null
        val sessions = store.sessions(novel.bookId).sortedByDescending { it.updatedAtMs }
        val selected = VaultReadModelMapper.activeSession(sessions, sessionId, source)
        if (!sessionId.isNullOrBlank() && selected == null) return null
        val radar = selected?.takeIf { SessionSource.fromWire(it.source) == SessionSource.LOCAL }
            ?.let { store.loreLastHitTurns(novel.bookId, it.sessionId) }.orEmpty()
        val layout = if (readLayeredArchives) {
            novel.offlineLayout(store.archiveHead(novel.bookId)?.files().orEmpty(), store.macForkHead(novel.bookId))
        } else ArchiveLayout.LEGACY
        val lore = store.lore(novel.bookId)
        return VaultReadModelMapper.toOfflineTheater(novel, lore, sessions, sessionId, source,
            { store.messages(novel.bookId, it) }, store.assets(novel.bookId), json, limit, true, radar,
            promptResolver.identity(gateway, novel),
            mountReceiptLoader = { ids ->
                if (ids.isEmpty() || selected == null || promptReplay == null) {
                    emptyMap()
                } else {
                    val projections = promptReplay.listMountProjections(
                        gateway, novel.bookId, selected.sessionId, ids,
                    )
                    MountReceiptLogic.build(
                        projections, lore, episodeDao?.list(gateway, novel.bookId, selected.sessionId).orEmpty(), json,
                    )
                }
            },
        )
            .copy(offlineArchiveLayout = layout)
            .takeIf { currentGateway() == gateway }
    }

    fun cancelLocalStream(sessionId: String) = GenericOkResponse(active[sessionId]?.cancel() == true)

    suspend fun getLocalRequestStatus(projectId: String, sessionId: String, requestId: String): RequestStatusResponse {
        val owner = currentGateway()
        recoverInterruptedDrafts(owner)
        val book = store.novel(projectId, owner)
        fun isRunningHere() =
            active[sessionId]?.let { it.gateway == owner && it.requestId == requestId && it.project == projectId } == true
        suspend fun hasCompleted(bookId: String) =
            store.messages(bookId, sessionId).any { !it.tombstone && it.role == "assistant" && it.requestId == requestId }
        val status: RequestVerifyStatus = when {
            book == null -> RequestVerifyStatus.FAILED
            hasCompleted(book.bookId) -> RequestVerifyStatus.COMPLETED
            isRunningHere() -> RequestVerifyStatus.RUNNING
            drafts.findDraft(owner, book.bookId, sessionId, requestId)?.let {
                StandaloneTurnErrorLogic.settleStrandedStreamingDraft(drafts, it, clock(), ::isRunningHere)
            } == true -> RequestVerifyStatus.INTERRUPTED
            isRunningHere() -> RequestVerifyStatus.RUNNING
            hasCompleted(book.bookId) -> RequestVerifyStatus.COMPLETED
            else -> RequestVerifyStatus.FAILED
        }
        return RequestStatusResponse(ok = true, status = status.wire, sessionId = sessionId, requestId = requestId)
    }

    private suspend fun prepare(
        novel: VaultNovelEntity, sessionId: String, gateway: String, model: String?, id: String, mode: String,
        recoveryDraftModel: String? = null,
    ): StandaloneTurnContext {
        verifyGateway(gateway)
        val session = store.session(novel.bookId, sessionId)
            ?.takeIf { SessionSource.fromWire(it.source) == SessionSource.LOCAL } ?: failTurn("需要本地会话")
        val all = store.messages(novel.bookId, sessionId)
        if (all.any { !it.tombstone && it.role == "assistant" && it.requestId == id }) {
            throw DuplicateChatRequestException("ALREADY_PROCESSED", sessionId, id, "请求已处理")
        }
        val profiles = credentials.listMaskedProfiles(gateway)
        val selection = if (recoveryDraftModel != null) {
            StandaloneTurnErrorLogic.resolveRecoveryModel(model, session.model, recoveryDraftModel, profiles)
        } else {
            model?.takeIf(String::isNotBlank) ?: session.model
        }
        val (profileId, modelId) = parseRelayModelId(selection) ?: failTurn("请选择有效的中转模型")
        val profile = profiles.find { it.id == profileId && it.enabled } ?: failTurn("中转配置不可用")
        val key = credentials.decryptApiKey(profileId, gateway)?.takeIf(String::isNotBlank) ?: failTurn("中转凭据不可用")
        requireSafeRelayTarget(modelId, profile.baseUrl, key)
        if (profile !in credentials.listMaskedProfiles(gateway)) failTurn("中转配置已变化")
        verifyGateway(gateway)
        return StandaloneTurnContext(
            gateway, novel, session, all, selection, id, mode, ResolvedRelayCredential(profile, key), modelId, clock(),
        )
    }

    fun streamLocalTurn(projectId: String, sessionId: String, message: String, model: String? = null, requestId: String? = null,
        directorNotes: List<String> = emptyList(), mode: String = TurnMode.NORMAL.wire, targetMsgId: String? = null,
        targetUserMsgId: String? = null): Flow<ChatStreamEvent> =
        stream(projectId, sessionId, message, model, requestId, directorNotes, mode, targetMsgId, targetUserMsgId, null)

    fun continueInterruptedDraft(projectId: String, sessionId: String, requestId: String, modelOverride: String? = null) =
        stream(projectId, sessionId, "", modelOverride, requestId, emptyList(), "", null, null, StandaloneRecovery.CONTINUE)

    fun retryInterruptedDraft(projectId: String, sessionId: String, requestId: String, modelOverride: String? = null) =
        stream(projectId, sessionId, "", modelOverride, requestId, emptyList(), "", null, null, StandaloneRecovery.RETRY)

    suspend fun findActiveDraft(projectId: String, sessionId: String): VaultTurnDraftEntity? {
        val owner = currentGateway()
        val book = store.novel(projectId, owner) ?: return null
        recoverInterruptedDrafts(owner)
        return StandaloneTurnErrorLogic.findAndPruneActiveDraft(drafts, promptReplay, txRunner, store, owner, book.bookId, sessionId)
    }

    suspend fun dismissInterruptedDraft(projectId: String, sessionId: String, requestId: String): Boolean {
        val owner = currentGateway()
        val book = store.novel(projectId, owner) ?: return false
        recoverInterruptedDrafts(owner)
        return turnRunner.deleteInterruptedDraft(owner, book.bookId, sessionId, requestId)
    }

    private fun stream(projectId: String, sessionId: String, message: String, model: String?, requestId: String?,
        directorNotes: List<String>, mode: String, targetMsgId: String?, targetUserMsgId: String?,
        recovery: StandaloneRecovery?) = channelFlow {
        val ticket = memory?.ticket()
        val handle = StandaloneTurnHandle(projectId, currentGateway(), requestId?.takeIf(String::isNotBlank) ?: "req_" + idGenerator())
        if (active.putIfAbsent(sessionId, handle) != null) {
            send(ChatStreamEvent.Error("会话已有本地生成任务", rolledBack = true))
            return@channelFlow
        }
        try {
            verifyGateway(handle.gateway)
            val book = store.novel(projectId, handle.gateway) ?: failTurn("找不到当前网关的本地书目")
            val saveBase = if (TurnMode.fromWireOrNull(mode) == TurnMode.NORMAL && LocalSavePromptBuilder.isArchiveCommand(message)) {
                archiveSaver.writableBase(book)
            } else null
            recoverInterruptedDrafts(handle.gateway)
            val previous = recovery?.let {
                drafts.findDraft(handle.gateway, book.bookId, sessionId, handle.requestId)
                    ?.takeIf { row -> row.status == "INTERRUPTED" || row.status == "CONFLICT" } ?: failTurn("没有可恢复的草稿")
            }
            val turn = prepare(
                book, sessionId, handle.gateway, model, handle.requestId, previous?.mode ?: mode, previous?.model,
            )
            val terminal = if (saveBase != null) {
                archiveSaver.save(turn, saveBase, handle, message) { send(it) }
            } else {
                val action = suspend {
                    turnRunner.narrate(
                        turn, handle, previous?.userText ?: message, directorNotes,
                        previous?.targetMsgId ?: targetMsgId, previous?.targetUserMsgId ?: targetUserMsgId,
                        previous, recovery, ticket,
                    ) { send(it) }
                }
                memory?.foreground(SessionScopeKey(turn.gateway, turn.bookId, turn.sessionId), turn.requestId,
                    requireNotNull(ticket), action)
                    ?: action()
            }
            active.remove(sessionId, handle)
            send(terminal)
        } catch (duplicate: DuplicateChatRequestException) {
            throw duplicate
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (err: Exception) {
            val rawMsg = (err as? StandaloneTurnFailure)?.message ?: (err as? UnsupportedArchiveLayoutException)?.message
                ?: (err as? IOException)?.message
            val classified = DirectRelayErrorLogic.classify(err, rawMsg, fallback = "本地生成或提交失败")
            val row = store.novel(projectId, handle.gateway)?.let {
                drafts.findDraft(handle.gateway, it.bookId, sessionId, handle.requestId)
            }
            val interrupted = row?.status in setOf("INTERRUPTED", "CONFLICT")
            val rolledBack = row?.status != "STREAMING"
            StandaloneTurnErrorLogic.logTurnFailure(projectId, sessionId, handle.requestId, err, classified, interrupted)
            send(ChatStreamEvent.Error(classified.safeMessage, rolledBack = rolledBack, interruptedDraft = interrupted))
        } finally {
            active.remove(sessionId, handle)
        }
    }.flowOn(Dispatchers.IO)
}
