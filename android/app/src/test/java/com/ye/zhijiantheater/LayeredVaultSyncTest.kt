package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.backup.BackupNovel
import com.ye.zhijiantheater.data.backup.RoomBackupStore
import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.network.GatewayArchiveLayoutException
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.SaveCore
import com.ye.zhijiantheater.data.vault.*
import com.ye.zhijiantheater.data.workspace.Workspace
import com.ye.zhijiantheater.ui.TheaterCoordinatorHost
import com.ye.zhijiantheater.ui.VaultCoordinator
import java.io.File
import java.io.IOException
import java.io.InputStream
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class LayeredVaultSyncTest {
    @get:Rule val temp = TemporaryFolder()
    private val id = "bk_0123456789abcdef"
    private val model = "relay:fixture:story"
    private val dao = ChapterDao(id)
    private val files = LayeredArchiveFixture.files
    private val rev = LayeredArchiveFixture.rev
    private val hashes = LayeredArchiveFixture.hashes
    private val mac = Mac()

    private suspend fun vault() = standaloneTestVault(temp, dao, mac)

    private fun assertStored(head: VaultArchiveSnapshotEntity) {
        assertEquals(rev, head.rev)
        assertEquals(files, Json.decodeFromString<Map<String, String>>(head.filesJson))
        assertEquals(rev, dao.book.archiveRev)
        assertEquals(hashes, Json.decodeFromString<Map<String, String>>(dao.book.archiveFileHashesJson))
    }

    @Test fun fullAndIncrementalBundlesKeepFiveFilesAndPromoteOnlyTheSession() = runBlocking {
        val vault = vault()
        assertEquals(1, vault.syncAll(false).syncedBooks)
        assertStored(dao.currentArchiveSnapshot(id))
        val sid = requireNotNull(vault.createLocalSession(id, "续章", model, "").session).id
        val view = requireNotNull(vault.readStandaloneTheater(id, sid, "local", 10))
        assertEquals(ArchiveLayout.LAYERED, view.offlineArchiveLayout)
        val events = vault.streamLocalTurn(id, sid, "推开窗", model, "story").toList()
        assertTrue(events.last() is ChatStreamEvent.Done)
        val report = vault.syncAll(false)
        assertTrue(report.failedBooks.isEmpty())
        val sent = mac.pushes.single()
        assertNull(sent.archive)
        assertFalse("archive" in Json.parseToJsonElement(VaultPushLogic.encodeRequest(sent)).jsonObject)
        assertEquals(listOf("推开窗", "第一幕"), sent.sessions.single().nodes.map { it.text })
        assertEquals(sid, report.promotedSessions.single().localSessionId)
        assertEquals(rev, mac.queries.last().sinceArchiveRev)
        assertStored(dao.currentArchiveSnapshot(id))
        assertFalse(vault.getSummary().hasPendingPush)
    }

    private suspend fun snapshotSyncedNovel(): BackupNovel {
        assertEquals(1, vault().syncAll(false).syncedBooks)
        val backup = MemoryBackupDao()
        backup.insertNovel(listOf(dao.book))
        backup.insertStates(listOf(requireNotNull(dao.vaultState("vault.owner.$id"))))
        backup.insertArchiveSnapshot(dao.listArchiveSnapshots(id))
        return RoomBackupStore(backup, VaultBlobStore(temp.newFolder())).snapshot(Workspace.Mac("gw")).books.single().novel
    }

    @Test fun macBackupDefaultsNullPrefsAndStillRemovesRemoteBackgrounds() = runBlocking {
        mac.prefs = Json.parseToJsonElement(
            """{"fontFamily":null,"layoutMode":"book","bgImage":"https://media.invalid/cover","future":1}"""
        ).jsonObject
        val portable = snapshotSyncedNovel()
        assertEquals(TheaterPrefs(layoutMode = "book"), Json.decodeFromString<TheaterPrefs>(portable.prefsJson))
        assertEquals(mac.prefs.toString(), dao.book.prefsJson)
    }

    @Test fun macBackupPreservesMomentWhenOptionalDisplayFieldsAreNull() = runBlocking {
        mac.moment = Json.parseToJsonElement("""{"stage":null,"stageLabel":null,"stopPoint":"停点"}""").jsonObject
        val portable = snapshotSyncedNovel()
        assertEquals(StoryMoment(stopPoint = "停点"), Json.decodeFromString<StoryMoment>(requireNotNull(portable.momentJson)))
    }

    @Test fun macBackupPreservesHighlightedTextWhenSpeakerIsNull() = runBlocking {
        mac.highlights = Json.parseToJsonElement("""[{"id":"h","speaker":null,"text":"摘录"}]""").jsonArray
        val portable = snapshotSyncedNovel()
        assertEquals(listOf(HighlightItem(id = "h", text = "摘录")), Json.decodeFromString<List<HighlightItem>>(portable.highlightsJson))
    }

    @Test fun rejectsMismatchedOrUnknownWireLayoutsAndTamperedFilesBeforeCommit() = runBlocking {
        val vault = vault()
        val original = dao.currentArchiveSnapshot(id)
        for ((manifest, bundle) in listOf("future" to "layered_v2", "layered_v2" to "future",
            "legacy_v1" to "layered_v2", "layered_v2" to "legacy_v1", "legacy_v1" to "legacy_v1")) {
            mac.manifestLayout = manifest
            mac.bundleLayout = bundle
            assertEquals(listOf(id), vault.syncAll(false).failedBooks)
            assertEquals(original, dao.currentArchiveSnapshot(id))
        }
        mac.manifestLayout = ""
        mac.bundleLayout = ""
        for (key in listOf("near.md", "chronicle_index.md")) {
            mac.changedFiles = files + (key to "被改写")
            assertEquals(listOf(id), vault.syncAll(false).failedBooks)
            assertEquals(original, dao.currentArchiveSnapshot(id))
        }
        mac.changedFiles = files
        assertTrue(vault.syncAll(false).failedBooks.isEmpty())
        assertStored(dao.currentArchiveSnapshot(id))
        mac.manifestLayout = "future"
        assertEquals(listOf(id), vault.syncAll(false).failedBooks)
    }

    @Test fun contradictoryLayoutOnAnUnchangedLaterPageCommitsNeitherPage() = runBlocking {
        val vault = vault()
        repeat(9) { index ->
            val sid = requireNotNull(vault.createLocalSession(id, "第 $index 章", model, "").session).id
            assertTrue(vault.streamLocalTurn(id, sid, "出发", model).toList().last() is ChatStreamEvent.Done)
        }
        val before = dao.currentArchiveSnapshot(id)
        val sessions = dao.listSessions(id)
        mac.manifestLayout = ""
        mac.manifestHashes = emptyMap()
        mac.bundleLayout = ""
        mac.laterLayout = "legacy_v1"
        val report = vault.syncAll(false)
        assertEquals(listOf(id), report.failedBooks)
        assertTrue(report.unsupportedLayout)
        assertEquals(listOf(8, 1), mac.queries.map { it.sessionIds.size })
        assertEquals(rev, mac.queries.last().sinceArchiveRev)
        assertEquals(before, dao.currentArchiveSnapshot(id))
        assertEquals(sessions, dao.listSessions(id))
        assertTrue(report.promotedSessions.isEmpty())
        mac.manifestHashes = hashes
        mac.laterLayout = "layered_v2"
        assertEquals(9, vault.syncAll(false).promotedSessions.size)
        assertStored(dao.currentArchiveSnapshot(id))
        assertEquals(1, mac.pushes.size)
    }

    @Test fun unsupportedLayoutSurvivesPerBookErrorAggregationAndReachesTheUser() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        mac.bundleLayout = "unknown-layout"
        coroutineScope {
            val uiScope = this
            val host = object : TheaterCoordinatorHost by h.host { override val scope = uiScope }
            VaultCoordinator(vault(), host, {}, { _, _ -> }).syncLocalVault()
        }
        assertTrue(h.toasts.any { "存档布局" in it && "Mac" in it })
        assertFalse(h.toasts.any { "unknown-layout" in it })
    }

    @Test fun verifiedBundleRepairsPreviouslyClippedSnapshotEvenAtSameRevision() = runBlocking {
        val vault = vault()
        vault.syncAll(false)
        val head = dao.currentArchiveSnapshot(id)
        val dropped = setOf("near.md", "chronicle_index.md")
        dao.upsertArchiveSnapshot(head.copy(filesJson = Json.encodeToString(files - dropped)))
        dao.book = dao.book.copy(archiveFileHashesJson = Json.encodeToString(hashes - dropped))
        mac.queries.clear()
        assertEquals(1, vault.syncAll(false).syncedBooks)
        assertNull(mac.queries.single().sinceArchiveRev)
        assertStored(dao.currentArchiveSnapshot(id))
    }

    @Test fun skippedManifestBooksAndPerBookHttpConflictsReportUnsupportedLayout() = runBlocking {
        val vault = vault()
        mac.skipLayout = true
        val skipped = vault.syncAll(false)
        assertTrue(skipped.unsupportedLayout)
        assertEquals(1, skipped.skippedBooks)
        assertTrue(mac.queries.isEmpty())
        mac.skipLayout = false
        mac.bundleConflict = true
        val failed = vault.syncAll(false)
        assertTrue(failed.unsupportedLayout)
        assertEquals(listOf(id), failed.failedBooks)
        mac.bundleConflict = false
        assertFalse(vault.syncAll(false).unsupportedLayout)
    }

    @Test fun manifestFailureLeavesConfirmedSessionsAndUnsentArchivesIndependent() = runBlocking {
        val vault = vault()
        val sid = requireNotNull(vault.createLocalSession(id, "断线", model, "").session).id
        for (text in listOf("开场", "((存档))")) {
            assertTrue(vault.streamLocalTurn(id, sid, text, model).toList().last() is ChatStreamEvent.Done)
        }
        mac.offline = true
        try {
            vault.syncAll(false)
            fail("清单请求应失败")
        } catch (expected: IOException) {
            assertEquals("offline", expected.message)
        }
        assertNull(mac.pushes.single().archive)
        assertEquals(0, vault.getSummary().pendingPushSessionCount)
        assertEquals(1, vault.getSummary().pendingPushSaveCount)
        mac.offline = false
        assertTrue(vault.syncAll(false).failedBooks.isEmpty())
        assertEquals(1, mac.pushes.size)
        assertEquals(1, vault.getSummary().divergedBooks.size)
    }

    @Test fun upgradingMacBeforePushProtectsPhoneBranchWithoutSendingItsLegacyEnvelope() = runBlocking {
        val vault = vault()
        val sid = requireNotNull(vault.createLocalSession(id, "旧章", model, "").session).id
        for (text in listOf("手机剧情", "((存档))")) {
            assertTrue(vault.streamLocalTurn(id, sid, text, model).toList().last() is ChatStreamEvent.Done)
        }
        val phone = dao.currentArchiveSnapshot(id)
        assertEquals(1, vault.getSummary().pendingPushSaveCount)
        val report = vault.syncAll(false)
        assertEquals(listOf(id), report.divergedArchiveBooks)
        assertTrue(report.failedBooks.isEmpty())
        assertNull(mac.pushes.single().archive)
        assertEquals(phone, dao.currentArchiveSnapshot(id))
        assertEquals(files, Json.decodeFromString<Map<String, String>>(requireNotNull(dao.snapshot(id, rev)).filesJson))
        assertTrue(vault.exportDivergedArchive(id).content.contains(phone.rev))
        assertEquals(0, vault.getSummary().pendingPushSaveCount)
        val newSid = requireNotNull(vault.createLocalSession(id, "新章", model, "").session).id
        val result = vault.streamLocalTurn(id, newSid, "((存档))", model).toList().last() as ChatStreamEvent.Error
        assertTrue(result.message.contains("分舱"))
        assertTrue(vault.adoptMacArchiveHead(id))
        assertStored(dao.currentArchiveSnapshot(id))
        assertEquals("android_fork", dao.snapshot(id, phone.rev)?.sourceDevice)
    }

    private val priorMoment = StoryMoment(
        storyDate = "周一", stage = 2, stageLabel = "相识", stageShort = "初识",
        stopPoint = "剧场停点", relationSummary = "旧关系摘要", arrangements = listOf("看展", "还书"),
        lastTurnRaw = "旧末轮", pending = listOf("待确认"),
    )

    private fun priorBook(archetype: String) = dao.book.copy(
        archetype = archetype, stage = priorMoment.stage, stageLabel = priorMoment.stageLabel,
        storyDate = priorMoment.storyDate, stopPoint = "书架停点", momentJson = Json.encodeToString(priorMoment),
    )

    @Test fun adoptingNonTemplateMacHeadKeepsBothSummariesAndAdvancesArchiveMetadata() = runBlocking {
        val vault = vault()
        dao.book = priorBook("rich_tri_v2")
        val phone = dao.currentArchiveSnapshot(id).copy(sourceDevice = "android")
        dao.putArchiveSnapshotAsHead(phone)
        val incoming = files + mapOf(
            "record.md" to "# 剧情记录\n## 最新停点\n非标准格式\n",
            "state.json" to """{"archive_layout":"layered_v2","state_version":7,"stage":3,"stage_label":"重逢","story_date":"周二"}""",
        )
        val macRev = SaveCore.canonicalRev(incoming)
        val macHashes = incoming.mapValues { "sha256:" + SaveCore.sha256Hex(SaveCore.normalizeLineEndings(it.value)) }
        dao.upsertArchiveSnapshot(VaultArchiveSnapshotEntity(id, macRev, false, 7, Json.encodeToString(incoming), sourceDevice = "mac"))
        val fork = VaultArchiveForkSummary(id, "p", "标题", "base", phone.rev, macRev, phone.version, 7)
        dao.putVaultState(LocalStateEntity(VaultPushLogic.forkKey(id), Json.encodeToString(fork), 1L))

        assertTrue(vault.adoptMacArchiveHead(id))
        val book = dao.book
        assertEquals(macRev, dao.currentArchiveSnapshot(id).rev)
        assertEquals(macRev, book.archiveRev)
        assertEquals(macHashes, Json.decodeFromString<Map<String, String>>(book.archiveFileHashesJson))
        assertEquals(7, book.version)
        assertEquals(3, book.stage)
        assertEquals("重逢", book.stageLabel)
        assertEquals("周二", book.storyDate)
        assertTrue(book.lastUpdatedMs > 0)
        assertEquals("书架停点", book.stopPoint)
        val expected = priorMoment.copy(storyDate = "周二", stage = 3, stageLabel = "重逢", stageShort = "重逢")
        assertEquals(expected, Json.decodeFromString<StoryMoment>(requireNotNull(book.momentJson)))
    }

    @Test fun missingClassicVersionOrIncompleteRichSectionsLeaveSummariesIntact() {
        val cases = listOf(
            "classic_dual" to "# 记录\n## 增量存档 · v6（周六）\n- **停点**：过期",
            "rich_tri_v2" to "# 记录\n## 1 停点\n孤立片段\n## 2 关系与知情\n无后续分节",
        )
        for ((type, record) in cases) {
            val book = priorBook(type)
            val next = LocalSavePromptBuilder.applyArchiveMetaToNovel(book, mapOf("record.md" to record), 7, 42, Json)
            assertEquals(book.stopPoint, next.stopPoint)
            assertEquals(priorMoment, Json.decodeFromString<StoryMoment>(requireNotNull(next.momentJson)))
            assertEquals(7, next.version)
            assertEquals(42L, next.lastUpdatedMs)
        }
    }

    @Test fun matchingClassicBlockStillUpdatesStopDateAndLastTurn() {
        val record = "# 记录\n## 增量存档 · v7（周三）\n- **停点**：新停点\n- **进展**：到站\n- **末轮（甲）**：新末轮"
        val book = LocalSavePromptBuilder.applyArchiveMetaToNovel(priorBook("classic_dual"), mapOf("record.md" to record), 7, 42, Json)
        assertEquals("新停点", book.stopPoint)
        assertEquals("周三", book.storyDate)
        val expected = priorMoment.copy(stopPoint = "新停点", storyDate = "周三", lastTurnRaw = "新末轮")
        assertEquals(expected, Json.decodeFromString<StoryMoment>(requireNotNull(book.momentJson)))
    }

    @Test fun completeRichTemplateStillReplacesSummariesEvenWhenASectionIsEmpty() {
        val record = "# 记录\n## 1 停点\n到站\n## 2 关系与知情\n已见面\n## 3 有效安排\n\n## 4 历史\n- 到站\n## 5 末条（勿重演）\n新末轮"
        val book = LocalSavePromptBuilder.applyArchiveMetaToNovel(priorBook("rich_tri_v2"), mapOf("record.md" to record), 7, 42, Json)
        assertEquals("到站", book.stopPoint)
        val expected = priorMoment.copy(stopPoint = "到站", relationSummary = "已见面", arrangements = emptyList(), lastTurnRaw = "新末轮")
        assertEquals(expected, Json.decodeFromString<StoryMoment>(requireNotNull(book.momentJson)))
    }

    @Test fun layeredTipCannotBecomeALegacyPushOrLoseFilesInForkExport() = runBlocking {
        val layered = VaultArchiveSnapshotEntity(id, rev, true, 7, Json.encodeToString(files),
            sourceDevice = "android", envelopeJson = "old", parentRev = "base")
        dao.putArchiveSnapshotAsHead(layered)
        dao.book = dao.book.copy(archiveRev = rev, archiveFileHashesJson = Json.encodeToString(hashes))
        val store = VaultSyncStoreOps(dao)
        assertTrue(store.archiveRequests(id, "gw").isEmpty())
        assertTrue(VaultPushLogic.archiveRequests(id, listOf(layered)) { error("不应读取轮次") }.isEmpty())
        val fork = VaultArchiveForkSummary(id, "p", "标题", "base", rev, "mac", 7, 8)
        val doc = VaultArchiveForkExporter.document(dao.book, fork, files)
        for ((key, value) in files) assertTrue(key, doc.content.contains(value))
    }

    private inner class Mac : VaultSyncPort {
        val pushes = mutableListOf<SyncPushRequest>()
        val queries = mutableListOf<SyncBundleQuery>()
        var manifestLayout = "layered_v2"
        var manifestHashes = hashes
        var bundleLayout = "layered_v2"
        var laterLayout: String? = null
        var offline = false
        var skipLayout = false
        var bundleConflict = false
        var prefs = JsonObject(emptyMap())
        var moment: JsonObject? = null
        var highlights = JsonArray(emptyList())
        var changedFiles = LayeredArchiveFixture.files.toMap()
        private val sessions = mutableMapOf<String, SyncPushSessionItem>()
        private val json = Json { ignoreUnknownKeys = true }

        private inline fun <reified T> onWire(value: T, layout: String): T {
            val obj = json.encodeToJsonElement(value).jsonObject
            val payload = if (layout.isEmpty()) obj - "archiveLayout" else obj + ("archiveLayout" to JsonPrimitive(layout))
            return json.decodeFromJsonElement(JsonObject(payload))
        }

        override fun currentGatewayId() = "gw"

        override suspend fun pushBook(request: SyncPushRequest): SyncPushResponse {
            pushes += request
            check(request.archive == null) { "HTTP 409 UNSUPPORTED_ARCHIVE_LAYOUT" }
            val receipts = request.sessions.map { s ->
                val remote = VaultPushLogic.remoteSessionId(id, s.localSessionId)
                sessions[remote] = s
                SyncPushSessionReceipt(s.localSessionId, remote, s.headMsgId, s.nodes.size)
            }
            return SyncPushResponse(true, 1, "gw", id, "p", receipts)
        }

        override suspend fun fetchManifest(bookId: String?, projectId: String?): SyncManifestResponse {
            if (offline) throw IOException("offline")
            if (skipLayout) return SyncManifestResponse(true, 1, "gw", 10, emptyList(), emptyList(),
                listOf(SyncSkippedBook("p", id, "未公开的错误明细", "UNSUPPORTED_ARCHIVE_LAYOUT")))
            val summaries = sessions.map { (remote, s) -> SyncManifestSession(remote, "app", s.title, s.model, s.archived,
                1, s.nodes.size, s.headMsgId, s.updatedAtMs, s.headMsgId) }
            val book = SyncManifestBook(id, "p", "rich_tri_v2", "", "标题", "", "", null, "", "", 7, "", "", rev,
                manifestHashes, "", 0, "", "", emptyList(), summaries, "", "", "", false, emptyList(), 10)
            return SyncManifestResponse(true, 1, "gw", 10, listOf(onWire(book, manifestLayout)), emptyList())
        }

        override suspend fun fetchBundle(request: SyncBundleQuery): SyncBundleResponse {
            queries += request
            if (bundleConflict) throw GatewayArchiveLayoutException(409)
            val unchanged = request.sinceArchiveRev == rev
            val items = request.sessionIds.map { remote ->
                val s = sessions.getValue(remote)
                val messages = s.nodes.map { n -> SyncBundleMessageItem(n.id, n.parentId, n.role, n.text, n.time, n.tsMs,
                    n.sourceDevice, n.isOoc, n.kind, n.tombstone, n.model, n.requestId, n.turnId, "", emptyList(), n.usage, n.saveSummary) }
                SyncBundleSessionItem(remote, "app", s.title, s.model, s.archived, 1, s.createdAtMs, s.updatedAtMs,
                    s.recapSnapshot, s.recapVersion, s.recapStoryDate, s.headMsgId, messages)
            }
            val novel = SyncBundleNovel("", "标题", "", "", null, "", "", 7, "", "", "", "", "", false,
                prefs, moment, highlights, 10)
            val empty = SyncBundleTextBlob("", false)
            val archive = SyncBundleArchive(rev, unchanged, 7, if (unchanged) emptyMap() else changedFiles, emptyList())
            val layout = if (unchanged) laterLayout ?: bundleLayout else bundleLayout
            return onWire(SyncBundleResponse(true, 1, "gw", 10, id, "p", "rich_tri_v2", novel, empty, empty,
                archive, SyncBundleLore("", false, false, emptyList()), SyncBundleSessions(true, items)), layout)
        }

        override suspend fun downloadAssetBlob(downloadPath: String, expectedSha256: String,
            writeBlob: (String, InputStream) -> File): File = error("无图片")
        override suspend fun prepareRelayExport(profileIds: List<String>?): RelayExportPrepareResponse = error("无中转")
        override suspend fun claimRelayExport(exportToken: String, confirmPhrase: String): RelayExportClaimResponse = error("无中转")
    }
}
