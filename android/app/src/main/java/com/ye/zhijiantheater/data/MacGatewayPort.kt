package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.network.GatewayClient
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

internal interface MacGatewayPort {
    val json: Json
    var lastMdnsUrl: String?
    suspend fun migrateLegacyIdentity()
    suspend fun resolveConnection(mdnsUrl: String?): String
    suspend fun bootstrap(refreshModels: Boolean): BootstrapResponse
    suspend fun theater(projectId: String, sessionId: String?, source: String?, limit: Int): TheaterResponse
    suspend fun getLoreEntry(projectId: String, entryId: String): LoreEntryDetailResponse
    suspend fun usageLedger(projectId: String, sessionId: String): UsageLedgerResponse
    suspend fun relays(): RelayListResponse
    suspend fun quota(force: Boolean): QuotaResponse

    suspend fun upsertRelay(
        id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String,
        temperature: Double?, maxTokens: Int?, enabled: Boolean, systemPromptMode: String,
    ): RelayUpsertResponse

    suspend fun patchRelayEffort(id: String, reasoningEffort: String): RelayUpsertResponse
    suspend fun patchRelayProtocol(id: String, protocol: String): RelayUpsertResponse
    suspend fun patchRelaySystemPromptMode(id: String, systemPromptMode: String): RelayUpsertResponse
    suspend fun deleteRelay(id: String): RelayListResponse
    suspend fun testRelay(id: String?, protocol: String, baseUrl: String, apiKey: String?): RelayTestResponse

    fun streamChat(
        projectId: String, sessionId: String?, message: String, model: String?,
        requestId: String?, directorNotes: List<String>, mode: String,
        targetMsgId: String?, targetUserMsgId: String?, playerPersona: JsonObject?,
    ): Flow<ChatStreamEvent>

    suspend fun updatePrefs(projectId: String, patch: Map<String, JsonElement>): GenericOkResponse
    suspend fun generateScene(
        projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
        shot: SceneShot,
    ): SceneGenerateResponse

    suspend fun deleteScene(projectId: String, sceneId: String): GenericOkResponse
    suspend fun saveImageRelay(baseUrl: String, apiKey: String, model: String): ImageRelaySaveResponse
    suspend fun deleteGallery(projectId: String, filename: String): GenericOkResponse
    suspend fun renameScene(projectId: String, sceneId: String, caption: String): SceneGenerateResponse
    suspend fun renameGalleryLabel(projectId: String, filename: String, label: String): GenericOkResponse
}

internal class GatewayClientMacPort(private val gateway: GatewayClient) : MacGatewayPort {
    override val json get() = gateway.json
    override var lastMdnsUrl: String? by gateway::lastMdnsUrl

    override suspend fun migrateLegacyIdentity() = gateway.migrateLegacyIdentity()
    override suspend fun resolveConnection(mdnsUrl: String?) = gateway.resolveConnection(mdnsUrl)
    override suspend fun bootstrap(refreshModels: Boolean) = gateway.bootstrap(refreshModels)
    override suspend fun theater(projectId: String, sessionId: String?, source: String?, limit: Int) =
        gateway.theater(projectId, sessionId, source, limit)
    override suspend fun getLoreEntry(projectId: String, entryId: String) = gateway.getLoreEntry(projectId, entryId)
    override suspend fun usageLedger(projectId: String, sessionId: String) = gateway.usageLedger(projectId, sessionId)
    override suspend fun relays() = gateway.relays()
    override suspend fun quota(force: Boolean) = gateway.quota(force)

    override suspend fun upsertRelay(
        id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String,
        temperature: Double?, maxTokens: Int?, enabled: Boolean, systemPromptMode: String,
    ) = gateway.upsertRelay(
        id, name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort,
        temperature, maxTokens, enabled, systemPromptMode,
    )

    override suspend fun patchRelayEffort(id: String, reasoningEffort: String) =
        gateway.patchRelayEffort(id, reasoningEffort)
    override suspend fun patchRelayProtocol(id: String, protocol: String) = gateway.patchRelayProtocol(id, protocol)
    override suspend fun patchRelaySystemPromptMode(id: String, systemPromptMode: String) =
        gateway.patchRelaySystemPromptMode(id, systemPromptMode)
    override suspend fun deleteRelay(id: String) = gateway.deleteRelay(id)
    override suspend fun testRelay(id: String?, protocol: String, baseUrl: String, apiKey: String?) =
        gateway.testRelay(id, protocol, baseUrl, apiKey)

    override fun streamChat(
        projectId: String, sessionId: String?, message: String, model: String?,
        requestId: String?, directorNotes: List<String>, mode: String,
        targetMsgId: String?, targetUserMsgId: String?, playerPersona: JsonObject?,
    ) = gateway.streamChat(
        projectId, sessionId, message, model, requestId, directorNotes, mode,
        targetMsgId, targetUserMsgId, playerPersona,
    )

    override suspend fun updatePrefs(projectId: String, patch: Map<String, JsonElement>) = gateway.updatePrefs(projectId, patch)

    override suspend fun generateScene(
        projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
        shot: SceneShot,
    ) = gateway.generateScene(projectId, sessionId, msgId, regenerateOfSceneId, shot)

    override suspend fun deleteScene(projectId: String, sceneId: String) = gateway.deleteScene(projectId, sceneId)
    override suspend fun saveImageRelay(baseUrl: String, apiKey: String, model: String) =
        gateway.saveImageRelay(baseUrl, apiKey, model)
    override suspend fun deleteGallery(projectId: String, filename: String) = gateway.deleteGallery(projectId, filename)
    override suspend fun renameScene(projectId: String, sceneId: String, caption: String) =
        gateway.renameScene(projectId, sceneId, caption)
    override suspend fun renameGalleryLabel(projectId: String, filename: String, label: String) =
        gateway.renameGalleryLabel(projectId, filename, label)
}
