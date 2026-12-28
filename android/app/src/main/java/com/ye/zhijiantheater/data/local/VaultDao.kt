package com.ye.zhijiantheater.data.local

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert

data class VaultUsageRow(val model: String, val usageJson: String, val tsMs: Long, val sessionId: String)

data class VaultArchiveLinkRow(
    val rev: String,
    val parentRev: String,
    val sourceDevice: String,
    val hasEnvelope: Boolean,
    val isHead: Boolean,
    val version: Int?,
    val hasFiles: Boolean,
)

data class VaultCoveredTurnRow(val id: String, val role: String, val text: String)

@Dao
abstract class VaultDao {
    @Query("UPDATE vault_novels SET prefsJson = :prefsJson, lastUpdatedMs = :updatedAtMs WHERE bookId = :bookId")
    abstract suspend fun updateNovelPrefsJson(bookId: String, prefsJson: String, updatedAtMs: Long)

    @Query("UPDATE vault_novels SET highlightsJson = :highlightsJson, lastUpdatedMs = :updatedAtMs WHERE bookId = :bookId")
    abstract suspend fun updateNovelHighlightsJson(bookId: String, highlightsJson: String, updatedAtMs: Long)

    @Query("""SELECT model, usageJson, tsMs, sessionId FROM vault_messages
        WHERE bookId = :bookId AND role = 'assistant' AND usageJson IS NOT NULL ORDER BY tsMs, sessionId, msgId""")
    abstract suspend fun listAssistantUsageRows(bookId: String): List<VaultUsageRow>

    @Transaction
    open suspend fun ownedUsageRows(projectId: String, owner: String): List<VaultUsageRow>? =
        findOwnedNovel(projectId, owner)?.let { listAssistantUsageRows(it.bookId) }

    @Query("SELECT * FROM vault_novels ORDER BY lastUpdatedMs DESC, bookId")
    abstract suspend fun listNovels(): List<VaultNovelEntity>

    @Query("SELECT * FROM vault_novels WHERE bookId = :bookId")
    abstract suspend fun findNovel(bookId: String): VaultNovelEntity?

    @Query("SELECT * FROM vault_novels WHERE legacyProjectId = :legacyProjectId ORDER BY lastUpdatedMs DESC, bookId LIMIT 1")
    abstract suspend fun findNovelByLegacyProjectId(legacyProjectId: String): VaultNovelEntity?

    @Upsert
    abstract suspend fun upsertNovel(novel: VaultNovelEntity)

    @Query("SELECT * FROM vault_lore_entries WHERE bookId = :bookId ORDER BY priority DESC, entryId")
    abstract suspend fun listLoreEntries(bookId: String): List<VaultLoreEntryEntity>

    @Query("SELECT * FROM vault_lore_entries WHERE bookId = :bookId AND entryId = :entryId")
    abstract suspend fun findLoreEntry(bookId: String, entryId: String): VaultLoreEntryEntity?

    @Upsert
    abstract suspend fun upsertLoreEntries(entries: List<VaultLoreEntryEntity>)

    @Query("SELECT entryId FROM vault_lore_entries WHERE bookId = :bookId")
    protected abstract suspend fun loreIds(bookId: String): List<String>

    @Query("DELETE FROM vault_lore_entries WHERE bookId = :bookId AND entryId IN (:ids)")
    protected abstract suspend fun deleteLoreEntries(bookId: String, ids: List<String>)

    @Transaction
    open suspend fun pruneLoreEntries(bookId: String, retainedIds: Set<String>) {
        loreIds(bookId).filterNot(retainedIds::contains).chunked(DELETE_BATCH_SIZE).forEach {
            deleteLoreEntries(bookId, it)
        }
    }

    @Query("SELECT * FROM vault_sessions WHERE bookId = :bookId ORDER BY updatedAtMs DESC, sessionId")
    abstract suspend fun listSessions(bookId: String): List<VaultSessionEntity>

    @Query("SELECT * FROM vault_sessions WHERE bookId = :bookId AND sessionId = :sessionId")
    abstract suspend fun findSession(bookId: String, sessionId: String): VaultSessionEntity?

    @Query("SELECT sessionId FROM vault_sessions WHERE bookId = :bookId AND source != 'local'")
    protected abstract suspend fun sessionIds(bookId: String): List<String>

    @Query("DELETE FROM vault_messages WHERE bookId = :bookId AND sessionId IN (:ids)")
    protected abstract suspend fun deleteMessagesForSessions(bookId: String, ids: List<String>)

    @Query("DELETE FROM vault_sessions WHERE bookId = :bookId AND sessionId IN (:ids)")
    abstract suspend fun deleteSessions(bookId: String, ids: List<String>)

