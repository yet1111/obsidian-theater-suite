package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.workspace.Workspace
import com.ye.zhijiantheater.data.workspace.WorkspaceHolder

internal class WorkspaceBackendRouter(
    private val workspaceHolder: WorkspaceHolder,
    private val macBackend: TheaterBackend,
    private val localBackend: TheaterBackend,
) : TheaterBackend {
    private val current: TheaterBackend
        get() = when (workspaceHolder.current.value) {
            is Workspace.Mac -> macBackend
            is Workspace.Local -> localBackend
        }

    override suspend fun readCachedBootstrap() = current.readCachedBootstrap()

    override suspend fun loadBootstrap(refreshModels: Boolean, mdnsUrl: String?, afterWrite: suspend () -> Unit) =
        current.loadBootstrap(refreshModels, mdnsUrl, afterWrite)

    override suspend fun loadTheater(projectId: String, sessionId: String?, source: String?, limit: Int) =
        current.loadTheater(projectId, sessionId, source, limit)

    override suspend fun loadLoreEntryDetail(projectId: String, entryId: String) =
        current.loadLoreEntryDetail(projectId, entryId)

    override suspend fun loadUsageLedger(projectId: String, sessionId: String) = current.loadUsageLedger(projectId, sessionId)

    override suspend fun upsertRelay(
        id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String,
        temperature: Double?, maxTokens: Int?, enabled: Boolean, systemPromptMode: String,
    ) = current.upsertRelay(
        id, name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort,
        temperature, maxTokens, enabled, systemPromptMode,
    )

    override suspend fun patchRelayEffort(id: String, reasoningEffort: String) = current.patchRelayEffort(id, reasoningEffort)
    override suspend fun patchRelayProtocol(id: String, protocol: String) = current.patchRelayProtocol(id, protocol)
    override suspend fun patchRelaySystemPromptMode(id: String, systemPromptMode: String) =
        current.patchRelaySystemPromptMode(id, systemPromptMode)
    override suspend fun deleteRelay(id: String) = current.deleteRelay(id)
    override suspend fun testRelay(id: String?, protocol: String, baseUrl: String, apiKey: String?) =
        current.testRelay(id, protocol, baseUrl, apiKey)

    override suspend fun updateTheaterPref(projectId: String, change: TheaterPrefChange) =
        current.updateTheaterPref(projectId, change)
    override suspend fun updateRoleAvatar(projectId: String, filename: String, isHeroine: Boolean) =
        current.updateRoleAvatar(projectId, filename, isHeroine)
    override suspend fun updateHighlight(projectId: String, item: HighlightItem, add: Boolean) =
        current.updateHighlight(projectId, item, add)

    override suspend fun generateScene(
        projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
        shot: SceneShot,
    ) = current.generateScene(projectId, sessionId, msgId, regenerateOfSceneId, shot)

    override suspend fun deleteScene(projectId: String, sceneId: String) = current.deleteScene(projectId, sceneId)
    override suspend fun saveImageRelay(baseUrl: String, apiKey: String, model: String, protocol: String) =
        current.saveImageRelay(baseUrl, apiKey, model, protocol)
    override suspend fun deleteGallery(projectId: String, filename: String) = current.deleteGallery(projectId, filename)
    override suspend fun renameImage(projectId: String, fileParam: String?, sceneId: String?, newLabel: String) =
        current.renameImage(projectId, fileParam, sceneId, newLabel)
}
