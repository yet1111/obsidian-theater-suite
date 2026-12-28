package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.model.*

/** Operations whose implementation depends on the active workspace. */
internal interface TheaterBackend {
    suspend fun readCachedBootstrap(): BootstrapResponse?
    suspend fun loadBootstrap(
        refreshModels: Boolean,
        mdnsUrl: String?,
        afterWrite: suspend () -> Unit,
    ): RepoResult<BootstrapResponse>

    suspend fun loadTheater(projectId: String, sessionId: String?, source: String?, limit: Int): RepoResult<TheaterResponse>
    suspend fun loadLoreEntryDetail(projectId: String, entryId: String): RepoResult<LoreEntryDetailResponse>
    suspend fun loadUsageLedger(projectId: String, sessionId: String): UsageLedgerResponse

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

    suspend fun updateTheaterPref(projectId: String, change: TheaterPrefChange): GenericOkResponse
    suspend fun updateRoleAvatar(projectId: String, filename: String, isHeroine: Boolean): GenericOkResponse
    suspend fun updateHighlight(projectId: String, item: HighlightItem, add: Boolean): GenericOkResponse

    suspend fun generateScene(
        projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
        shot: SceneShot,
    ): SceneGenerateResponse

    suspend fun deleteScene(projectId: String, sceneId: String): GenericOkResponse
    suspend fun saveImageRelay(baseUrl: String, apiKey: String, model: String, protocol: String): ImageRelaySaveResponse
    suspend fun deleteGallery(projectId: String, filename: String): GenericOkResponse
    suspend fun renameImage(projectId: String, fileParam: String?, sceneId: String?, newLabel: String): GenericOkResponse
}