    @Transaction
    open suspend fun pruneSessions(bookId: String, retainedIds: Set<String>) {
        sessionIds(bookId).filterNot(retainedIds::contains).chunked(DELETE_BATCH_SIZE).forEach { ids ->
            deleteMessagesForSessions(bookId, ids)
            deleteSessions(bookId, ids)
        }
    }

    @Query("SELECT * FROM vault_messages WHERE bookId = :bookId AND sessionId = :sessionId ORDER BY orderIndex ASC, msgId")
    abstract suspend fun listMessages(bookId: String, sessionId: String): List<VaultMessageEntity>

    @Upsert
    abstract suspend fun upsertSession(session: VaultSessionEntity)

    @Upsert
    abstract suspend fun upsertMessages(messages: List<VaultMessageEntity>)

    @Insert(onConflict = OnConflictStrategy.ABORT)
    protected abstract suspend fun insertImmutableMessages(messages: List<VaultMessageEntity>)

    @Transaction
    open suspend fun appendLocalMessagesAndAdvanceHead(session: VaultSessionEntity, newMessages: List<VaultMessageEntity>) {
        require(session.source == "local" && newMessages.all { it.bookId == session.bookId && it.sessionId == session.sessionId })
        if (newMessages.isNotEmpty()) insertImmutableMessages(newMessages)
        upsertSession(session)
    }

    @Transaction
    open suspend fun writeLocalSession(expected: VaultSessionEntity?, session: VaultSessionEntity,
        messages: List<VaultMessageEntity>, radar: LocalStateEntity?) {
        val current = findSession(session.bookId, session.sessionId)
        val merged = if (expected == null) {
            check(current == null)
            session
        } else {
            check(current?.source == "local" && current.headMsgId == expected.headMsgId && current.historyEpoch == expected.historyEpoch)
            session.copy(title = current.title, archived = current.archived,
                model = if (current.model != expected.model) current.model else session.model,
                updatedAtMs = maxOf(current.updatedAtMs, session.updatedAtMs))
        }
        appendLocalMessagesAndAdvanceHead(merged, messages)
        radar?.let { putVaultState(it) }
    }

    @Transaction
    open suspend fun updateLocalSessionMeta(bookId: String, sessionId: String, title: String?, archived: Boolean?,
        model: String?, updatedAtMs: Long): Boolean {
        val current = findSession(bookId, sessionId)?.takeIf { it.source == "local" } ?: return false
        upsertSession(current.copy(title = title ?: current.title, archived = archived ?: current.archived,
            model = model ?: current.model, updatedAtMs = maxOf(current.updatedAtMs, updatedAtMs)))
        return true
    }

    @Query("DELETE FROM vault_messages WHERE bookId = :bookId AND sessionId = :sessionId")
    abstract suspend fun deleteSessionMessages(bookId: String, sessionId: String)

    @Transaction
    open suspend fun replaceSessionMessages(session: VaultSessionEntity, messages: List<VaultMessageEntity>) {
        require(messages.all { it.bookId == session.bookId && it.sessionId == session.sessionId })
        upsertSession(session)
        deleteSessionMessages(session.bookId, session.sessionId)
        upsertMessages(messages)
    }

    @Query("SELECT * FROM vault_archive_snapshots WHERE bookId = :bookId AND isHead = 1 LIMIT 1")
    abstract suspend fun currentArchiveSnapshot(bookId: String): VaultArchiveSnapshotEntity?

    @Query("SELECT rev FROM vault_archive_snapshots WHERE bookId = :bookId AND isHead = 1 LIMIT 1")
    abstract suspend fun currentArchiveRev(bookId: String): String?

    @Query("SELECT * FROM vault_archive_snapshots WHERE bookId = :bookId ORDER BY createdAtMs DESC, rev")
    abstract suspend fun listArchiveSnapshots(bookId: String): List<VaultArchiveSnapshotEntity>

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    protected abstract suspend fun insertMissingSnapshots(snapshots: List<VaultArchiveSnapshotEntity>)

    @Query("""UPDATE vault_archive_snapshots SET filesJson = :filesJson
        WHERE bookId = :bookId AND rev = :rev AND isHead = 0 AND filesJson = '{}'""")
    protected abstract suspend fun fillArchiveHistoryFiles(bookId: String, rev: String, filesJson: String)

    suspend fun putArchiveHistory(snapshots: List<VaultArchiveSnapshotEntity>) {
        insertMissingSnapshots(snapshots.map { it.copy(isHead = false) })
        for (snapshot in snapshots) {
            if (snapshot.filesJson != "{}") fillArchiveHistoryFiles(snapshot.bookId, snapshot.rev, snapshot.filesJson)
        }
    }

    @Upsert
    abstract suspend fun upsertArchiveSnapshot(snapshot: VaultArchiveSnapshotEntity)

    @Query("UPDATE vault_archive_snapshots SET isHead = 0 WHERE bookId = :bookId AND isHead = 1")
    abstract suspend fun clearArchiveHead(bookId: String)

