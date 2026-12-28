package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.model.SceneShot

import androidx.room.withTransaction
import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.relay.*
import com.ye.zhijiantheater.data.workspace.Workspace
import java.io.File
import java.io.InputStream
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json

class VaultRepository(
    private val dao: VaultDao,
    private val blobs: VaultBlobStore,
    private val credentials: VaultRelayCredentialStore,
    private val engine: VaultSyncEngine,
    private val json: Json,
    private val currentGateway: () -> String,
    private val extras: VaultRepositoryExtras = VaultRepositoryExtras(),
) : WorkspaceVaultPort, MacVaultSyncPort, RelayCacheDiagnosticsPort {
    private val db = extras.db
    private val mutationLock = extras.mutationLock ?: engine.mutationLock
    private val components = VaultRepositoryComponents(
        extras, blobs, credentials, json, mutationLock, ::activeOwner, ::invalidateImageIndex,
    )
    private val relays = VaultRelayManager(credentials, ::activeOwner, currentGateway) { components.relayClient }
    private val images = components.images
    private val txRunner = db?.let { d ->
        VaultTransactionRunner { block -> d.withTransaction { block() } }
    } ?: VaultTransactionRunner.DIRECT
    private val syncOps = VaultSyncStoreOps(dao, txRunner, json)
    private val bookMutations = VaultBookMutationOps(dao, txRunner, json)

    val backupManager get() = components.backupManager
    val characterCardImporter get() = components.characterCardImporter
    val cardForgeEngine get() = components.cardForgeEngine
    val playerPersonaStore get() = components.playerPersonaStore
    val playerPersonaEngine get() = components.playerPersonaEngine
    val galleryStore get() = components.galleryStore
    private val usagePricingStore by lazy { db?.let { LocalUsagePricingStore(it, json) } }

    @Synchronized
    fun invalidateImageIndex() {
        index = null
    }

    suspend fun deleteBook(projectId: String): Boolean {
        val database = requireNotNull(db)
        val owner = activeOwner()
        return mutationLock.withBlobMutation {
            deleteOwnedVaultBook(database, owner, projectId).also { deleted ->
                if (deleted) invalidateImageIndex()
            }
        }
    }

    suspend fun findActiveDraft(projectId: String, sessionId: String) = localEngine().findActiveDraft(projectId, sessionId)
    suspend fun recoverInterruptedDrafts(ownerKey: String) = localEngine().recoverInterruptedDrafts(ownerKey)
    fun continueInterruptedDraft(projectId: String, sessionId: String, requestId: String, modelOverride: String? = null) =
        localEngine().continueInterruptedDraft(projectId, sessionId, requestId, modelOverride)
    fun retryInterruptedDraft(projectId: String, sessionId: String, requestId: String, modelOverride: String? = null) =
        localEngine().retryInterruptedDraft(projectId, sessionId, requestId, modelOverride)
    suspend fun dismissInterruptedDraft(projectId: String, sessionId: String, requestId: String) =
        localEngine().dismissInterruptedDraft(projectId, sessionId, requestId)

    override suspend fun ensureProloguesSeeded() = requireNotNull(extras.prologueSeeder).ensureSeeded(activeOwner())
    override suspend fun prologueStatus(projectId: String, sessionId: String, hasUsableModel: Boolean) =
        extras.prologueEngine?.status(activeOwner(), projectId, sessionId, hasUsableModel)
    override fun playPrologueChoice(projectId: String, sessionId: String, choiceId: String, requestId: String) =
        requireNotNull(extras.prologueEngine).playChoice(activeOwner(), projectId, sessionId, choiceId, requestId)
    override suspend fun resetPrologueSession(projectId: String) =
        extras.prologueSeeder?.resetPrologueSession(activeOwner(), projectId) == true
    override suspend fun markPrologueHandedOff(projectId: String, sessionId: String) {
        extras.prologueEngine?.markHandedOff(activeOwner(), projectId, sessionId)
    }

    internal val gatewayId get() = currentGateway()
    override suspend fun listUsableRelays() = extras.standalone?.listUsableRelays().orEmpty()
    override suspend fun hasUsableRelays() = extras.standalone?.hasUsableRelays() == true
    override suspend fun readStandaloneTheater(projectId: String, sessionId: String?, source: String?, limit: Int): TheaterResponse? {
        val theater = extras.standalone?.readStandaloneTheater(projectId, sessionId, source, limit) ?: return null
        val imgRelay = images.safeLocalImageRelayStatus(currentGateway(), theater.imageRelay)
        return theater.copy(imageRelay = imgRelay)
    }
    private fun localEngine() = requireNotNull(extras.standalone) { "本地续写引擎尚未配置" }
    override suspend fun createLocalSession(projectId: String, title: String, model: String, recapText: String) =
        localEngine().createLocalSession(projectId, title, model, recapText)
    override suspend fun updateLocalSession(projectId: String, sessionId: String, title: String?, archived: Boolean?, model: String?) =
        localEngine().updateLocalSession(projectId, sessionId, title, archived, model)
    override suspend fun selectLocalSwipeVariant(projectId: String, sessionId: String, msgId: String, variantId: String) =
        localEngine().selectLocalSwipeVariant(projectId, sessionId, msgId, variantId)
    override suspend fun localRequestStatus(projectId: String, sessionId: String, requestId: String) =
        localEngine().getLocalRequestStatus(projectId, sessionId, requestId)
    override fun cancelLocalStream(sessionId: String) =
        if (extras.prologueEngine?.cancel(sessionId) == true) GenericOkResponse(true) else localEngine().cancelLocalStream(sessionId)
    override fun streamLocalTurn(projectId: String, sessionId: String, message: String, model: String?, requestId: String?,
        directorNotes: List<String>, mode: String, targetMsgId: String?, targetUserMsgId: String?) =
        localEngine().streamLocalTurn(projectId, sessionId, message, model, requestId, directorNotes, mode, targetMsgId, targetUserMsgId)

    private data class ImageIndex(val gatewayId: String, val hashes: ConcurrentHashMap<Pair<String, String>, String>)
    @Volatile private var index: ImageIndex? = null
    private val syncLock = Mutex()

    override suspend fun readOfflineBootstrap(workspace: Workspace): BootstrapResponse? =
        readOfflineBootstrap(workspace.ownerKey)

    suspend fun readOfflineBootstrap(gatewayId: String): BootstrapResponse? = withContext(Dispatchers.IO) {
        val novels = dao.listOwnedNovels(gatewayId)
        if (novels.isEmpty()) return@withContext null
        val relays = if (Workspace.isLocalOwnerKey(gatewayId)) credentials.listMaskedProfiles(gatewayId) else
            dao.vaultState("vault.relays.$gatewayId")?.let { json.decodeFromString<List<RelayProfile>>(it.json) }.orEmpty()
        VaultReadModelMapper.toOfflineBootstrap(novels, novels.associate { it.bookId to dao.listSessions(it.bookId) },
            novels.associate { it.bookId to dao.listAssets(it.bookId) }, relays, gatewayId)
    }

    override suspend fun readOfflineTheater(projectId: String, sessionId: String?, source: String?, limit: Int): TheaterResponse? =
        withContext(Dispatchers.IO) {
            val owner = currentGateway()
            val novel = dao.findOwnedNovel(projectId, owner) ?: return@withContext null
            val sessions = dao.listSessions(novel.bookId)
            if (!sessionId.isNullOrBlank() && sessions.none {
                    it.sessionId == sessionId && (source.isNullOrBlank() || source == it.source)
                }) return@withContext null
            val lore = dao.listLoreEntries(novel.bookId)
            val active = VaultReadModelMapper.activeSession(sessions, sessionId, source)
            val base = VaultReadModelMapper.toOfflineTheater(novel, lore, sessions, sessionId, source,
                { dao.listMessages(novel.bookId, it) }, dao.listAssets(novel.bookId), json, limit,
                effectiveIdentity = db?.let { playerPersonaStore.effective(owner, novel) },
                mountReceiptLoader = { ids ->
                    val database = db ?: return@toOfflineTheater emptyMap()
                    if (ids.isEmpty() || active == null) return@toOfflineTheater emptyMap()
                    val projections = database.vaultPromptReplayDao().listMountProjections(
                        owner, novel.bookId, active.sessionId, ids,
                    )
                    MountReceiptLogic.build(
                        projections, lore, database.vaultEpisodeDao().list(owner, novel.bookId, active.sessionId), json,
                    )
                },
            )
            if (Workspace.isLocalOwnerKey(owner) && extras.imageRelayStore != null) {
                base.copy(imageRelay = images.safeLocalImageRelayStatus(owner, base.imageRelay))
            } else base
        }

    override suspend fun savePhoneReadingAnchor(project: String, localId: String, anchor: ReadingAnchor) =
        syncOps.savePhoneReadingAnchor(project, localId, currentGateway(), anchor)

    override suspend fun promotedSessionId(projectId: String, localId: String): String? {
        val novel = dao.findOwnedNovel(projectId, currentGateway()) ?: return null
        return syncOps.promotedSessionId(novel.bookId, localId)
    }

    override suspend fun readOfflineLoreEntry(projectId: String, entryId: String): LoreEntryDetailResponse? {
        val novel = dao.findOwnedNovel(projectId, currentGateway()) ?: return null
        return dao.findLoreEntry(novel.bookId, entryId)?.let { VaultReadModelMapper.toOfflineLoreDetail(novel, it, json) }
    }

    override suspend fun resolveLocalBlobForImagePath(urlOrPath: String): File? =
        blobs.resolveLocalImage(urlOrPath, dao, db, currentGateway, ::imageHashes)

    @Synchronized
    private fun imageHashes(gateway: String): ConcurrentHashMap<Pair<String, String>, String>? {
        if (syncLock.isLocked) return null
        val cache = index?.takeIf { it.gatewayId == gateway } ?: ImageIndex(gateway, ConcurrentHashMap()).also { index = it }
        return cache.hashes
    }

    override suspend fun getSummary(syncing: Boolean): VaultLocalSummary = withContext(Dispatchers.IO) {
        val gateway = currentGateway()
        val stats = blobs.stats()
        val books = dao.listOwnedNovels(gateway).map { syncOps.inventory(it.bookId, gateway) }
        val pending = books.filter { it.sessions.isNotEmpty() || it.chain.isNotEmpty() }.map {
            VaultPendingBook(it.novel.legacyProjectId.ifBlank { it.novel.bookId }, it.sessions.size, it.chain.size)
        }
        VaultLocalSummary(books.size, stats.fileCount, stats.totalBytes, credentials.count(gateway),
            dao.vaultState("vault.relays.$gateway")?.updatedAt ?: 0L, syncing, pending.sumOf { it.sessions },
            pending.sumOf { it.saves }, books.mapNotNull { it.fork }, pending)
    }

    private fun activeOwner(): String = currentGateway().also { require(it.isNotBlank()) { "尚未选择工作区" } }

    override suspend fun listLocalRelays() = relays.listLocalRelays()
    override suspend fun upsertLocalRelay(id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String, temperature: Double?, maxTokens: Int?,
        enabled: Boolean, systemPromptMode: String) =
        relays.upsertLocalRelay(id, name, protocol, baseUrl, apiKey, defaultModel, models,
            reasoningEffort, temperature, maxTokens, enabled, systemPromptMode)
    override suspend fun patchLocalRelay(id: String, reasoningEffort: String?, protocol: String?, systemPromptMode: String?) =
        relays.patchLocalRelay(id, reasoningEffort, protocol, systemPromptMode)
    override suspend fun deleteLocalRelay(id: String) = relays.deleteLocalRelay(id)
    override suspend fun testAdhocRelay(protocol: String, baseUrl: String, apiKey: String) =
        relays.testAdhocRelay(protocol, baseUrl, apiKey)
    override suspend fun testLocalRelay(id: String) = relays.testLocalRelay(id)

    override val cacheOwnerKey get() = relays.cacheOwnerKey
    override suspend fun readRelayCacheSnapshot(target: RelayCacheIdentity) = relays.readRelayCacheSnapshot(target)
    override suspend fun updateRelayCachePreference(
        target: RelayCacheIdentity,
        stickyRoutingPref: RelayCacheHintPref?,
        cacheControlPref: RelayCacheHintPref?,
    ) = relays.updateRelayCachePreference(target, stickyRoutingPref, cacheControlPref)
    override suspend fun probeLocalRelayCache(profile: RelayProfile, modelOverride: String?, ownerKey: String) =
        relays.probeLocalRelayCache(profile, modelOverride, ownerKey)

    override suspend fun updateLocalTheaterPref(projectId: String, change: TheaterPrefChange): GenericOkResponse {
        if (change is TheaterPrefChange.BackdropImage && db != null) {
            val res = galleryStore.setBackdrop(projectId, activeOwner(), change.filename)
            return GenericOkResponse(res.ok, res.error)
        }
        return GenericOkResponse(bookMutations.updateOwnedPref(projectId, activeOwner(), change, System.currentTimeMillis()))
    }

    override suspend fun importLocalGalleryImage(
        projectId: String,
        openStream: () -> InputStream,
        label: String,
        stagingDir: File,
    ): VaultImportedImageResult = galleryStore.importImage(projectId, activeOwner(), openStream, label, stagingDir)

    override suspend fun setLocalRoleAvatar(
        projectId: String,
        fileOrSceneRef: String,
        isHeroine: Boolean,
    ): VaultMediaUpdateResult = galleryStore.setRoleAvatar(projectId, activeOwner(), fileOrSceneRef, isHeroine)

    override suspend fun renameLocalGalleryImage(
        projectId: String,
        fileOrSceneRef: String,
        newLabel: String,
    ): GenericOkResponse {
        val ok = galleryStore.renameImage(projectId, activeOwner(), fileOrSceneRef, newLabel)
        return GenericOkResponse(ok, if (ok) null else "重命名图片失败")
    }

    override suspend fun deleteLocalGalleryImages(
        projectId: String,
        targets: List<VaultImageTarget>,
    ): VaultDeleteImagesResult = galleryStore.deleteImages(projectId, activeOwner(), targets)

    override suspend fun getLocalImageRelayStatus() = getLocalImageRelayStatusForOwner(activeOwner())
    suspend fun getLocalImageRelayStatusForOwner(ownerKey: String) = images.getLocalImageRelayStatusForOwner(ownerKey)

    override suspend fun saveLocalImageRelay(protocol: String, baseUrl: String, apiKey: String, model: String) =
        saveLocalImageRelayForOwner(activeOwner(), protocol, baseUrl, apiKey, model)
    suspend fun saveLocalImageRelayForOwner(ownerKey: String, protocol: String, baseUrl: String, apiKey: String, model: String) =
        images.saveLocalImageRelayForOwner(ownerKey, protocol, baseUrl, apiKey, model)

    override suspend fun clearLocalImageRelay() = clearLocalImageRelayForOwner(activeOwner())
    suspend fun clearLocalImageRelayForOwner(ownerKey: String) = images.clearLocalImageRelayForOwner(ownerKey)

    override suspend fun testLocalImageRelay(protocol: String, baseUrl: String, apiKey: String) =
        testLocalImageRelayForOwner(activeOwner(), protocol, baseUrl, apiKey)
    suspend fun testLocalImageRelayForOwner(ownerKey: String, protocol: String, baseUrl: String, apiKey: String) =
        images.testLocalImageRelayForOwner(ownerKey, protocol, baseUrl, apiKey)

    override suspend fun generateLocalScene(
        projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
        shot: SceneShot,
    ) = images.generateLocalScene(projectId, sessionId, msgId, regenerateOfSceneId, shot)

    override suspend fun updateLocalHighlight(projectId: String, item: HighlightItem, add: Boolean) =
        GenericOkResponse(bookMutations.updateOwnedHighlight(projectId, activeOwner(), item, add, System.currentTimeMillis()))

    suspend fun readLocalUsagePricing(): LocalUsagePricingConfig = withContext(Dispatchers.IO) {
        usagePricingStore?.read(activeOwner()) ?: LocalUsagePricingConfig()
    }

    suspend fun saveLocalUsageRate(modelKey: String?, rate: CustomUsageRate?): LocalUsagePricingConfig =
        withContext(Dispatchers.IO) {
            val store = requireNotNull(usagePricingStore) { "本机费率存储不可用" }
            store.updateRate(activeOwner(), modelKey, rate)
        }

    override suspend fun readLocalUsageLedger(projectId: String, activeSessionId: String, todayStartMs: Long): UsageLedgerResponse =
        withContext(Dispatchers.IO) {
            val owner = activeOwner()
            val rows = if (projectId.isBlank()) dao.listOwnedNovels(owner).flatMap { dao.listAssistantUsageRows(it.bookId) }
                else dao.ownedUsageRows(projectId, owner)
                ?: return@withContext UsageLedgerResponse(projectId = projectId, sessionId = activeSessionId, error = "找不到本地书目")
            val pricing = usagePricingStore?.read(owner) ?: LocalUsagePricingConfig()
            LocalUsageCostLogic.buildLedger(
                projectId,
                activeSessionId,
                rows.map { LocalUsageRow(it.model, it.usageJson, it.tsMs, it.sessionId) },
                todayStartMs,
                json,
                pricing,
            )
        }

    private fun requireCurrentMac(workspace: Workspace.Mac) {
        require(workspace.ownerKey == currentGateway().trim()) { "金库网关身份已变化" }
    }

    suspend fun exportDivergedArchive(id: String) = exportDivergedArchive(Workspace.Mac(currentGateway()), id)
    override suspend fun exportDivergedArchive(workspace: Workspace.Mac, id: String) = withContext(Dispatchers.IO) {
        requireCurrentMac(workspace)
        syncOps.forkDocument(id, workspace.ownerKey)
    }

    suspend fun refreshBook(bookId: String) = refreshBook(Workspace.Mac(currentGateway()), bookId)
    override suspend fun refreshBook(workspace: Workspace.Mac, bookId: String) = syncLock.withLock {
        requireCurrentMac(workspace)
        invalidateImageIndex()
        engine.refreshBook(bookId)
    }

    suspend fun adoptMacArchiveHead(bookId: String) = adoptMacArchiveHead(Workspace.Mac(currentGateway()), bookId)
    override suspend fun adoptMacArchiveHead(workspace: Workspace.Mac, bookId: String) = syncLock.withLock {
        requireCurrentMac(workspace)
        syncOps.adoptMacArchiveHead(bookId, workspace.ownerKey)
    }

    suspend fun syncAll(downloadAssets: Boolean = true) = syncAll(Workspace.Mac(currentGateway()), downloadAssets)
    override suspend fun syncAll(workspace: Workspace.Mac, downloadAssets: Boolean) = syncLock.withLock {
        requireCurrentMac(workspace)
        invalidateImageIndex()
        engine.syncAll(downloadAssets)
    }

    suspend fun exportRelayKeysOnce(profileIds: List<String>? = null) =
        exportRelayKeysOnce(Workspace.Mac(currentGateway()), profileIds)

    override suspend fun exportRelayKeysOnce(workspace: Workspace.Mac, profileIds: List<String>?): VaultRelayExportResult {
        requireCurrentMac(workspace)
        return engine.exportRelayKeysOnce(profileIds)
    }
}
