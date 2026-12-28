package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.local.OfflineDb
import com.ye.zhijiantheater.data.local.VaultDao
import com.ye.zhijiantheater.data.model.ImageRelaySaveResponse
import com.ye.zhijiantheater.data.model.ImageRelayStatus
import com.ye.zhijiantheater.data.model.SceneGenerateResponse
import com.ye.zhijiantheater.data.network.GatewayIdentityLogic
import com.ye.zhijiantheater.data.persona.PlayerPersonaImagePaths
import com.ye.zhijiantheater.data.relay.*
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.util.TheaterLog
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal class VaultImageRelayManager(
    private val imageRelayStore: VaultImageRelayStore?,
    private val activeOwner: () -> String,
    private val imageClient: () -> DirectImageClient,
    createSceneGenerator: () -> LocalSceneGenerator,
) {
    private val sceneGenerator by lazy(createSceneGenerator)

    suspend fun safeLocalImageRelayStatus(owner: String, fallback: ImageRelayStatus): ImageRelayStatus {
        val store = imageRelayStore ?: return fallback
        return try {
            store.getPublicStatus(owner)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("VaultRepository", "image_relay_status_read_failed", err)
            fallback
        }
    }

    suspend fun getLocalImageRelayStatusForOwner(ownerKey: String): ImageRelayStatus =
        safeLocalImageRelayStatus(ownerKey, ImageRelayStatus())

    suspend fun saveLocalImageRelayForOwner(
        ownerKey: String,
        protocol: String,
        baseUrl: String,
        apiKey: String,
        model: String,
    ): ImageRelaySaveResponse {
        val store = imageRelayStore ?: return ImageRelaySaveResponse(false, error = "本机生图存储未初始化")
        return try {
            val status = store.save(ownerKey, protocol, baseUrl, apiKey, model)
            ImageRelaySaveResponse(ok = true, imageRelay = status)
        } catch (err: IllegalArgumentException) {
            ImageRelaySaveResponse(ok = false, error = err.message ?: "保存生图配置失败")
        } catch (err: IOException) {
            ImageRelaySaveResponse(ok = false, error = err.message ?: "写入生图配置失败")
        }
    }

    suspend fun clearLocalImageRelayForOwner(ownerKey: String): ImageRelayStatus =
        imageRelayStore?.clear(ownerKey) ?: ImageRelayStatus()

    suspend fun testLocalImageRelayForOwner(
        ownerKey: String,
        protocol: String,
        baseUrl: String,
        apiKey: String,
    ): DirectRelayTestResult {
        val proto = LocalImageProtocol.fromWire(protocol)
        val url = DirectImageLogic.validateImageRelayUrl(baseUrl, AppEdition.requireHttpsRelay).getOrElse { err ->
            val msg = err.message ?: "请检查生图接口地址"
            return DirectRelayTestResult(false, errorMessage = msg)
        }
        val key = apiKey.trim().ifBlank {
            val saved = try {
                imageRelayStore?.resolve(ownerKey)
            } catch (err: VaultCryptoException) {
                return localDecryptionFailure()
            } catch (err: IOException) {
                return DirectRelayTestResult(false, errorMessage = "生图配置文件已损坏，请重新填写 API Key")
            }
            if (saved != null && GatewayIdentityLogic.sameOrigin(saved.baseUrl, url)) {
                saved.apiKey
            } else ""
        }
        if (key.isBlank()) {
            return DirectRelayTestResult(false, errorMessage = "请先填写 API Key")
        }
        return imageClient().probeConnection(proto, url, key)
    }

    suspend fun generateLocalScene(
        projectId: String,
        sessionId: String,
        msgId: String,
        regenerateOfSceneId: String,
        shot: SceneShot,
    ): SceneGenerateResponse = sceneGenerator.generate(
        LocalSceneGenerateParams(
            projectId = projectId,
            ownerKey = activeOwner(),
            sessionId = sessionId,
            msgId = msgId,
            regenerateOfSceneId = regenerateOfSceneId,
            style = shot.style,
            framing = shot.framing,
            aspect = shot.aspect,
            customNote = shot.customNote,
            cast = shot.cast,
        ),
    )
}

internal suspend fun VaultBlobStore.resolveLocalImage(
    urlOrPath: String,
    dao: VaultDao,
    db: OfflineDb?,
    currentGateway: () -> String,
    imageHashes: (String) -> MutableMap<Pair<String, String>, String>?,
): File? {
    fun resolve(hash: String, owner: String) = try {
        resolveBlobFile(hash)?.takeIf { currentGateway() == owner }
    } catch (invalid: VaultBlobIntegrityException) {
        null
    }

    PlayerPersonaImagePaths.parseQuery(urlOrPath)?.let { request ->
        val personas = db?.vaultPersonaDao() ?: return null
        return withContext(Dispatchers.IO) {
            val owner = currentGateway()
            val hash = PlayerPersonaImagePaths.authorizedHash(owner, request, personas::findPersona) ?: return@withContext null
            resolve(hash, owner)
        }
    }
    val key = VaultReadModelMapper.parseImageQuery(urlOrPath) ?: return null
    return withContext(Dispatchers.IO) {
        val gateway = currentGateway()
        val hashes = imageHashes(gateway)
        val hash = hashes?.get(key) ?: run {
            val novel = dao.findOwnedNovel(key.first, gateway) ?: return@withContext null
            val asset = dao.findAssetForLegacyFile(key.first, key.second)?.takeIf { it.bookId == novel.bookId }
                ?: dao.listAssets(novel.bookId).find { it.fileParam == key.second } ?: return@withContext null
            hashes?.put(key, asset.sha256)
            asset.sha256
        }
        resolve(hash, gateway)
    }
}
