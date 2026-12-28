package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.TheaterCacheLogic.stateKey
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.network.GatewayHttpException
import com.ye.zhijiantheater.data.vault.VaultReadModelMapper
import com.ye.zhijiantheater.data.vault.WorkspaceVaultPort
import com.ye.zhijiantheater.data.workspace.Workspace
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonPrimitive

internal class MacTheaterBackend(
    private val gateway: MacGatewayPort,
    private val cache: TheaterCacheStore,
    private val vault: WorkspaceVaultPort?,
    // Cache guards follow workspace changes. Persona lookup always uses the paired Mac.
    private val gatewayId: suspend () -> String,
    private val macGatewayId: suspend () -> String,
    private val persona: MacPersonaHooks,
) : TheaterBackend {
    var lastMdnsUrl: String? = null
        set(value) {
            field = value
            gateway.lastMdnsUrl = value
        }

    private suspend fun ensureSameGateway(expected: String) {
        if (gatewayId() != expected) throw GatewaySwitchedException()
    }

    private fun macWorkspace(owner: String): Workspace.Mac {
        if (Workspace.isLocalOwnerKey(owner)) throw GatewaySwitchedException()
        return Workspace.Mac(owner)
    }

    override suspend fun readCachedBootstrap(): BootstrapResponse? =
        cache.read("bootstrap", BootstrapResponse.serializer(), gatewayId())?.takeIf { it.ok }
            ?: vault?.readOfflineBootstrap(macWorkspace(gatewayId()))

    override suspend fun loadBootstrap(
        refreshModels: Boolean,
        mdnsUrl: String?,
        afterWrite: suspend () -> Unit,
    ): RepoResult<BootstrapResponse> {
        if (mdnsUrl != null) lastMdnsUrl = mdnsUrl
        gateway.migrateLegacyIdentity()
        return cachedResult(
            "bootstrap", BootstrapResponse.serializer(), { it.ok },
            afterWrite = afterWrite,
            afterCache = { vault?.readOfflineBootstrap(macWorkspace(it)) },
        ) {
            gateway.resolveConnection(lastMdnsUrl)
            gateway.bootstrap(refreshModels)
        }
    }

    override suspend fun loadTheater(
        projectId: String, sessionId: String?, source: String?, limit: Int,
    ): RepoResult<TheaterResponse> {
        val gw = gatewayId()
        val response = try {
            gateway.theater(projectId, sessionId, source, limit).also {
                if (!it.ok) throw GatewayHttpException(it.error ?: "载入剧场失败")
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (error: Exception) {
            if (!TheaterCacheLogic.isOfflineFailure(error)) throw error
            ensureSameGateway(gw)
            val offline = coroutineScope {
                val cached = async { cache.readTheater(projectId, sessionId, source, gw) }
                val stored = vault?.readOfflineTheater(projectId, sessionId, source, limit)
                VaultReadModelMapper.pickFresherOfflineTheater(cached.await(), stored, limit)
            }
            ensureSameGateway(gw)
            return offline?.copy(offlineError = error.message) ?: throw error
        }
        ensureSameGateway(gw)
        cache.writeTheater(response, gw)
        return RepoResult(persona.applyToTheater(gw, projectId, response))
    }

    override suspend fun loadLoreEntryDetail(projectId: String, entryId: String): RepoResult<LoreEntryDetailResponse> =
        cachedResult(
            stateKey("lore", projectId, entryId),
            LoreEntryDetailResponse.serializer(),
            { it.ok && it.projectId == projectId && it.id == entryId },
            beforeCache = { vault?.readOfflineLoreEntry(projectId, entryId) },
        ) { gateway.getLoreEntry(projectId, entryId) }

    override suspend fun loadUsageLedger(projectId: String, sessionId: String): UsageLedgerResponse =
        cachedResult(stateKey("ledger", projectId, sessionId), UsageLedgerResponse.serializer(), { it.ok }) {
            gateway.usageLedger(projectId, sessionId)
        }.data

    suspend fun loadRelays(): RelayListResponse =
        cachedResult("relays", RelayListResponse.serializer(), { it.ok }) { gateway.relays() }.data

    suspend fun loadQuota(force: Boolean): RepoResult<QuotaResponse> {
        val result = cachedResult("quota", QuotaResponse.serializer(), { it.ok }) { gateway.quota(force) }
        return if (result.fromCache) result.copy(data = result.data.copy(stale = true)) else result
    }

    private suspend fun <T> cachedResult(
        key: String,
        serializer: KSerializer<T>,
        valid: (T) -> Boolean,
        afterWrite: suspend () -> Unit = {},
        beforeCache: suspend () -> T? = { null },
        afterCache: suspend (String) -> T? = { null },
        load: suspend () -> T,
    ): RepoResult<T> {
        val gw = gatewayId()
        return cache.load(
            key, serializer, valid, gw,
            beforeFallback = { ensureSameGateway(gw) },
            afterWrite = afterWrite,
            beforeCache = beforeCache,
            afterCache = { afterCache(gw) },
        ) {
            load().also { ensureSameGateway(gw) }
        }
    }

    override suspend fun upsertRelay(
        id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String,
        temperature: Double?, maxTokens: Int?, enabled: Boolean, systemPromptMode: String,
    ): RelayUpsertResponse = gateway.upsertRelay(
        id, name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort,
        temperature, maxTokens, enabled, systemPromptMode,
    )

    override suspend fun patchRelayEffort(id: String, reasoningEffort: String): RelayUpsertResponse =
        gateway.patchRelayEffort(id, reasoningEffort)

    override suspend fun patchRelayProtocol(id: String, protocol: String): RelayUpsertResponse =
        gateway.patchRelayProtocol(id, protocol)

    override suspend fun patchRelaySystemPromptMode(id: String, systemPromptMode: String): RelayUpsertResponse =
        gateway.patchRelaySystemPromptMode(id, systemPromptMode)

    override suspend fun deleteRelay(id: String): RelayListResponse = gateway.deleteRelay(id)

    override suspend fun testRelay(id: String?, protocol: String, baseUrl: String, apiKey: String?): RelayTestResponse =
        gateway.testRelay(id, protocol, baseUrl, apiKey)

    fun streamChat(
        projectId: String, sessionId: String?, message: String, model: String?,
        requestId: String?, directorNotes: List<String>,
        mode: String, targetMsgId: String?, targetUserMsgId: String?,
    ): Flow<ChatStreamEvent> = persona.streamWithPersona(macGatewayId, projectId) { payload ->
        gateway.streamChat(
            projectId, sessionId, message, model, requestId, directorNotes, mode, targetMsgId, targetUserMsgId, payload,
        )
    }

    override suspend fun updateTheaterPref(projectId: String, change: TheaterPrefChange): GenericOkResponse =
        gateway.updatePrefs(projectId, change.toWirePatch())

    override suspend fun updateRoleAvatar(projectId: String, filename: String, isHeroine: Boolean): GenericOkResponse {
        val key = if (isHeroine) "heroineAvatar" else "playerAvatar"
        return gateway.updatePrefs(projectId, mapOf(key to JsonPrimitive(filename)))
    }

    override suspend fun updateHighlight(projectId: String, item: HighlightItem, add: Boolean): GenericOkResponse {
        val patch = if (add) {
            mapOf("addHighlight" to gateway.json.encodeToJsonElement(HighlightItem.serializer(), item))
        } else {
            mapOf("removeHighlightId" to JsonPrimitive(item.id))
        }
        return gateway.updatePrefs(projectId, patch)
    }

    override suspend fun generateScene(
        projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
        shot: SceneShot,
    ): SceneGenerateResponse =
        gateway.generateScene(projectId, sessionId, msgId, regenerateOfSceneId, shot)

    override suspend fun deleteScene(projectId: String, sceneId: String): GenericOkResponse =
        gateway.deleteScene(projectId, sceneId)

    override suspend fun saveImageRelay(
        baseUrl: String, apiKey: String, model: String, protocol: String,
    ): ImageRelaySaveResponse = gateway.saveImageRelay(baseUrl, apiKey, model)

    override suspend fun deleteGallery(projectId: String, filename: String): GenericOkResponse =
        gateway.deleteGallery(projectId, filename)

    override suspend fun renameImage(
        projectId: String, fileParam: String?, sceneId: String?, newLabel: String,
    ): GenericOkResponse {
        return if (!sceneId.isNullOrBlank()) {
            val res = gateway.renameScene(projectId, sceneId, newLabel)
            GenericOkResponse(res.ok, res.error)
        } else {
            gateway.renameGalleryLabel(projectId, fileParam.orEmpty(), newLabel)
        }
    }
}
