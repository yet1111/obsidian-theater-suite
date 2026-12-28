package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.TheaterCacheLogic.stateKey
import com.ye.zhijiantheater.data.local.AppPreferences
import com.ye.zhijiantheater.data.local.OfflineDb
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.*
import com.ye.zhijiantheater.data.vault.*
import com.ye.zhijiantheater.data.workspace.Workspace
import com.ye.zhijiantheater.data.workspace.WorkspaceHolder
import java.io.File
import java.io.InputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.*

class TheaterRepository(
    val gateway: GatewayClient,
    private val offlineDb: OfflineDb,
    val prefs: AppPreferences,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    val vault: VaultRepository? = null,
    val workspaceHolder: WorkspaceHolder = WorkspaceHolder(Workspace.Mac("")),
) {
    private val cache = TheaterCacheStore(
        offlineDb.cacheDao(), offlineDb.localStateDao(), gateway.json, ioDispatcher,
        isLegacySealRequired = { prefs.current().legacySealRequired },
        clearLegacySealRequired = prefs::clearLegacySealRequired,
    )
    private val pairing = PairingCoordinator(gateway::probePairing, gateway::bootstrapWithCredentials) { verified, isCurrent ->
        gateway.commitPairing(verified, false, isCurrent)
    }
    private val macBackend = MacTheaterBackend(
        GatewayClientMacPort(gateway), cache, vault, ::gatewayId, ::macGatewayId, MacPersonaHooks(vault),
    )
    private val localBackend = LocalVaultTheaterBackend(vault, workspaceHolder)
    private val backend = WorkspaceBackendRouter(workspaceHolder, macBackend, localBackend)
    var lastMdnsUrl: String? by macBackend::lastMdnsUrl

    private val isLocalWorkspace get() = workspaceHolder.current.value is Workspace.Local
    private suspend fun gatewayId(): String = if (isLocalWorkspace) workspaceHolder.ownerKey() else macGatewayId()
    private suspend fun macGatewayId() = gateway.pinnedGatewayId.value.ifBlank { prefs.current().gatewayId }.trim()
    internal suspend fun claimLegacyNamespace() = cache.claimLegacyNamespace(macGatewayId())

    private suspend fun <T> readState(key: String, serializer: KSerializer<T>, fallback: T): T =
        cache.readState(key, serializer, fallback, gatewayId())

    private suspend fun <T> writeState(key: String, serializer: KSerializer<T>, value: T) =
        cache.writeState(key, serializer, value, gatewayId())

    suspend fun getNovelModel(projectId: String): String = readState(stateKey("novel_model", projectId), String.serializer(), "")
    suspend fun saveNovelModel(projectId: String, modelId: String) =
        writeState(stateKey("novel_model", projectId), String.serializer(), modelId)
    suspend fun getLastExitTime(projectId: String): Long =
        readState(stateKey("last_exit", projectId), Long.serializer(), 0L)

    suspend fun saveLastExitTime(projectId: String, tsMs: Long) =
        writeState(stateKey("last_exit", projectId), Long.serializer(), tsMs)

    suspend fun getVolumeColophons(projectId: String): List<VolumeColophonCard> =
        ColophonBuilder.newestFirst(readState(stateKey("colophons", projectId),
            ListSerializer(VolumeColophonCard.serializer()), emptyList()))

    suspend fun saveVolumeColophons(projectId: String, cards: List<VolumeColophonCard>) =
        writeState(stateKey("colophons", projectId), ListSerializer(VolumeColophonCard.serializer()),
            ColophonBuilder.newestFirst(cards))

    suspend fun getCustomActionPhrases(): List<String> =
        CustomActionPhrases.withDefaults(cache.readState(stateKey("action_phrases"), ListSerializer(String.serializer()), emptyList()))

    suspend fun saveCustomActionPhrases(phrases: List<String>) =
        cache.writeState(stateKey("action_phrases"), ListSerializer(String.serializer()), CustomActionPhrases.normalize(phrases))

    suspend fun getActiveStreamCursor(sessionId: String): ActiveStreamCursor? =
        readState(stateKey("stream_cursor", sessionId), ActiveStreamCursor.serializer().nullable, null)
    suspend fun saveActiveStreamCursor(cursor: ActiveStreamCursor) =
        writeState(stateKey("stream_cursor", cursor.sessionId), ActiveStreamCursor.serializer(), cursor)
    suspend fun clearActiveStreamCursor(sessionId: String) = cache.deleteState(stateKey("stream_cursor", sessionId), gatewayId())

    suspend fun getDraft(projectId: String): String = readState(stateKey("draft", projectId), String.serializer(), "")
    suspend fun saveDraft(projectId: String, text: String) = writeState(stateKey("draft", projectId), String.serializer(), text)
    suspend fun getReadingAnchor(projectId: String, sessionId: String): ReadingAnchor? =
        readState(stateKey("anchor", projectId, sessionId), ReadingAnchor.serializer().nullable, null)
    suspend fun saveReadingAnchor(projectId: String, sessionId: String, anchor: ReadingAnchor) {
        if (sessionId.startsWith("local_") && vault?.savePhoneReadingAnchor(projectId, sessionId, anchor) == true) return
        writeState(stateKey("anchor", projectId, sessionId), ReadingAnchor.serializer(), anchor)
    }
    suspend fun getLocalTypography(projectId: String): LocalTypographyStyle =
        readState(stateKey("typography", projectId), LocalTypographyStyle.serializer(), LocalTypographyStyle())
    suspend fun saveLocalTypography(projectId: String, style: LocalTypographyStyle) =
        writeState(stateKey("typography", projectId), LocalTypographyStyle.serializer(), style)
    suspend fun getOneShotNote(projectId: String): String = readState(stateKey("note", projectId), String.serializer(), "")
    suspend fun saveOneShotNote(projectId: String, text: String) = writeState(stateKey("note", projectId), String.serializer(), text)
    suspend fun getMemoryPins(projectId: String): List<MemoryPinItem> =
        readState(stateKey("pins", projectId), ListSerializer(MemoryPinItem.serializer()), emptyList())
    suspend fun saveMemoryPins(projectId: String, pins: List<MemoryPinItem>) =
        writeState(stateKey("pins", projectId), ListSerializer(MemoryPinItem.serializer()), pins)
    suspend fun getLocalLoreEntries(projectId: String): List<LocalLoreEntry> =
        readState(stateKey("lore_entries", projectId), ListSerializer(LocalLoreEntry.serializer()), emptyList())
    suspend fun saveLocalLoreEntries(projectId: String, entries: List<LocalLoreEntry>) =
        writeState(stateKey("lore_entries", projectId), ListSerializer(LocalLoreEntry.serializer()), entries)
    suspend fun getPendingReceipts(projectId: String): List<SendReceipt> =
        readState(stateKey("receipts", projectId), ListSerializer(StoredReceipt.serializer()), emptyList())
            .map { it.toReceipt() }
    suspend fun savePendingReceipts(projectId: String, list: List<SendReceipt>) =
        writeState(stateKey("receipts", projectId), ListSerializer(StoredReceipt.serializer()), list.map { StoredReceipt.from(it) })
    suspend fun getSendDirectorNotes(projectId: String, requestId: String): List<String> =
        readState(stateKey("send_notes", projectId, requestId), ListSerializer(String.serializer()), emptyList())
    suspend fun saveSendDirectorNotes(projectId: String, requestId: String, notes: List<String>) =
        writeState(stateKey("send_notes", projectId, requestId), ListSerializer(String.serializer()), notes)
    suspend fun getSendOptions(projectId: String, requestId: String): StreamSendOptions =
        readState(stateKey("send_options", projectId, requestId), StreamSendOptions.serializer(), StreamSendOptions())
    suspend fun saveSendOptions(projectId: String, requestId: String, options: StreamSendOptions) =
        writeState(stateKey("send_options", projectId, requestId), StreamSendOptions.serializer(), options)
    suspend fun deleteSendOptions(projectId: String, requestId: String) =
        cache.deleteState(stateKey("send_options", projectId, requestId), gatewayId())
    suspend fun deleteSendDirectorNotes(projectId: String, requestId: String) =
        cache.deleteState(stateKey("send_notes", projectId, requestId), gatewayId())

    internal suspend fun pairAndConnect(
        url: String, accessKey: String, keyFromSavedConfig: Boolean,
        switchGateway: suspend (BootstrapResponse, () -> Boolean, suspend () -> Unit) -> Unit, isCurrent: () -> Boolean,
    ): VerifiedPairing? {
        val savedId = macGatewayId()
        if (keyFromSavedConfig) GatewayIdentityLogic.requireCurrentSavedKey(prefs.current(), savedId, accessKey)
        val verified = pairing.pair(url, accessKey, savedId, keyFromSavedConfig, aroundCommit = { candidate, save ->
            val previous = macGatewayId()
            cache.claimLegacyNamespace(previous)
            val old = prefs.current()
            if (isLocalWorkspace || previous != candidate.gatewayId.trim()) switchGateway(candidate.bootstrap, isCurrent) {
                if (!isCurrent()) throw CancellationException("配对请求已过期")
                cache.commitVerifiedPairing(previous, old, candidate) { sealRequired ->
                    gateway.commitPairing(candidate, sealRequired, isCurrent)
                }
                workspaceHolder.set(Workspace.Mac(candidate.gatewayId))
            } else {
                save()
                workspaceHolder.set(Workspace.Mac(candidate.gatewayId))
            }
        }, isCurrent = isCurrent) ?: return null
        cache.write("bootstrap", BootstrapResponse.serializer(), verified.bootstrap, verified.gatewayId)
        return verified
    }

    suspend fun readCachedBootstrap(): BootstrapResponse? = backend.readCachedBootstrap()

    suspend fun loadBootstrap(
        refreshModels: Boolean = false,
        mdnsUrl: String? = null,
    ): RepoResult<BootstrapResponse> =
        backend.loadBootstrap(refreshModels, mdnsUrl, afterWrite = { cache.pruneStaleCache(gatewayId()) })

    suspend fun loadTheater(
        projectId: String, sessionId: String? = null, source: String? = null, limit: Int = 80,
    ): RepoResult<TheaterResponse> = backend.loadTheater(projectId, sessionId, source, limit)

    suspend fun loadLoreEntryDetail(projectId: String, entryId: String): RepoResult<LoreEntryDetailResponse> =
        backend.loadLoreEntryDetail(projectId, entryId)

    suspend fun loadQuota(force: Boolean = false): RepoResult<QuotaResponse> = macBackend.loadQuota(force)
    suspend fun loadRelays(): RelayListResponse = macBackend.loadRelays()
    suspend fun loadUsageLedger(projectId: String = "", sessionId: String = ""): UsageLedgerResponse =
        backend.loadUsageLedger(projectId, sessionId)
    suspend fun ccsChannels() = gateway.ccsChannels()
    suspend fun importCcsChannels(ccsRefs: List<String>) = gateway.importCcsChannels(ccsRefs)
    suspend fun deepTestRelay(id: String, modelOverride: String? = null) = gateway.deepTestRelay(id, modelOverride)
    suspend fun selectSwipeVariant(sessionId: String, msgId: String, variantId: String) =
        gateway.selectSwipeVariant(sessionId, msgId, variantId)
    fun resumeStream(taskId: String = "", sessionId: String = "", requestId: String = "", afterSeq: Int = 0) =
        gateway.resumeStream(taskId, sessionId, requestId, afterSeq)

    suspend fun upsertRelay(
        id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String,
        temperature: Double?, maxTokens: Int?, enabled: Boolean, systemPromptMode: String = "system",
    ): RelayUpsertResponse = backend.upsertRelay(
        id, name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort,
        temperature, maxTokens, enabled, systemPromptMode,
    )

    suspend fun patchRelayEffort(id: String, reasoningEffort: String): RelayUpsertResponse =
        backend.patchRelayEffort(id, reasoningEffort)
    suspend fun patchRelayProtocol(id: String, protocol: String): RelayUpsertResponse =
        backend.patchRelayProtocol(id, protocol)
    suspend fun patchRelaySystemPromptMode(id: String, systemPromptMode: String): RelayUpsertResponse =
        backend.patchRelaySystemPromptMode(id, systemPromptMode)
    suspend fun deleteRelay(id: String): RelayListResponse = backend.deleteRelay(id)
    suspend fun testRelay(id: String?, protocol: String, baseUrl: String, apiKey: String?): RelayTestResponse =
        backend.testRelay(id, protocol, baseUrl, apiKey)

    suspend fun createSession(
        projectId: String, title: String? = null,
        model: String? = null, recapText: String? = null,
    ): CreateSessionResponse = gateway.createSession(projectId, title, model, recapText)

    suspend fun updateSession(
        sessionId: String, source: String, title: String? = null,
        archived: Boolean? = null, model: String? = null,
    ): GenericOkResponse = gateway.updateSession(sessionId, source, title, archived, model)

    fun streamChat(
        projectId: String, sessionId: String?, message: String, model: String?,
        requestId: String? = null, directorNotes: List<String> = emptyList(),
        mode: String = "normal", targetMsgId: String? = null, targetUserMsgId: String? = null,
    ): Flow<ChatStreamEvent> = macBackend.streamChat(
        projectId, sessionId, message, model, requestId, directorNotes, mode, targetMsgId, targetUserMsgId,
    )

    suspend fun getRequestStatus(sessionId: String, requestId: String): RequestStatusResponse =
        gateway.getRequestStatus(sessionId, requestId)
    suspend fun cancelChat(sessionId: String): GenericOkResponse = gateway.cancelChat(sessionId)

    suspend fun updateTheaterPref(projectId: String, change: TheaterPrefChange): GenericOkResponse =
        backend.updateTheaterPref(projectId, change)
    suspend fun updateRoleAvatar(projectId: String, filename: String, isHeroine: Boolean): GenericOkResponse =
        backend.updateRoleAvatar(projectId, filename, isHeroine)
    suspend fun updateHighlight(projectId: String, item: HighlightItem, add: Boolean): GenericOkResponse =
        backend.updateHighlight(projectId, item, add)

    suspend fun suggest(
        projectId: String, sessionId: String,
        mode: String = "options", format: String = "first",
        modelTier: String = "fast", draftHint: String = "",
        avoidTexts: List<String> = emptyList(), model: String = "",
    ): SuggestResponse = gateway.suggest(projectId, sessionId, mode, format, modelTier, draftHint, avoidTexts, model)

    suspend fun rehearse(
        projectId: String, sessionId: String, draftAction: String,
        modelTier: String = "fast", model: String = "",
    ): RehearseResponse = gateway.rehearse(projectId, sessionId, draftAction, modelTier, model)

    suspend fun generateScene(
        projectId: String, sessionId: String,
        msgId: String = "", regenerateOfSceneId: String = "",
        shot: SceneShot = SceneShot(),
    ): SceneGenerateResponse =
        backend.generateScene(projectId, sessionId, msgId, regenerateOfSceneId, shot)

    suspend fun deleteScene(projectId: String, sceneId: String): GenericOkResponse = backend.deleteScene(projectId, sceneId)

    suspend fun saveImageRelay(
        baseUrl: String, apiKey: String, model: String, protocol: String = "openai_images",
    ): ImageRelaySaveResponse = backend.saveImageRelay(baseUrl, apiKey, model, protocol)

    suspend fun deleteGallery(projectId: String, filename: String): GenericOkResponse = backend.deleteGallery(projectId, filename)

    suspend fun importLocalGalleryImage(
        projectId: String, openStream: () -> InputStream, label: String, stagingDir: File,
    ): VaultImportedImageResult = localBackend.importLocalGalleryImage(projectId, openStream, label, stagingDir)

    suspend fun deleteLocalGalleryImages(projectId: String, targets: List<VaultImageTarget>): VaultDeleteImagesResult =
        localBackend.deleteLocalGalleryImages(projectId, targets)

    suspend fun importRemoteSceneImage(projectId: String, imageBase64: String, caption: String): SceneGenerateResponse =
        gateway.importSceneImage(projectId, imageBase64, caption)

    suspend fun renameImage(projectId: String, fileParam: String?, sceneId: String?, newLabel: String): GenericOkResponse =
        backend.renameImage(projectId, fileParam, sceneId, newLabel)

    suspend fun readMacClipboard(): ClipboardResponse = gateway.readMacClipboard()

    suspend fun setCaffeinate(minutes: Int): CaffeinateStatus = gateway.setCaffeinate(minutes)
}
