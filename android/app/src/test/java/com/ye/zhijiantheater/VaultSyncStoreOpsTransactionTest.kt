package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.prologue.*
import com.ye.zhijiantheater.data.savecore.SaveCore
import com.ye.zhijiantheater.data.vault.*
import com.ye.zhijiantheater.data.workspace.Workspace
import kotlinx.coroutines.flow.last
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class VaultSyncStoreOpsTransactionTest {
    @get:Rule val temp = TemporaryFolder()
    private val dao = ChapterDao()
    private val tx = CountingRunner()
    private val sync = VaultSyncStoreOps(dao, tx)
    private val owner = Workspace.Local("reader").ownerKey
    private val book get() = PrologueCatalog.books.first()
    private val sid get() = "local_${book.bookId}"

    private class CountingRunner : VaultTransactionRunner {
        private var entries = 0
        private var completed = 0
        private var failure: Throwable? = null

        override suspend fun inTransaction(block: suspend () -> Unit) {
            entries++
            runCatching { block() }.onFailure { failure = it }.getOrThrow()
            completed++
        }

        suspend fun <T> expect(count: Int = 1, operation: suspend () -> T): T {
            val started = entries
            val finished = completed
            val result = operation()
            assertEquals(count, entries - started)
            assertEquals(count, completed - finished)
            return result
        }

        suspend fun assertPropagates(type: Class<out Throwable>, operation: suspend () -> Unit) {
            val started = entries
            val finished = completed
            failure = null
            val thrown = runCatching { operation() }.exceptionOrNull()
            assertTrue(type.isInstance(thrown))
            // withContext can recover a coroutine stack by copying the exception with the original as its cause.
            assertEquals(failure?.message, thrown?.message)
            assertTrue(generateSequence(thrown) { it.cause }.any { it === failure })
            assertEquals(started + 1, entries)
            assertEquals(finished, completed)
        }
    }

    @Test fun pushAndPullCommitWatermarksAnchorsAndPromotions() = runBlocking {
        val local = "local_000000000001"
        val remote = VaultPushLogic.remoteSessionId("p", local)
        val session = VaultSessionEntity("p", local, "local", headMsgId = "m", messageCount = 1)
        val message = VaultMessageEntity("p", local, "m", role = "assistant", text = "开场")
        dao.replaceSessionMessages(session, listOf(message))
        assertTrue(tx.expect { sync.savePhoneReadingAnchor("p", local, "gw", ReadingAnchor(updatedAt = 3)) })
        val request = tx.expect { sync.sessionRequests("p", "gw") }.single()
        assertEquals(request, tx.expect { sync.pushRequests("p", "gw") }.single())
        val receipt = SyncPushSessionReceipt(local, remote, "m", 1)
        val response = SyncPushResponse(true, 1, "gw", "p", "p", listOf(receipt))
        tx.expect { sync.acknowledge(request, response, "gw") }
        assertNotNull(dao.vaultState(VaultPushLogic.sessionPrefix("p") + local))
        val pulled = session.copy(sessionId = remote, source = "app") to listOf(message.copy(sessionId = remote))
        val write = VaultBookWrite(dao.book, emptyList(), emptySet(), listOf(pulled), null, emptyList())
        val result = tx.expect { sync.commitBundle("p", write, emptyList(), setOf(remote), "gw") }
        assertEquals(remote, result.promotedSessions.single().remoteSessionId)
        assertEquals(remote, sync.promotedSessionId("p", local))
        assertNull(dao.vaultState(VaultPushLogic.sessionPrefix("p") + local))
        tx.assertPropagates(IllegalArgumentException::class.java) {
            sync.commitBundle("p", null, emptyList(), emptySet(), "other")
        }
        assertNotNull(dao.findSession("p", remote))
    }

    @Test fun localSaveAndArchiveRequestsUseTheSameTurnProjection() = runBlocking {
        val session = VaultSessionEntity("p", "local_s", "local", headMsgId = "m", messageCount = 1)
        val message = VaultMessageEntity("p", session.sessionId, "m", role = "user", text = "开门")
        dao.replaceSessionMessages(session, listOf(message))
        val files = mapOf("record.md" to "手机存档")
        val head = VaultArchiveSnapshotEntity(
            "p", SaveCore.canonicalRev(files),
            parentRev = dao.book.archiveRev,
            filesJson = Json.encodeToString(files),
            sourceDevice = "android",
            coveredTurnRefsJson = """["m"]""",
            envelopeJson = "{}",
        )
        val saved = dao.book.copy(archiveRev = head.rev)
        val next = session.copy(headMsgId = "save", messageCount = 2)
        val messages = listOf(message.copy(msgId = "save", parentId = "m", role = "assistant", kind = "save"))
        assertTrue(tx.expect { sync.commitLocalArchiveSave("p", head.parentRev, saved, head, next, messages) })
        assertEquals(head.rev, dao.currentArchiveRev("p"))
        val request = tx.expect { sync.archiveRequests("p", "gw") }.single()
        val commit = requireNotNull(request.archive).commits.single()
        assertEquals(listOf(SyncPushTurnItem("m", "user", "开门")), commit.coveredTurns)
        val store = RoomStandaloneVaultStore(dao, Json, tx)
        assertFalse(tx.expect { store.commitLocalArchiveSave("p", head.parentRev, saved, head, next, messages) })
    }

    @Test fun inventoryRecordsLegacyForkAndAdoptionRetainsPhoneHistory() = runBlocking {
        val mac = dao.currentArchiveSnapshot("p")
        val files = mapOf("record.md" to "手机分支")
        val phone = mac.copy(
            rev = SaveCore.canonicalRev(files),
            parentRev = mac.rev,
            filesJson = Json.encodeToString(files),
            sourceDevice = "android",
        )
        dao.putArchiveSnapshotAsHead(phone)
        val inventory = tx.expect { sync.inventory("p", "gw") }
        assertEquals(phone.rev, inventory.fork?.phoneHeadRev)
        assertEquals(inventory.fork, sync.fork("p"))
        assertTrue(tx.expect { sync.forkDocument("p", "gw") }.content.contains("手机分支"))
        assertTrue(tx.expect { sync.adoptMacArchiveHead("p", "gw") })
        assertEquals(mac.rev, dao.currentArchiveRev("p"))
        assertEquals("android_fork", dao.snapshot("p", phone.rev)?.sourceDevice)
        assertNull(sync.fork("p"))
    }

    @Test fun bookMutationsValidateAndWriteInsideTransactions() = runBlocking {
        val mutations = VaultBookMutationOps(dao, tx)
        val item = HighlightItem(id = "kept", text = "这段")
        assertTrue(tx.expect { mutations.updateOwnedPref("p", "gw", TheaterPrefChange.Backdrop(true), 1) })
        assertTrue(dao.book.bgEnabled)
        assertTrue(tx.expect { mutations.updateOwnedHighlight("p", "gw", item, true, 2) })
        assertEquals(listOf(item), Json.decodeFromString<List<HighlightItem>>(dao.book.highlightsJson))
        tx.assertPropagates(IllegalArgumentException::class.java) {
            mutations.updateOwnedHighlight("p", "gw", item.copy(id = ""), true, 3)
        }
        assertEquals(2L, dao.book.lastUpdatedMs)
    }

    @Test fun failedCommitCannotReportASuccessfulWrite() = runBlocking {
        val failure = IllegalStateException("commit failed")
        val runner = VaultTransactionRunner { block ->
            assertFalse(dao.book.bgEnabled)
            block()
            assertTrue(dao.book.bgEnabled)
            throw failure
        }
        val mutations = VaultBookMutationOps(dao, runner)
        val result = runCatching { mutations.updateOwnedPref("p", "gw", TheaterPrefChange.Backdrop(true), 1) }
        assertSame(failure, result.exceptionOrNull())
    }

    @Test fun prologueWritesCommitOncePerBookAndOncePerAction() = runBlocking {
        org.junit.Assume.assumeTrue(PrologueCatalog.books.isNotEmpty())
        val seeder = LocalPrologueSeeder(dao, VaultBlobStore(temp.newFolder()), Json, txRunner = tx)
        tx.expect(PrologueCatalog.books.size) { seeder.ensureSeeded(owner) }
        tx.expect(0) { seeder.ensureSeeded(owner) }
        val engine = ProloguePlaybackEngine(dao, Json, txRunner = tx)
        val choice = book.nodes.getValue(book.rootNodeId).choices.first()
        val done = tx.expect { engine.playChoice(owner, book.bookId, sid, choice.id, "turn", 0).last() }
        assertTrue(done is ChatStreamEvent.Done)
        assertEquals(3, dao.listMessages(book.bookId, sid).size)
        tx.expect { engine.markHandedOff(owner, book.bookId, sid) }
        assertTrue(requireNotNull(engine.status(owner, book.bookId, sid, false)).handedOff)
        assertTrue(tx.expect { seeder.resetPrologueSession(owner, book.bookId) })
        assertEquals(1, dao.listMessages(book.bookId, sid).size)
        assertFalse(requireNotNull(engine.status(owner, book.bookId, sid, false)).handedOff)
    }

    @Test fun prologueConflictsEscapeTheTransactionBeforeCompletion() = runBlocking {
        org.junit.Assume.assumeTrue(PrologueCatalog.books.isNotEmpty())
        val blobs = VaultBlobStore(temp.newFolder())
        val seeder = LocalPrologueSeeder(dao, blobs, Json, txRunner = tx)
        seeder.ensureSeeded(owner)
        val engine = ProloguePlaybackEngine(dao, Json, txRunner = tx)
        val choice = book.nodes.getValue(book.rootNodeId).choices.first()
        val key = prologueProgressKey(owner, book.bookId, sid)
        val progress = requireNotNull(dao.vaultState(key))
        tx.assertPropagates(IllegalStateException::class.java) {
            engine.playChoice(owner, book.bookId, sid, choice.id, "stale", 0).onEach {
                if (it is ChatStreamEvent.Session) dao.putVaultState(progress.copy(updatedAt = progress.updatedAt + 1))
            }.last()
        }
        assertEquals(1, dao.listMessages(book.bookId, sid).size)
        val other = ChapterDao(book.bookId, owner)
        val backfill = LocalPrologueSeeder(other, blobs, Json, assetOpener = { "cover".byteInputStream() }, txRunner = tx)
        tx.assertPropagates(IllegalStateException::class.java) { backfill.ensureSeeded(owner) }
        assertTrue(other.listAssets(book.bookId).isEmpty())
    }
}
