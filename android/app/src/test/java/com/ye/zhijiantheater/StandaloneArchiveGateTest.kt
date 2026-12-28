package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.VaultArchiveSnapshotEntity
import com.ye.zhijiantheater.data.local.VaultMessageEntity
import com.ye.zhijiantheater.data.local.VaultSessionEntity
import com.ye.zhijiantheater.data.model.SendReceipt
import com.ye.zhijiantheater.data.model.SendReceiptStatus
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.relay.DirectRelayClient
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.SaveCore
import com.ye.zhijiantheater.data.vault.RoomStandaloneVaultStore
import com.ye.zhijiantheater.data.vault.StandaloneVaultEngine
import com.ye.zhijiantheater.data.vault.VaultSyncStoreOps
import com.ye.zhijiantheater.ui.SendOrchestrator
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
internal class StandaloneArchiveGateTest : LocalPromptReplayFixture() {
    private val notice = "当前书目为分舱存档，离线金库暂只读存档，请连接 Mac 网关在线存档"
    private val dao = ChapterDao("book1", "local:test")

    private suspend fun install(files: Map<String, String>) {
        val rev = SaveCore.canonicalRev(files)
        dao.book = dao.book.copy(archiveRev = rev, archetype = "rich_tri_v2")
        dao.putArchiveSnapshotAsHead(VaultArchiveSnapshotEntity("book1", rev, true, 7, json.encodeToString(files)))
    }

    @Test fun saverChecksActualHeadBeforeNoTurnsShortcutCredentialsOrNetwork() = runBlocking {
        seedBook(dao)
        val (http, sent) = httpClient { _, _ -> sseBody("走到树下") }
        val (engine, creds) = createEngine(dao, MemoryPromptReplayDao(), http)
        val model = relayModel(creds)
        val sid = requireNotNull(engine.createLocalSession("p1", "第一章", model, "").session).id
        val files = LayeredArchiveFixture.files
        for (parts in listOf(files, files.filterKeys { it == "record.md" || it == "state.json" })) {
            install(parts)
            val snapshots = dao.listArchiveSnapshots("book1")
            val before = dao.listMessages("book1", sid)
            val session = dao.findSession("book1", sid)
            val calls = sent.size
            for (selection in listOf(model, "missing")) {
                val events = engine.streamLocalTurn("p1", sid, "((存档))", selection, "save").toList()
                val failure = events.single() as ChatStreamEvent.Error
                assertEquals(notice, failure.message)
                assertTrue(failure.rolledBack)
            }
            assertEquals(calls, sent.size)
            assertEquals(snapshots, dao.listArchiveSnapshots("book1"))
            assertEquals(before, dao.listMessages("book1", sid))
            assertEquals(session, dao.findSession("book1", sid))
            assertTrue(engine.streamLocalTurn("p1", sid, "看雨", model, "story$calls").toList().last() is ChatStreamEvent.Done)
            assertEquals(calls + 1, sent.size)
        }
    }

    @Test fun disablingLayeredReadingLeavesThePromptAndSnapshotAlone() = runBlocking {
        seedBook(dao)
        install(LayeredArchiveFixture.files + ("near.md" to "独立的近场正文"))
        val head = dao.currentArchiveSnapshot("book1")
        val (http, sent) = httpClient { _, _ -> sseBody("回应") }
        val (_, creds, drafts) = createEngine(dao, MemoryPromptReplayDao(), http)
        val engine = StandaloneVaultEngine(RoomStandaloneVaultStore(dao, json), creds, DirectRelayClient(http, json),
            json, { "local:test" }, drafts, readLayeredArchives = false)
        val model = relayModel(creds)
        val sid = requireNotNull(engine.createLocalSession("p1", "第一章", model, "").session).id
        val view = requireNotNull(engine.readStandaloneTheater("p1", sid, "local", 10))
        assertEquals(ArchiveLayout.LEGACY, view.offlineArchiveLayout)
        assertTrue(engine.streamLocalTurn("p1", sid, "看雨", model).toList().last() is ChatStreamEvent.Done)
        val payload = sent.single().toString()
        assertTrue(payload.contains("停点"))
        assertFalse(payload.contains("独立的近场正文"))
        assertFalse(payload.contains("近场警告"))
        assertEquals(head, dao.currentArchiveSnapshot("book1"))
    }

