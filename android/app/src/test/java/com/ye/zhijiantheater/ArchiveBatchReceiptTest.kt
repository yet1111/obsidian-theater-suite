package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.TurnMessageKind
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.network.parseSseEvent
import com.ye.zhijiantheater.ui.ReceiptSyncCoordinator
import com.ye.zhijiantheater.ui.StreamingCoordinator
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ArchiveBatchReceiptTest {
    private val pending = "本批已存档，仍有 7 条待续存，请留在原章节继续发送 ((存档))"

    private fun done(batch: String, updated: Boolean = true, sid: String = "s", body: String = "存档回执") =
        parseSseEvent("done", """{"sessionId":"$sid","text":"$body","archiveUpdated":$updated,"archiveVersion":8$batch}""",
            id = "23") as ChatStreamEvent.Done

    private val partial = ""","archivePartialBatch":true,"archiveRemainingTurns":7"""
    private val complete = ""","archivePartialBatch":false,"archiveRemainingTurns":0"""

    @Test fun decoderDistinguishesBatchAndRemainingCountFromLegacyReceipt() {
        val old = done("")
        assertEquals(23, old.seq)
        assertFalse(old.archivePartialBatch)
        assertEquals(0, old.archiveRemainingTurns)
        assertEquals(old, done(complete))
        assertTrue(done(partial).archivePartialBatch)
        assertEquals(7, done(partial).archiveRemainingTurns)
    }

    @Test fun manualSaveShowsTheBatchCountWithoutReportingFullSuccess() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        h.gateway.source = flowOf(done(partial))
        h.send.sendQuickSave()
        runCurrent()
        assertEquals(listOf(pending), h.toasts)
        assertEquals(listOf("s"), h.loaded)
        assertEquals("我的草稿", h.draft.value)
        h.assertReleased()
    }

    @Test fun optimisticBatchReplyIsOocEvenBeforeTheChapterRefreshFinishes() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        val text = "本批已存档，仍有 7 条剧情待续存。请再次发送 ((存档))。"
        h.gateway.source = flowOf(done(partial, body = text))
        h.send.sendMessage("((存档))")
        runCurrent()
        assertEquals(TurnMessageKind.OOC, TurnMessageKindLogic.classify(h.theater.messages.single { it.text == text }))
        assertEquals("上一轮正文", h.send.extractLastStoryTurn(h.theater))
    }

    @Test fun reattachedInFlightArchiveAlsoNotifiesOnceAndRefreshesOriginalChapter() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        val stream = StreamingCoordinator({}, {}, { null }, { _, _, _, _ -> flowOf(done(partial)) }, {})
        val sync = ReceiptSyncCoordinator(h.host, h.gateway, stream)
        assertTrue(sync.attachTask("p", "s", "task", "req"))
        runCurrent()
        assertEquals(listOf(pending), h.toasts)
        assertEquals(1, h.gateway.calls.count { it == "refresh" })
        assertEquals("s", h.host.desiredSessionId)
        assertTrue(h.gateway.cards.isEmpty())
        assertNull(sync.control.currentStreamRequestId)
    }

    @Test fun malformedBatchMetadataCannotMasqueradeAsLegacyCompletion() = runTest {
        for (fields in listOf(""","archivePartialBatch":{}""", ""","archivePartialBatch":"unknown"""",
            ""","archivePartialBatch":"false"""", ""","archiveRemainingTurns":"0"""",
            ""","archiveRemainingTurns":2147483648""", ""","archiveRemainingTurns":-1""")) {
            val h = Phase2SendOrchestratorTest.Harness(this)
            h.gateway.source = flowOf(done(fields))
            h.start(true)
            runCurrent()
            assertTrue(h.gateway.cards.isEmpty())
            assertEquals(listOf("s"), h.loaded)
            assertTrue(h.state.value.session.pendingReceipts.isEmpty())
            h.assertReleased()
        }
    }

    @Test fun eitherPendingSignalAlonePreventsASealEvenWithPositiveWriteConfirmation() = runTest {
        val cases = listOf(
            ""","archivePartialBatch":true""" to "仍有剧情待续存",
            ""","archiveRemainingTurns":7""" to "仍有 7 条待续存",
            ""","archivePartialBatch":false,"archiveRemainingTurns":7""" to "仍有 7 条待续存",
        )
        for ((fields, expected) in cases) {
            val h = Phase2SendOrchestratorTest.Harness(this)
            h.gateway.source = flowOf(done(fields))
            h.start(true)
            runCurrent()
            assertTrue(h.toasts.single().contains(expected))
            assertEquals(listOf("s"), h.loaded)
            assertTrue(h.gateway.cards.isEmpty())
            assertFalse(h.gateway.calls.any { it.startsWith("create:") || it.startsWith("archive:") })
            h.assertReleased()
        }
    }

    @Test fun sealOnlyWritesAndAdvancesAfterFinalReceipt() = runTest {
        for (archiveOld in listOf(true, false)) {
            val h = Phase2SendOrchestratorTest.Harness(this)
            h.gateway.source = flowOf(done(partial))
            h.send.saveArchiveAndStartNewSession(archiveOld)
            runCurrent()
            assertTrue(h.gateway.cards.isEmpty())
            assertFalse(h.gateway.calls.any { it == "colophon" || it.startsWith("create:") || it.startsWith("archive:") })
            assertEquals("s", h.host.desiredSessionId)
            assertEquals(listOf("s"), h.loaded)
            assertEquals(listOf(pending), h.toasts)
            assertTrue(h.state.value.session.pendingReceipts.isEmpty())
            h.assertReleased()

            h.gateway.source = flowOf(done(complete))
            h.send.saveArchiveAndStartNewSession(archiveOld)
            runCurrent()
            assertEquals(1, h.gateway.cards.size)
            assertEquals(1, h.gateway.calls.count { it.startsWith("create:") })
            assertEquals(archiveOld, h.gateway.calls.any { it == "archive:s:true" })
            h.assertReleased()
        }
    }

    @Test fun noChangeWithPendingTurnsIsNeverALocalAlreadySavedReceipt() = runTest {
        for (fields in listOf(partial, ""","archivePartialBatch":false,"archiveRemainingTurns":2""")) {
            val h = Phase2SendOrchestratorTest.Harness(this)
            val sid = "local_current"
            h.state.update { it.copy(connection = it.connection.copy(standaloneMode = true),
                session = it.session.copy(theater = h.theater.copy(activeSource = "local", activeSessionId = sid))) }
            h.gateway.source = flowOf(done(fields, false, sid, "没有新的剧情轮次"))
            h.start(true)
            runCurrent()
            assertTrue(h.gateway.cards.isEmpty())
            assertFalse(h.gateway.calls.any { it.startsWith("create:") || it.startsWith("archive:") })
            assertEquals(listOf(sid), h.loaded)
            assertFalse(h.toasts.any { "本批已存档" in it })
            h.assertReleased()
        }
    }
}
