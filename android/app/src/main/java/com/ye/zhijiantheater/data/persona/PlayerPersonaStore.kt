package com.ye.zhijiantheater.data.persona

import androidx.room.withTransaction
import com.ye.zhijiantheater.data.local.OfflineDb
import com.ye.zhijiantheater.data.local.VaultBookPersonaBindingEntity
import com.ye.zhijiantheater.data.local.VaultDao
import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.local.VaultPersonaDao
import com.ye.zhijiantheater.data.local.VaultPlayerPersonaEntity
import com.ye.zhijiantheater.data.vault.VaultBlobMutationLock
import com.ye.zhijiantheater.data.vault.VaultBlobStore
import com.ye.zhijiantheater.data.vault.VaultTransactionRunner
import com.ye.zhijiantheater.data.workspace.Workspace
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

typealias PlayerIdentityResolver = suspend (String, VaultNovelEntity) -> EffectivePlayerIdentity?

data class PersonaLibrary(
    val personas: List<VaultPlayerPersonaEntity>,
    val boundBookCounts: Map<String, Int>,
    val binding: VaultBookPersonaBindingEntity?,
    val effective: EffectivePlayerIdentity?,
)

class PlayerPersonaStore internal constructor(
    private val dao: VaultPersonaDao,
    private val books: VaultDao,
    private val blobs: VaultBlobStore,
    private val mutationLock: VaultBlobMutationLock,
    private val tx: VaultTransactionRunner,
) {
    constructor(db: OfflineDb, blobs: VaultBlobStore, mutationLock: VaultBlobMutationLock) : this(
        db.vaultPersonaDao(), db.vaultDao(), blobs, mutationLock, VaultTransactionRunner { block -> db.withTransaction { block() } },
    )

    suspend fun effective(owner: String, novel: VaultNovelEntity): EffectivePlayerIdentity = tx.run {
        effectiveForNovel(owner, novel, binding(owner, novel.bookId, novel.legacyProjectId))
    }

    private suspend fun binding(owner: String, bookId: String, legacyProjectId: String?): VaultBookPersonaBindingEntity? {
        val canonical = dao.binding(owner, bookId)
        val alias = bindingAlias(bookId, legacyProjectId) ?: return canonical
        return dao.binding(owner, alias)?.forCanonicalBook(bookId, canonical) ?: canonical
    }

    private suspend fun effectiveForNovel(
        owner: String, novel: VaultNovelEntity, binding: VaultBookPersonaBindingEntity?,
    ): EffectivePlayerIdentity {
        val specific = binding?.takeIf { it.mode == BookPersonaBindingMode.SPECIFIC.wire }?.let { dao.findPersona(owner, it.personaId) }
        val asset = novel.playerAvatarAssetKey.takeIf(String::isNotEmpty)?.let { key ->
            books.listAssets(novel.bookId).find { it.assetKey == key }
        }
        return PlayerPersonaPromptLogic.resolve(novel, asset, binding, specific, dao.findDefault(owner))
    }

    suspend fun library(
        owner: String,
        book: String?,
        fallbackPlayerName: String = "",
        fallbackAvatarUrl: String = "",
        fallbackAvatarFile: String = "",
    ): PersonaLibrary = tx.run {
        val novel = book?.let { books.findOwnedNovel(it.trim(), owner) }
        val resolvedBookId = resolveBindingBookId(owner, book, novel)
        val byBook = bindingsByBook(dao.bindings(owner), dao.bindingAliases(owner))
        val counts = byBook.values.filter { it.mode == BookPersonaBindingMode.SPECIFIC.wire }.groupingBy { it.personaId }.eachCount()
        val personas = dao.listPersonas(owner)
        val binding = resolvedBookId?.let(byBook::get)
        val effective = when {
            novel != null -> effectiveForNovel(owner, novel, binding)
            resolvedBookId != null -> effectiveForRemote(owner, binding, fallbackPlayerName, fallbackAvatarUrl, fallbackAvatarFile)
            else -> null
        }
        PersonaLibrary(personas, personas.associate { it.personaId to (counts[it.personaId] ?: 0) }, binding, effective)
    }

    suspend fun effectiveForMacBook(
        owner: String,
        projectId: String,
        fallbackPlayerName: String,
        fallbackAvatarUrl: String,
        fallbackAvatarFile: String,
    ): EffectivePlayerIdentity = tx.run {
        val novel = books.findOwnedNovel(projectId.trim(), owner)
        val resolvedBookId = resolveBindingBookId(owner, projectId, novel) ?: projectId.trim()
        val binding = binding(owner, resolvedBookId, novel?.legacyProjectId)
        effectiveForRemote(owner, binding, fallbackPlayerName, fallbackAvatarUrl, fallbackAvatarFile)
    }

    private suspend fun effectiveForRemote(
        owner: String,
        binding: VaultBookPersonaBindingEntity?,
        fallbackPlayerName: String,
        fallbackAvatarUrl: String,
        fallbackAvatarFile: String,
    ): EffectivePlayerIdentity {
        val specific = binding?.takeIf { it.mode == BookPersonaBindingMode.SPECIFIC.wire }
            ?.let { dao.findPersona(owner, it.personaId) }
        return PlayerPersonaPromptLogic.resolveForRemoteBook(
            fallbackPlayerName = fallbackPlayerName,
            fallbackAvatarUrl = fallbackAvatarUrl,
            fallbackAvatarFile = fallbackAvatarFile,
            binding = binding,
            specific = specific,
            default = dao.findDefault(owner),
        )
    }

    suspend fun save(
        owner: String, existingId: String?, draft: PersonaForgeResult, avatarHash: String, staged: PersonaAvatarDraft?,
        creationId: UUID = UUID.randomUUID(),
        isDefaultOverride: Boolean? = null,
    ): String = withContext(Dispatchers.IO) {
        draft.validated()
        val id = existingId ?: creationId.toString()
        mutationLock.withBlobMutation {
            val previous = tx.run {
                val old = dao.findPersona(owner, id)
                if (existingId != null) requireNotNull(old) { "面具已移除" }
                if (avatarHash.isNotEmpty() && avatarHash != old?.avatarSha256) {
                    requireNotNull(staged).publish(owner, avatarHash, blobs)
                }
                val isDefault = isDefaultOverride ?: (old?.isDefault == true)
                if (isDefault) dao.clearDefault(owner)
                val now = System.currentTimeMillis()
                dao.savePersona(VaultPlayerPersonaEntity(id, owner, draft.displayName, draft.tagline, draft.pronouns, draft.personaText,
                    avatarHash, draft.avatarPrompt, isDefault, old?.createdAtMs ?: now, now))
                old?.avatarSha256
            }
            if (!previous.isNullOrEmpty() && previous != avatarHash) prune()
        }
        id
    }

    suspend fun delete(owner: String, id: String) = withContext(Dispatchers.IO) {
        mutationLock.withBlobMutation {
            dao.deletePersona(owner, id)
            prune()
        }
    }

    private suspend fun prune() = blobs.pruneUnreferenced(books.referencedSha256s())

    suspend fun setDefault(owner: String, id: String) = dao.setDefault(owner, id)
    suspend fun clearDefault(owner: String) = dao.clearDefault(owner)

    suspend fun bind(owner: String, book: String, mode: BookPersonaBindingMode, personaId: String? = null): Unit = tx.run {
        val novel = books.findOwnedNovel(book.trim(), owner)
        val resolvedBookId = requireNotNull(resolveBindingBookId(owner, book, novel)) { "本工作区没有这本书" }
        val id = if (mode == BookPersonaBindingMode.SPECIFIC) requireNotNull(personaId) else ""
        dao.saveBinding(VaultBookPersonaBindingEntity(resolvedBookId, owner, mode.wire, id, System.currentTimeMillis()))
        bindingAlias(resolvedBookId, novel?.legacyProjectId)?.let { dao.deleteBinding(owner, it) }
    }

    companion object {
        internal fun resolveBindingBookId(owner: String, book: String?, ownedNovel: VaultNovelEntity?): String? {
            if (ownedNovel != null) return ownedNovel.bookId
            val clean = book?.trim().orEmpty()
            return if (clean.isNotEmpty() && !Workspace.isLocalOwnerKey(owner)) clean else null
        }
    }
}