    @Test fun directCommitRejectsBothLayeredBasesAndLayeredProposalsWithoutMutation() = runBlocking {
        seedBook(dao)
        val session = VaultSessionEntity("book1", "local_x", "local", headMsgId = "a")
        dao.upsertSession(session)
        val message = VaultMessageEntity("book1", "local_x", "s", parentId = "a", text = "((存档))", role = "user")
        val legacy = mapOf("record.md" to "旧停点", "state.json" to """{"state_version":6}""")
        val layered = LayeredArchiveFixture.files
        val store = VaultSyncStoreOps(dao)
        for ((base, next) in listOf(layered to legacy, legacy to layered)) {
            install(base)
            val book = dao.book
            val before = dao.listArchiveSnapshots("book1")
            val rev = SaveCore.canonicalRev(next)
            val head = VaultArchiveSnapshotEntity("book1", rev, true, 8, json.encodeToString(next), parentRev = book.archiveRev)
            assertFalse(store.commitLocalArchiveSave("book1", book.archiveRev, book.copy(archiveRev = rev), head,
                session.copy(headMsgId = message.msgId), listOf(message)))
            assertEquals(before, dao.listArchiveSnapshots("book1"))
            assertEquals(book, dao.book)
            assertEquals(session, dao.findSession("book1", session.sessionId))
            assertTrue(dao.listMessages("book1", session.sessionId).isEmpty())
        }
    }

    @Test fun quickTypedAndRetriedSavesAndSealNeverReserveOrCreateALocalChapter() = runTest {
        seedBook(dao)
        install(LayeredArchiveFixture.files)
        val (http, _) = httpClient { _, _ -> sseBody("回应") }
        val (engine, creds) = createEngine(dao, MemoryPromptReplayDao(), http)
        val model = relayModel(creds)
        val sid = requireNotNull(engine.createLocalSession("p1", "第一章", model, "").session).id
        val view = requireNotNull(engine.readStandaloneTheater("p1", sid, "local", 10))
        assertTrue(view.canSend)
        val h = Phase2SendOrchestratorTest.Harness(this)
        val story = h.theater.messages
        h.host.activeProjectId = view.project.id
        h.host.desiredSessionId = sid
        val send = SendOrchestrator(h.host, h.gateway, h.streaming, h.receipts) { _, _ -> h.gateway.calls += "blank" }
        h.state.update { it.copy(connection = it.connection.copy(standaloneMode = true), session = it.session.copy(theater = view)) }
        send.saveArchiveAndStartNewSession()
        h.state.update { it.copy(session = it.session.copy(theater = view.copy(messages = story))) }
        send.saveArchiveAndStartNewSession()
        send.sendQuickSave()
        h.draft.value = "（（同步归档））"
        send.sendMessage()
        val old = SendReceipt("retry", view.project.id, sid, "old", "((存档))", SendReceiptStatus.FAILED_RETRYABLE)
        h.state.update { it.copy(session = it.session.copy(pendingReceipts = mapOf("retry" to old))) }
        send.retryPendingSend(old.requestId)
        runCurrent()
        assertEquals(List(5) { notice }, h.toasts)
        assertTrue(h.gateway.calls.isEmpty())
        assertTrue(h.gateway.cards.isEmpty())
        assertTrue(h.gateway.persisted.isEmpty())
        assertEquals(old, h.receipt())
        assertEquals("（（同步归档））", h.draft.value)
        h.assertReleased()
    }
}
