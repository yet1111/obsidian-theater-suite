package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.backup.VaultBackupManager
import com.ye.zhijiantheater.data.cardforge.*
import com.ye.zhijiantheater.data.cardimport.CharacterCardImporter
import com.ye.zhijiantheater.data.local.OfflineDb
import com.ye.zhijiantheater.data.persona.PlayerPersonaEngine
import com.ye.zhijiantheater.data.persona.PlayerPersonaStore
import com.ye.zhijiantheater.data.prologue.LocalPrologueSeeder
import com.ye.zhijiantheater.data.prologue.ProloguePlaybackEngine
import com.ye.zhijiantheater.data.relay.DirectImageClient
import com.ye.zhijiantheater.data.relay.DirectRelayClient
import com.ye.zhijiantheater.data.workspace.Workspace
import java.io.File
import kotlinx.serialization.json.Json

data class VaultRepositoryExtras(
    val standalone: StandaloneVaultEngine? = null,
    val directRelayClient: DirectRelayClient? = null,
    val prologueSeeder: LocalPrologueSeeder? = null,
    val prologueEngine: ProloguePlaybackEngine? = null,
    val db: OfflineDb? = null,
    val workspace: (() -> Workspace)? = null,
    val mutationLock: VaultBlobMutationLock? = null,
    val backupStagingDir: File? = null,
    val imageRelayStore: VaultImageRelayStore? = null,
    val directImageClient: DirectImageClient? = null,
    val onReplaceWorkspace: (String) -> Unit = {},
)

// One set of lazy services per repository, even when the same extras are reused.
internal class VaultRepositoryComponents(
    extras: VaultRepositoryExtras,
    blobs: VaultBlobStore,
    credentials: VaultRelayCredentialStore,
    json: Json,
    mutationLock: VaultBlobMutationLock,
    activeOwner: () -> String,
    invalidateImageIndex: () -> Unit,
) {
    private val db = extras.db
    private val backupStagingDir = extras.backupStagingDir
    private val imageRelayStore = extras.imageRelayStore
    val relayClient by lazy { extras.directRelayClient ?: DirectRelayClient(json = json) }
    private val imageClient by lazy { extras.directImageClient ?: DirectImageClient(json = json) }

    val backupManager by lazy {
        val database = requireNotNull(db)
        VaultBackupManager(
            database.vaultBackupDao(), blobs, mutationLock,
            requireNotNull(backupStagingDir), invalidateImageIndex,
            personaDao = database.vaultPersonaDao(), episodeDao = database.vaultEpisodeDao(),
            coreDao = database.vaultCoreEventDao(),
            onClearOwnerReplay = { owner ->
                extras.onReplaceWorkspace(owner)
                database.vaultPromptReplayDao().deleteAllForOwner(owner)
            },
        )
    }

    val characterCardImporter by lazy {
        CharacterCardImporter(requireNotNull(db).vaultM2Dao(), blobs, mutationLock, requireNotNull(extras.workspace))
    }

    val cardForgeEngine: CardForgeEngine by lazy {
        CardForgeEngine(
            stagingRoot = requireNotNull(backupStagingDir).resolveSibling("card-forge"),
            textExecutor = forgeTextExecutor(credentials, relayClient),
            chatExecutor = forgeChatExecutor(credentials, relayClient),
            imageExecutor = forgeImageExecutor(imageRelayStore, imageClient),
            committer = ForgeCardCommitter(characterCardImporter::commit),
            onCommitted = invalidateImageIndex,
        )
    }

    val playerPersonaStore by lazy { PlayerPersonaStore(requireNotNull(db), blobs, mutationLock) }
    val playerPersonaEngine by lazy {
        PlayerPersonaEngine(forgeTextExecutor(credentials, relayClient), forgeChatExecutor(credentials, relayClient),
            forgeImageExecutor(imageRelayStore, imageClient), blobs, mutationLock,
            requireNotNull(backupStagingDir).resolveSibling("persona-art"))
    }

    val galleryStore by lazy {
        VaultGalleryStore(requireNotNull(db), blobs, mutationLock, invalidateImageIndex)
    }

    val images = VaultImageRelayManager(imageRelayStore, activeOwner, { imageClient }) {
        LocalSceneGenerator(
            db = requireNotNull(db),
            blobs = blobs,
            relayStore = requireNotNull(imageRelayStore) { "本机生图密钥存储未初始化" },
            mutationLock = mutationLock,
            json = json,
            refStagingDir = requireNotNull(backupStagingDir).resolve("scene-refs"),
            invalidateIndex = invalidateImageIndex,
            client = imageClient,
            effectiveIdentityResolver = playerPersonaStore::effective,
        )
    }
}
