package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.vault.VaultDeleteImagesResult
import com.ye.zhijiantheater.data.vault.VaultImageTarget
import com.ye.zhijiantheater.data.vault.VaultImportedImageResult
import com.ye.zhijiantheater.data.vault.WorkspaceVaultPort
import com.ye.zhijiantheater.data.workspace.WorkspaceHolder
import java.io.File
import java.io.InputStream

internal class LocalVaultTheaterBackend(
    private val vault: WorkspaceVaultPort?,
    private val workspaceHolder: WorkspaceHolder,
) : TheaterBackend {
    private val localVault get() = requireNotNull(vault) { "无法打开本机金库" }

    override suspend fun readCachedBootstrap(): BootstrapResponse? =
        localVault.readOfflineBootstrap(workspaceHolder.current.value)

    override suspend fun loadBootstrap(
        refreshModels: Boolean,
        mdnsUrl: String?,
        afterWrite: suspend () -> Unit,
    ): RepoResult<BootstrapResponse> =
        RepoResult(readCachedBootstrap() ?: BootstrapResponse(ok = true), RepoSource.Vault)

    override suspend fun loadTheater(
        projectId: String, sessionId: String?, source: String?, limit: Int,
    ): RepoResult<TheaterResponse> {
        val theater = localVault.readStandaloneTheater(projectId, sessionId, source, limit)
        return RepoResult(requireNotNull(theater) { "本机找不到这一章" }, RepoSource.Vault)
    }

    override suspend fun loadLoreEntryDetail(projectId: String, entryId: String): RepoResult<LoreEntryDetailResponse> {
        val entry = localVault.readOfflineLoreEntry(projectId, entryId)
        return RepoResult(requireNotNull(entry) { "本机没有这条设定" }, RepoSource.Vault)
    }

    override suspend fun loadUsageLedger(projectId: String, sessionId: String): UsageLedgerResponse =
        localVault.readLocalUsageLedger(projectId, sessionId)

    override suspend fun upsertRelay(
        id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String,
        temperature: Double?, maxTokens: Int?, enabled: Boolean, systemPromptMode: String,
    ): RelayUpsertResponse {
        val saved = localVault.upsertLocalRelay(
            id, name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort,
            temperature, maxTokens, enabled, systemPromptMode,
        )
        return RelayUpsertResponse(true, saved, localVault.listLocalRelays())
    }

    private suspend fun localRelayResponse(profile: RelayProfile?) =
        RelayUpsertResponse(profile != null, profile, localVault.listLocalRelays())

    override suspend fun patchRelayEffort(id: String, reasoningEffort: String): RelayUpsertResponse =
        localRelayResponse(localVault.patchLocalRelay(id, reasoningEffort = reasoningEffort))

    override suspend fun patchRelayProtocol(id: String, protocol: String): RelayUpsertResponse =
        localRelayResponse(localVault.patchLocalRelay(id, protocol = protocol))

    override suspend fun patchRelaySystemPromptMode(id: String, systemPromptMode: String): RelayUpsertResponse =
        localRelayResponse(localVault.patchLocalRelay(id, systemPromptMode = systemPromptMode))

    override suspend fun deleteRelay(id: String): RelayListResponse {
        localVault.deleteLocalRelay(id)
        return RelayListResponse(true, localVault.listLocalRelays())
    }

    override suspend fun testRelay(id: String?, protocol: String, baseUrl: String, apiKey: String?): RelayTestResponse {
        val result = if (!id.isNullOrBlank() && apiKey.isNullOrBlank()) {
            val stored = localVault.listLocalRelays().firstOrNull { it.id == id }
            require(stored?.baseUrl == baseUrl && stored.protocol == protocol) { "测试新的接口设置时请重新输入密钥" }
            localVault.testLocalRelay(id)
        } else localVault.testAdhocRelay(protocol, baseUrl, apiKey.orEmpty())
        val note = when {
            !result.ok || result.filteredOutCount <= 0 -> ""
            result.models.isEmpty() ->
                "测速 ${result.latencyMs}ms · 已过滤 ${result.filteredOutCount} 个非对话/不可用模型，请在下方手填模型 ID"
            else ->
                "测速 ${result.latencyMs}ms · 已拉取 ${result.models.size} 个可用模型（已过滤 ${result.filteredOutCount} 个不可用模型）"
        }
        return RelayTestResponse(
            result.ok, result.latencyMs, result.models, result.models.size,
            note = note, error = result.errorMessage,
        )
    }

    override suspend fun updateTheaterPref(projectId: String, change: TheaterPrefChange): GenericOkResponse =
        localVault.updateLocalTheaterPref(projectId, change)

    override suspend fun updateRoleAvatar(projectId: String, filename: String, isHeroine: Boolean): GenericOkResponse {
        val result = localVault.setLocalRoleAvatar(projectId, filename, isHeroine)
        return GenericOkResponse(result.ok, result.error)
    }

    override suspend fun updateHighlight(projectId: String, item: HighlightItem, add: Boolean): GenericOkResponse =
        localVault.updateLocalHighlight(projectId, item, add)

    override suspend fun generateScene(
        projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
        shot: SceneShot,
    ): SceneGenerateResponse =
        localVault.generateLocalScene(projectId, sessionId, msgId, regenerateOfSceneId, shot)

    override suspend fun saveImageRelay(
        baseUrl: String, apiKey: String, model: String, protocol: String,
    ): ImageRelaySaveResponse = localVault.saveLocalImageRelay(protocol, baseUrl, apiKey, model)

    override suspend fun deleteScene(projectId: String, sceneId: String): GenericOkResponse =
        deleteImage(projectId, VaultImageTarget(sceneId = sceneId))

    override suspend fun deleteGallery(projectId: String, filename: String): GenericOkResponse =
        deleteImage(projectId, VaultImageTarget(fileParam = filename))

    private suspend fun deleteImage(projectId: String, target: VaultImageTarget): GenericOkResponse {
        val result = deleteLocalGalleryImages(projectId, listOf(target))
        return GenericOkResponse(result.ok, result.error)
    }

    override suspend fun renameImage(
        projectId: String, fileParam: String?, sceneId: String?, newLabel: String,
    ): GenericOkResponse {
        val target = sceneId?.takeIf(String::isNotBlank)?.let { "scene:$it" } ?: fileParam.orEmpty()
        return localVault.renameLocalGalleryImage(projectId, target, newLabel)
    }

    suspend fun importLocalGalleryImage(
        projectId: String,
        openStream: () -> InputStream,
        label: String,
        stagingDir: File,
    ): VaultImportedImageResult = localVault.importLocalGalleryImage(projectId, openStream, label, stagingDir)

    suspend fun deleteLocalGalleryImages(projectId: String, targets: List<VaultImageTarget>): VaultDeleteImagesResult =
        localVault.deleteLocalGalleryImages(projectId, targets)
}
