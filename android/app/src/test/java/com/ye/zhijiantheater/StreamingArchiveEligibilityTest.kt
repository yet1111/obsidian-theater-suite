package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.StreamSendOptions
import com.ye.zhijiantheater.data.model.SendReceipt
import com.ye.zhijiantheater.data.model.SendReceiptStatus
import com.ye.zhijiantheater.data.model.RequestStatusResponse
import com.ye.zhijiantheater.ui.screens.reader.TimelineItem
import com.ye.zhijiantheater.ui.screens.reader.buildTimelineItems
import com.ye.zhijiantheater.data.model.MessageVariant
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.ui.StreamMessageReducer
import com.ye.zhijiantheater.ui.TurnEditEligibility
import com.ye.zhijiantheater.ui.screens.reader.VariantSwipeLogic
import org.junit.Assert.*
import org.junit.Test
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.flow.update
import com.ye.zhijiantheater.ui.SearchMatcher

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class StreamingArchiveEligibilityTest {
    private val user = TheaterMessage("u", "user", "你来了。")
    private val story = TheaterMessage("a", text = "“我来了。”")
    private val legacy = TheaterMessage("save", text = "已存档至 **`v36`**（Stage 7 · 落地）")
    private val meta = listOf(
        legacy, TheaterMessage("kind", kind = "save"), TheaterMessage("summary", saveSummary = "剧情停点"),
        TheaterMessage("ooc", isOoc = true), TheaterMessage("cmd", text = "((存档))"),
        TheaterMessage("advice", text = "【OOC 支招】建议暂缓。"),
    )

    private fun session(vararg messages: TheaterMessage) =
        TheaterResponse(activeSessionId = "s", activeSource = "app", canSend = true, messages = messages.toList())

    @Test fun lastAssistantNeverTargetsArchiveOrOocEvenWhenItIsTheOnlyReply() {
        for (m in meta) {
            assertNull(m.id, TurnEditEligibility.lastAssistant(session(user, m)))
            assertEquals(m.id, story, TurnEditEligibility.lastAssistant(session(user, story, m)))
        }
    }

    @Test fun lastUserMustBeARealStoryTurnEvenWithAStalePayload() {
        for (m in meta) {
            val command = m.copy(role = "user")
            val book = session(user, story, command)
            assertFalse(m.id, TurnEditEligibility.canEditLastUser(book, command))
            assertTrue(m.id, TurnEditEligibility.canEditLastUser(book, user))
            assertFalse(m.id, TurnEditEligibility.canEditLastUser(book, command.copy(id = user.id)))
        }
    }

    @Test fun pairingSkipsReceiptsAndCommandsAndStopsAtNextStoryUser() {
        for (m in meta) {
            val command = m.copy(id = "cmd2", role = "user")
            assertEquals(story, TurnEditEligibility.pairedAssistantAfter(session(user, m, command, story), "u"))
            assertNull(TurnEditEligibility.pairedAssistantAfter(session(command, story), "cmd2"))
            assertNull(TurnEditEligibility.pairedAssistantAfter(session(user, m, user.copy(id = "u2"), story), "u"))
        }
    }

    @Test fun evenStaleEligibilityCannotArmSwipeOrRegenerateOnNonStoryRows() {
        for (m in meta) {
            val row = m.copy(variants = listOf(MessageVariant("1"), MessageVariant("2")), activeVariantId = "2")
            val caps = VariantSwipeLogic.resolveCapabilities(row, eligible = true, busy = false)
            assertFalse(m.id, caps.canPrev || caps.canNext || caps.canRegenerate)
        }
    }

    @Test fun staleExplicitReplacementCannotOverwriteReceipt() {
        val book = session(user, story, legacy)
        for (mode in listOf("swipe", "edit_last")) {
            val done = ChatStreamEvent.Done("s", "", "save", "新回答", "m", 0, null, mode = mode)
            val result = StreamMessageReducer.apply(book, done, done.text, "m", mode, "save", "r")
            assertEquals(book.messages, result.messages)
        }
    }

    @Test fun replayedSwipeWithoutTargetSkipsTrailingArchive() {
        val book = session(user, story, legacy)
        val done = ChatStreamEvent.Done("s", "", "a", "新回答", "m", 0, null, mode = "swipe")
        val result = StreamMessageReducer.apply(book, done, done.text, "m", "normal", "", "r")
        assertEquals(listOf(user.text, "新回答", legacy.text), result.messages.map { it.text })
    }

    @Test fun directVariantSelectionCannotActivateAReceipt() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        val row = legacy.copy(variants = listOf(MessageVariant("x"), MessageVariant("y")), activeVariantId = "y")
        h.state.update { it.copy(session = it.session.copy(theater = h.theater.copy(messages = listOf(row)))) }
        h.send.selectMessageVariant(row, "x")
        assertNull(h.state.value.session.swipeBusyMsgId)
    }

    @Test fun selectingStoryVariantClearsReceiptUntilRefresh() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        val receipt = com.ye.zhijiantheater.data.model.MountReceipt(channel = "relay")
        val row = TheaterMessage(
            id = "a", role = "assistant", text = "旧正文", activeVariantId = "v1",
            variants = listOf(MessageVariant("v1", "旧正文"), MessageVariant("v2", "新正文")),
            mountReceipt = receipt, mountReceiptBoundMsgId = "v1",
        )
        h.state.update { it.copy(session = it.session.copy(theater = h.theater.copy(
            messages = listOf(TheaterMessage("u", "user", "发言"), row),
        ))) }
        h.send.selectMessageVariant(row, "v2")
        runCurrent()
        val updated = h.state.value.session.theater?.messages?.last()
        assertNull(updated?.mountReceipt)
        assertNull(updated?.mountReceiptBoundMsgId)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun regenerateWithoutStoryNeverReservesAStream() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        h.state.update { it.copy(session = it.session.copy(theater = h.theater.copy(messages = listOf(legacy)))) }
        h.send.swipeRegenerateLastTurn()
        runCurrent()
        assertTrue(h.gateway.calls.none { it.endsWith(":swipe") })
        assertNull(h.send.currentStreamRequestId)
    }

    @Test fun archiveReceiptRemainsSearchableWhenStandaloneOocCommandIsHidden() {
        val command = TheaterMessage("q", "user", "((存档))", kind = "save", isOoc = true)
        val messages = listOf(command, legacy.copy(isOoc = true, kind = "save"), TheaterMessage("q2", "user", "((存档))"))
        assertEquals(listOf("save"), SearchMatcher.match(messages, "存档", showOoc = false))
        assertEquals(listOf("q", "save", "q2"), SearchMatcher.match(messages, "存档", showOoc = true))
    }

    @Test fun implicitSwipeCannotUseAnExplicitReceiptIdFromServer() {
        val book = session(user, story, legacy)
        val done = ChatStreamEvent.Done("s", "", "save", "新回答", "m", 0, null, mode = "swipe")
        assertEquals(book.messages, StreamMessageReducer.apply(book, done, done.text, "m", "normal", "", "r").messages)
    }

    @Test fun resumedStreamNeverTakesThePlaceOfAnArchiveRow() {
        val book = session(user, story, legacy)
        val items = buildTimelineItems(book, book.messages, emptyList(), true, legacy.id)
        assertEquals(book.messages, items.filterIsInstance<TimelineItem.Message>().map { it.message })
        assertEquals("", items.filterIsInstance<TimelineItem.StreamingTurn>().single().targetId)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun oldRetryOptionsCannotRewriteReceiptsOrOocEvenWithModelOverride() = runTest {
        val options = listOf(StreamSendOptions("swipe", targetMsgId = legacy.id), StreamSendOptions("edit_last", targetUserMsgId = "cmd"))
        for (option in options) for (changeModel in listOf(false, true)) {
            val h = Phase2SendOrchestratorTest.Harness(this)
            val rows = listOf(user, story, TheaterMessage("cmd", "user", "((存档))"), legacy)
            h.state.update { it.copy(session = it.session.copy(theater = h.theater.copy(messages = rows))) }
            h.receipts.storeReceipt(SendReceipt("retry", "p", "s", "local", "新正文", SendReceiptStatus.FAILED_RETRYABLE))
            h.gateway.options["retry"] = option
            h.gateway.verify = { RequestStatusResponse(ok = true, requestId = it, status = "failed") }
            if (changeModel) h.send.retryPendingSendWithModel("retry", "replacement") else h.send.retryPendingSend("retry")
            runCurrent()
            assertFalse(h.gateway.calls.any { it.startsWith("stream:") || it.startsWith("bind:") })
            assertEquals(rows, h.theater.messages)
            h.assertReleased()
        }
    }

    @Test fun blankTargetNeverMatchesAnonymousArchive() {
        val book = session(legacy.copy(id = ""))
        val done = ChatStreamEvent.Done("s", "", "", "新回答", "m", 0, null, mode = "swipe")
        assertEquals(book.messages, StreamMessageReducer.apply(book, done, done.text, "m", "swipe", "", "r").messages)
    }

    @Test fun latestUnpairedUserDoesNotReplacePreviousStoryAcrossArchive() {
        val book = session(user, story, user.copy(id = "u2"), legacy)
        val done = ChatStreamEvent.Done("s", "", "a2", "新回答", "m", 0, null, mode = "edit_last")
        val updated = StreamMessageReducer.apply(book, done, done.text, "m", "edit_last", story.id, "r")
        assertEquals(book.messages, updated.messages.dropLast(1))
        assertEquals("a2", updated.messages.last().id)
    }

    @Test fun localArchiveAtHeadCannotExposeAnUnreachableBranch() {
        val book = session(user, story, legacy).copy(activeSource = "local")
        assertNull(TurnEditEligibility.lastAssistant(book))
        assertFalse(TurnEditEligibility.canEditLastUser(book, user))
    }

    @Test fun explicitEditResponseCannotMoveToEarlierPairIfItsUserBecameOoc() {
        val command = TheaterMessage("u2", "user", "((存档))")
        val book = session(user, story, command, story.copy(id = "a2"))
        val done = ChatStreamEvent.Done("s", "", "a2", "回答", "m", 0, null, mode = "edit_last",
            activeVariantId = "v", variants = listOf(MessageVariant("v", userText = command.text)))
        val updated = StreamMessageReducer.apply(book, done, done.text, "m", "edit_last", "a2", "r")
        assertEquals(book.messages, updated.messages)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun archiveCommandInStoryEditIsNotSentOrLost() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        h.state.update { it.copy(session = it.session.copy(theater = h.theater.copy(messages = listOf(user, story)))) }
        h.send.startEditLastUserMessage(user)
        h.host.updateComposerText("((存档))")
        h.send.sendMessage()
        runCurrent()
        assertFalse(h.gateway.calls.any { it.startsWith("stream:") })
        assertEquals("((存档))", h.draft.value)
        assertEquals(listOf(user, story), h.theater.messages)
        h.assertReleased()
    }
}