    @Transaction
    open suspend fun putArchiveSnapshotAsHead(snapshot: VaultArchiveSnapshotEntity) {
        clearArchiveHead(snapshot.bookId)
        upsertArchiveSnapshot(snapshot.copy(isHead = true))
    }

    @Query("SELECT * FROM vault_assets WHERE bookId = :bookId ORDER BY assetKey")
    abstract suspend fun listAssets(bookId: String): List<VaultAssetEntity>

    @Query("""SELECT a.* FROM vault_assets AS a JOIN vault_novels AS n ON n.bookId = a.bookId
        WHERE n.legacyProjectId = :legacyProjectId AND a.fileParam = :fileParam
        ORDER BY n.lastUpdatedMs DESC, a.localReady DESC, a.bookId, a.assetKey LIMIT 1""")
    abstract suspend fun findAssetForLegacyFile(legacyProjectId: String, fileParam: String): VaultAssetEntity?

    @Upsert
    abstract suspend fun upsertAssets(assets: List<VaultAssetEntity>)

    // A download finishing after a manifest refresh must only mark its own digest ready.
    @Query("""UPDATE vault_assets SET localReady = :localReady
        WHERE bookId = :bookId AND assetKey = :assetKey AND sha256 = :sha256""")
    abstract suspend fun updateLocalReady(bookId: String, assetKey: String, sha256: String, localReady: Boolean): Int

    @Query("SELECT DISTINCT sha256 FROM vault_assets WHERE sha256 != '' UNION " +
        "SELECT DISTINCT avatarSha256 FROM vault_player_personas WHERE avatarSha256 != ''")
    protected abstract suspend fun referencedHashes(): List<String>
    suspend fun referencedSha256s(): Set<String> = referencedHashes().toSet()

    @Query("SELECT assetKey FROM vault_assets WHERE bookId = :bookId")
    protected abstract suspend fun assetKeys(bookId: String): List<String>

    @Query("DELETE FROM vault_assets WHERE bookId = :bookId AND assetKey IN (:keys)")
    protected abstract suspend fun deleteAssets(bookId: String, keys: List<String>)

    @Transaction
    open suspend fun pruneAssets(bookId: String, retainedKeys: Set<String>) {
        assetKeys(bookId).filterNot(retainedKeys::contains).chunked(DELETE_BATCH_SIZE).forEach {
            deleteAssets(bookId, it)
        }
    }

    @Query("SELECT COUNT(*) FROM vault_novels")
    abstract suspend fun countNovels(): Int

    @Upsert
    abstract suspend fun putVaultState(row: LocalStateEntity)

    @Query("SELECT * FROM local_state WHERE stateKey = :key")
    abstract suspend fun vaultState(key: String): LocalStateEntity?

    @Query("""SELECT n.* FROM vault_novels n JOIN local_state s ON s.stateKey = 'vault.owner.' || n.bookId
        WHERE s.json = :gatewayId ORDER BY n.lastUpdatedMs DESC, n.bookId""")
    abstract suspend fun listOwnedNovels(gatewayId: String): List<VaultNovelEntity>

    @Query("""SELECT n.* FROM vault_novels n JOIN local_state s ON s.stateKey = 'vault.owner.' || n.bookId
        WHERE s.json = :gatewayId AND (n.bookId = :id OR n.legacyProjectId = :id)
        ORDER BY n.lastUpdatedMs DESC, n.bookId LIMIT 1""")
    abstract suspend fun findOwnedNovel(id: String, gatewayId: String): VaultNovelEntity?

    @Query("DELETE FROM local_state WHERE stateKey = :key")
    abstract suspend fun deleteVaultState(key: String)

    @Query("SELECT * FROM local_state WHERE substr(stateKey, 1, length(:prefix)) = :prefix ORDER BY stateKey")
    abstract suspend fun statesWithPrefix(prefix: String): List<LocalStateEntity>

    @Query("""SELECT rev, parentRev, sourceDevice, trim(envelopeJson) != '' AS hasEnvelope,
        isHead, version, filesJson != '{}' AS hasFiles FROM vault_archive_snapshots WHERE bookId = :id""")
    abstract suspend fun archiveLinks(id: String): List<VaultArchiveLinkRow>

    @Query("SELECT * FROM vault_archive_snapshots WHERE bookId = :id AND rev = :rev")
    abstract suspend fun snapshot(id: String, rev: String): VaultArchiveSnapshotEntity?

    @Query("SELECT DISTINCT msgId AS id, role, text FROM vault_messages WHERE bookId = :id AND msgId = :msg")
    abstract suspend fun coveredTurn(id: String, msg: String): List<VaultCoveredTurnRow>

    private companion object {
        const val DELETE_BATCH_SIZE = 900
    }
}
