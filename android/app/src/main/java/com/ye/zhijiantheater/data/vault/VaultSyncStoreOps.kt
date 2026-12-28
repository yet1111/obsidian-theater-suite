package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.TheaterCacheLogic
import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.persona.bindingAlias
import com.ye.zhijiantheater.data.persona.forCanonicalBook
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.SaveCore
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

class VaultSyncStoreOps(
    private val dao: VaultDao,
    private val txRunner: VaultTransactionRunner = VaultTransactionRunner.DIRECT,
    private val json: Json = Json,
    private val personaDao: VaultPersonaDao? = null,
) {
    suspend fun fork(id: String): VaultArchiveForkSummary? =
        dao.vaultState(VaultPushLogic.forkKey(id))?.let { json.decodeFromString<VaultArchiveForkSummary>(it.json) }

    private suspend fun marks(id: String): Map<String, VaultPushWatermark> {
        val prefix = VaultPushLogic.sessionPrefix(id)
        return dao.statesWithPrefix(prefix).associate {
            it.stateKey.removePrefix(prefix) to json.decodeFromString<VaultPushWatermark>(it.json)
        }
    }

    private suspend fun archiveLinks(id: String) = dao.archiveLinks(id).map { row ->
        VaultArchiveLink(
            rev = row.rev,
            parentRev = row.parentRev,
            sourceDevice = row.sourceDevice,
            hasEnvelope = row.hasEnvelope,
            isHead = row.isHead,
            version = row.version,
            hasFiles = row.hasFiles,
        )
    }

    suspend fun inventory(id: String, gatewayId: String): VaultPushInventory = txRunner.run {
        loadInventory(id, gatewayId)
    }

    private suspend fun loadInventory(id: String, gatewayId: String): VaultPushInventory {
        val novel = requireNotNull(dao.findOwnedNovel(id, gatewayId))
        val storedFork = fork(id)
        val inventory = VaultPushLogic.inventory(novel, dao.listSessions(id), marks(id), archiveLinks(id), storedFork)
        if (storedFork == null) inventory.fork?.let { putFork(it) }
        if (inventory.chain.isNotEmpty()) {
            val files = requireNotNull(dao.currentArchiveSnapshot(id)).files()
            val mac = inventory.fork?.let { dao.snapshot(id, it.macHeadRev) }
            if (novel.offlineLayout(files, mac) == ArchiveLayout.LAYERED) return inventory.copy(chain = emptyList())
        }
        return inventory
    }

    suspend fun pushRequests(id: String, gatewayId: String): List<SyncPushRequest> = txRunner.run {
        loadSessionRequests(id, gatewayId) + loadArchiveRequests(id, gatewayId)
    }

    suspend fun sessionRequests(id: String, gatewayId: String): List<SyncPushRequest> = txRunner.run {
        loadSessionRequests(id, gatewayId)
    }

    private suspend fun loadSessionRequests(id: String, gatewayId: String): List<SyncPushRequest> {
        requireNotNull(dao.findOwnedNovel(id, gatewayId))
        val sessions = VaultPushLogic.pendingSessions(dao.listSessions(id), marks(id))
        return VaultPushLogic.sessionRequests(id, sessions.map { VaultPushLogic.session(it, dao.listMessages(id, it.sessionId)) })
    }

    suspend fun archiveRequests(id: String, gatewayId: String): List<SyncPushRequest> = txRunner.run {
        loadArchiveRequests(id, gatewayId)
    }

    private suspend fun loadArchiveRequests(id: String, gatewayId: String): List<SyncPushRequest> {
        val rows = loadInventory(id, gatewayId).chain.map { requireNotNull(dao.snapshot(id, it.rev)) }
        return VaultPushLogic.archiveRequests(id, rows) { msg ->
            val row = dao.coveredTurn(id, msg).single()
            SyncPushTurnItem(row.id, row.role, row.text)
        }
    }

    private suspend fun saveFork(
        novel: VaultNovelEntity,
        phone: VaultArchiveSnapshotEntity,
        macRev: String,
        version: Int?,
        baseRev: String,
        forkId: String,
    ) {
        val summary = VaultArchiveForkSummary(
            bookId = novel.bookId,
            legacyProjectId = novel.legacyProjectId.ifBlank { novel.bookId },
            title = novel.title.ifBlank { novel.name },
            baseRev = baseRev,
            phoneHeadRev = phone.rev,
            macHeadRev = macRev,
            phoneVersion = phone.version,
            macVersion = version,
            forkId = forkId,
            macFilesAvailable = dao.snapshot(novel.bookId, macRev)?.let { it.filesJson != "{}" } == true,
        )
        putFork(summary)
    }

    private suspend fun putFork(summary: VaultArchiveForkSummary) {
        val key = VaultPushLogic.forkKey(summary.bookId)
        dao.putVaultState(LocalStateEntity(key, json.encodeToString(summary), System.currentTimeMillis()))
    }

    suspend fun acknowledge(request: SyncPushRequest, response: SyncPushResponse, gatewayId: String) = txRunner.run {
        val id = request.bookId
        val novel = requireNotNull(dao.findOwnedNovel(id, gatewayId))
        VaultPushLogic.validate(request, response, gatewayId)
        val sent = request.sessions.associateBy { it.localSessionId }
        for (receipt in response.sessions) {
            val session = sent.getValue(receipt.localSessionId)
            val current = dao.findSession(id, session.localSessionId) ?: continue
            if (session.headMsgId != current.headMsgId ||
                session.precedingNodeCount + session.nodes.size != current.messageCount ||
                receipt.nodeCount < current.messageCount
            ) continue
            // A more advanced Mac head is only a pull target until its messages prove inclusion.
            val mark = VaultPushWatermark(
                receipt.remoteSessionId,
                session.headMsgId,
                session.title,
                session.archived,
                session.model,
                current.messageCount,
                receipt.headMsgId,
            )
            val key = VaultPushLogic.sessionPrefix(id) + session.localSessionId
            dao.putVaultState(LocalStateEntity(key, json.encodeToString(mark), System.currentTimeMillis()))
        }
        val result = response.archive ?: return@run
        if (result.status == "DIVERGED") {
            val current = requireNotNull(dao.currentArchiveSnapshot(id))
            require(current.sourceDevice == "android" && current.rev != result.headRev)
            val old = dao.snapshot(id, result.headRev) ?: VaultArchiveSnapshotEntity(id, result.headRev)
            val filesJson = if (result.macFiles.isEmpty()) old.filesJson else json.encodeToString(result.macFiles)
            dao.upsertArchiveSnapshot(old.copy(isHead = false, sourceDevice = "mac", version = result.version, filesJson = filesJson))
            val base = fork(id)?.takeIf { it.macHeadRev == result.headRev }?.baseRev ?: result.baseRev
            val forkId = result.forkId.takeIf { result.phoneHeadRev == current.rev }.orEmpty()
            saveFork(novel, current, result.headRev, result.version, base, forkId)
        } else {
            requireNotNull(request.archive).commits.forEach {
                val row = requireNotNull(dao.snapshot(id, it.expectedNewRev))
                dao.upsertArchiveSnapshot(row.copy(sourceDevice = "mac"))
            }
            dao.deleteVaultState(VaultPushLogic.forkKey(id))
        }
    }

    suspend fun forkDocument(id: String, gatewayId: String): VaultArchiveDocument = txRunner.run {
        val novel = requireNotNull(dao.findOwnedNovel(id, gatewayId))
        val fork = requireNotNull(fork(id))
        val phone = requireNotNull(dao.currentArchiveSnapshot(id))
        require(phone.sourceDevice == "android" && phone.rev == fork.phoneHeadRev)
        VaultArchiveForkExporter.document(novel, fork, json.decodeFromString(phone.filesJson))
    }

    suspend fun adoptMacArchiveHead(id: String, gatewayId: String): Boolean = txRunner.run {
        val novel = dao.findOwnedNovel(id, gatewayId) ?: return@run false
        val fork = fork(id) ?: return@run false
        val phone = dao.currentArchiveSnapshot(id)?.takeIf {
            it.sourceDevice == "android" && it.rev == fork.phoneHeadRev
        } ?: return@run false
        val mac = dao.snapshot(id, fork.macHeadRev)?.takeIf { it.filesJson != "{}" } ?: return@run false
        val files = json.decodeFromString<Map<String, String>>(mac.filesJson)
        require(SaveCore.canonicalRev(files) == mac.rev)
        val macVer = fork.macVersion ?: mac.version ?: novel.version ?: 0
        val meta = LocalSavePromptBuilder.applyArchiveMetaToNovel(novel, files, macVer.toLong(), System.currentTimeMillis(), json)
        dao.upsertArchiveSnapshot(phone.copy(isHead = false, sourceDevice = "android_fork"))
        dao.upsertArchiveSnapshot(mac.copy(isHead = true, sourceDevice = "mac", version = fork.macVersion ?: mac.version))
        dao.upsertNovel(meta)
        dao.deleteVaultState(VaultPushLogic.forkKey(id))
        true
    }

    private fun anchorKey(gateway: String, project: String, session: String) =
        TheaterCacheLogic.scopedKey(gateway, TheaterCacheLogic.stateKey("anchor", project, session))

    private suspend fun saveNewerAnchor(anchor: LocalStateEntity) {
        if ((dao.vaultState(anchor.stateKey)?.updatedAt ?: Long.MIN_VALUE) <= anchor.updatedAt) dao.putVaultState(anchor)
    }

    suspend fun promotedSessionId(bookId: String, localId: String): String? {
        if (dao.findSession(bookId, localId) != null) return null
        val remote = dao.vaultState(VaultPushLogic.promotedPrefix(bookId) + localId)?.json
            ?: VaultPushLogic.remoteSessionId(bookId, localId)
        return remote.takeIf { dao.findSession(bookId, it)?.source == "app" }
    }

    suspend fun savePhoneReadingAnchor(
        project: String,
        session: String,
        gateway: String,
        anchor: ReadingAnchor,
    ): Boolean = txRunner.run {
        val novel = dao.findOwnedNovel(project, gateway) ?: return@run false
        val target = if (dao.findSession(novel.bookId, session)?.source == "local") {
            session
        } else {
            promotedSessionId(novel.bookId, session) ?: return@run false
        }
        saveNewerAnchor(LocalStateEntity(anchorKey(gateway, project, target), json.encodeToString(anchor), anchor.updatedAt))
        true
    }

    private suspend fun promoteSessions(id: String, gatewayId: String): List<VaultSessionPromotion> {
        val project = dao.findNovel(id)?.let { it.legacyProjectId.ifBlank { it.bookId } } ?: return emptyList()
        return buildList {
            for ((sid, mark) in marks(id)) {
                val local = dao.findSession(id, sid) ?: continue
                if (!mark.matches(local) || !Regex("local_[0-9a-f]{12}").matches(sid) ||
                    dao.findSession(id, mark.remoteSessionId)?.source != "app"
                ) continue
                if (mark.headMsgId.isNotBlank()) {
                    val pulled = dao.listMessages(id, mark.remoteSessionId)
                    if (pulled.none { !it.tombstone && it.msgId == mark.headMsgId }) continue
                }
                val promotedKey = VaultPushLogic.promotedPrefix(id) + sid
                dao.putVaultState(LocalStateEntity(promotedKey, mark.remoteSessionId, System.currentTimeMillis()))
                dao.vaultState(anchorKey(gatewayId, project, sid))?.let {
                    saveNewerAnchor(it.copy(stateKey = anchorKey(gatewayId, project, mark.remoteSessionId)))
                    dao.deleteVaultState(it.stateKey)
                }
                dao.deleteSessionMessages(id, sid)
                dao.deleteSessions(id, listOf(sid))
                dao.deleteVaultState("vault.lore.$id.$sid")
                dao.deleteVaultState(VaultPushLogic.sessionPrefix(id) + sid)
                add(VaultSessionPromotion(id, project, sid, mark.remoteSessionId))
            }
        }
    }

    private suspend fun migratePersonaBinding(owner: String, novel: VaultNovelEntity) {
        val personas = personaDao ?: return
        val alias = bindingAlias(novel.bookId, novel.legacyProjectId) ?: return
        val legacy = personas.binding(owner, alias) ?: return
        val current = personas.binding(owner, novel.bookId)
        val winner = legacy.forCanonicalBook(novel.bookId, current)
        if (winner != current) personas.saveBinding(winner)
        personas.deleteBinding(owner, alias)
    }

    suspend fun commitBundle(
        id: String,
        book: VaultBookWrite?,
        assets: List<VaultAssetEntity>,
        retainedSessions: Set<String>,
        gatewayId: String,
    ): VaultCommitResult = txRunner.run {
        val owner = dao.vaultState("vault.owner.$id")
        require(owner == null || owner.json == gatewayId) { "书目已绑定其他网关" }
        var diverged = false
        if (book != null) {
            val currentHead = dao.currentArchiveSnapshot(id)
            val currentNovel = dao.findNovel(id)
            val legacyHead = currentHead?.sourceDevice == "android" && currentHead.envelopeJson.isBlank()
            val protect = currentHead != null && currentHead.sourceDevice == "android" &&
                book.novel.archiveRev != currentHead.rev && (legacyHead || book.history.none { it.rev == currentHead.rev })
            val lineage = if (protect) VaultPushLogic.ancestry(archiveLinks(id)) else emptyList()
            val existingFork = if (protect) fork(id) else null
            diverged = protect && (legacyHead || lineage.none { it.parentRev == book.novel.archiveRev } ||
                existingFork?.let { it.macHeadRev == book.novel.archiveRev && it.forkId.isNotEmpty() } == true)
            val novel = if (protect && currentNovel != null) {
                book.novel.withArchiveFrom(currentNovel).copy(archiveRev = requireNotNull(currentHead).rev)
            } else {
                book.novel
            }
            dao.upsertNovel(novel)
            dao.upsertLoreEntries(book.lore)
            dao.pruneLoreEntries(id, book.retainedLore)
            for ((session, messages) in book.sessions) {
                require(dao.findSession(id, session.sessionId)?.source != "local" && session.source != "local") {
                    "同步会话与本地会话冲突"
                }
                dao.replaceSessionMessages(session, messages)
            }
            // 同修订的旧备份可能被裁键。仅用已验真的分舱正文修复，保留本地链和回执元数据。
            val existing = book.head?.let { dao.snapshot(id, it.rev) }?.takeIf { it.filesJson != "{}" }
            val repair = if (existing != null && existing.filesJson != book.head.filesJson &&
                ArchiveLayout.detect(book.head.files()) == ArchiveLayout.LAYERED
            ) existing.copy(filesJson = book.head.filesJson) else null
            if (protect) {
                if (repair != null) dao.upsertArchiveSnapshot(repair.copy(isHead = false))
                else dao.putArchiveHistory(listOfNotNull(book.head?.copy(sourceDevice = "mac")))
                if (diverged) {
                    val base = existingFork?.baseRev ?: lineage.takeWhile { it.sourceDevice == "android" }.last().parentRev
                    val forkId = existingFork?.takeIf { it.macHeadRev == book.novel.archiveRev }?.forkId.orEmpty()
                    saveFork(book.novel, requireNotNull(currentHead), book.novel.archiveRev, book.novel.version, base, forkId)
                } else {
                    dao.deleteVaultState(VaultPushLogic.forkKey(id))
                }
            } else {
                if (currentHead?.sourceDevice == "android") {
                    for (link in VaultPushLogic.ancestry(archiveLinks(id)).takeWhile { it.sourceDevice == "android" }) {
                        val row = requireNotNull(dao.snapshot(id, link.rev))
                        dao.upsertArchiveSnapshot(row.copy(sourceDevice = "mac"))
                    }
                }
                book.head?.let { head ->
                    dao.putArchiveSnapshotAsHead((repair ?: existing ?: head).copy(sourceDevice = "mac"))
                }
                dao.deleteVaultState(VaultPushLogic.forkKey(id))
            }
            dao.putArchiveHistory(book.history)
            dao.putVaultState(LocalStateEntity("vault.owner.$id", gatewayId, System.currentTimeMillis()))
            migratePersonaBinding(gatewayId, novel)
        } else if (personaDao != null && owner != null) {
            dao.findNovel(id)?.let { migratePersonaBinding(gatewayId, it) }
        }
        dao.pruneSessions(id, retainedSessions)
        dao.upsertAssets(assets)
        dao.pruneAssets(id, assets.mapTo(hashSetOf()) { it.assetKey })
        VaultCommitResult(diverged, promoteSessions(id, gatewayId))
    }

    suspend fun commitLocalArchiveSave(
        bookId: String,
        expectedBaseRev: String,
        updatedNovel: VaultNovelEntity,
        newHead: VaultArchiveSnapshotEntity,
        updatedSession: VaultSessionEntity,
        saveMessages: List<VaultMessageEntity>,
    ): Boolean = txRunner.run {
        val currentNovel = dao.findNovel(bookId) ?: return@run false
        val currentHead = dao.currentArchiveSnapshot(bookId) ?: return@run false
        if (currentNovel.archiveRev != expectedBaseRev || currentHead.rev != expectedBaseRev) return@run false
        val storedFork = fork(bookId)
        val macHead = storedFork?.let { dao.snapshot(bookId, it.macHeadRev) }
        if (currentNovel.offlineLayout(currentHead.files(), macHead) == ArchiveLayout.LAYERED ||
            ArchiveLayout.detect(newHead.files()) == ArchiveLayout.LAYERED
        ) return@run false
        require(
            updatedNovel.bookId == bookId && newHead.bookId == bookId && updatedSession.bookId == bookId &&
                newHead.rev == updatedNovel.archiveRev && newHead.parentRev == expectedBaseRev
        )
        val current = dao.findSession(bookId, updatedSession.sessionId) ?: return@run false
        val parent = saveMessages.firstOrNull()?.parentId ?: return@run false
        if (current.source != "local" || current.historyEpoch != updatedSession.historyEpoch) return@run false
        if (current.headMsgId != parent) {
            val chain = StandaloneSessionTreeLogic.resolveActiveChain(dao.listMessages(bookId, current.sessionId), current.headMsgId)
            if (chain.lastOrNull()?.msgId != parent) return@run false
        }
        dao.clearArchiveHead(bookId)
        dao.upsertArchiveSnapshot(newHead.copy(isHead = true))
        dao.upsertNovel(currentNovel.withArchiveFrom(updatedNovel))
        storedFork?.let { saveFork(updatedNovel, newHead, it.macHeadRev, it.macVersion, it.baseRev, "") }
        val merged = updatedSession.copy(title = current.title, archived = current.archived, model = current.model)
        dao.appendLocalMessagesAndAdvanceHead(merged, saveMessages)
        true
    }
}
