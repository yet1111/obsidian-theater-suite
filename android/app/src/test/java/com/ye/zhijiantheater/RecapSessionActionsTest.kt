package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.ui.SessionActionsCoordinator
import com.ye.zhijiantheater.ui.SendOrchestrator
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
internal class RecapSessionActionsTest {
    private val story = TheaterMessage("a", text = "真实末轮")
    private val user = TheaterMessage("u", "user", "准备存档")

    private fun TestScope.harness(
        project: Int?, session: Int?, messages: List<TheaterMessage>, recap: StoryRecap? = null,
    ) = Phase2SendOrchestratorTest.Harness(this).also { h ->
        val book = h.theater.copy(
            project = ProjectMeta("p", version = project), recapVersion = session, messages = messages, recap = recap,
        )
        h.state.update { it.copy(session = it.session.copy(theater = book)) }
    }

    private fun TestScope.create(h: Phase2SendOrchestratorTest.Harness, override: String? = null): String {
        SessionActionsCoordinator(h.host, h.gateway, h.send::extractLastStoryTurn).create(null, false, override)
        runCurrent()
        return h.gateway.calls.single { it.startsWith("create:") }
    }

    @Test fun explicitCreationChecksStoredSessionBeforeForwardingOverrideOrFallback() = runTest {
        assertEquals("create:", create(harness(1, 0, emptyList()), "旧回顾"))
        assertEquals("create:", create(harness(0, 1, listOf(story))))
        assertEquals("create:", create(harness(0, null, emptyList()), "指定回顾"))
        assertEquals("create:", create(harness(1, null, emptyList(), StoryRecap("旧回顾", 0))))
        assertEquals("create:指定回顾", create(harness(1, 1, listOf(story)), "指定回顾"))
    }

    @Test fun manualBlankSessionRetainsValidLegacyFallbackAndUsesRealTextFromAnUpgradedBook() = runTest {
        assertEquals("create:旧书原文", create(harness(null, null, emptyList(), StoryRecap("旧书原文"))))
        assertEquals("create:上回原文", create(harness(1, 1, emptyList(), StoryRecap("上回原文", 1))))
        assertEquals("create:真实末轮", create(harness(1, 0, listOf(story), StoryRecap("旧回顾", 0))))
    }

    @Test fun readOnlyChapterPassesItsOwnRealTextThroughTheNewSessionCallback() = runTest {
        val h = harness(1, 0, listOf(story))
        val current = h.theater.copy(activeSource = "desktop", canSend = false)
        h.state.update { it.copy(session = it.session.copy(theater = current)) }
        val actions = SessionActionsCoordinator(h.host, h.gateway, h.send::extractLastStoryTurn)
        val send = SendOrchestrator(h.host, h.gateway, h.streaming, h.receipts) { archive, recap ->
            actions.create(null, archive, recap)
        }
        send.saveArchiveAndStartNewSession(false)
        runCurrent()
        assertEquals(listOf("create:真实末轮"), h.gateway.calls)
    }

    private fun TestScope.seal(
        project: Int?, session: Int?, next: Int?, messages: List<TheaterMessage> = listOf(user, story),
        confirmed: Boolean? = true,
    ): List<String> {
        val h = harness(project, session, messages, StoryRecap("旧兜底", session))
        val terminal = ChatStreamEvent.Done("s", "", "save", "已存档", "model", 1, null, confirmed, next)
        h.gateway.source = flowOf(terminal)
        h.start(true)
        runCurrent()
        h.assertReleased()
        return h.gateway.calls.filter { it.startsWith("create:") }
    }

    @Test fun confirmedArchiveUsesItsNewVersionOnlyForActualStoryText() = runTest {
        assertEquals(listOf("create:真实末轮"), seal(0, 0, 1))
        assertEquals(listOf("create:"), seal(0, 0, 1, listOf(user)))
        assertEquals(listOf("create:"), seal(0, 1, null))
        assertEquals(listOf("create:"), seal(0, 0, null))
        assertEquals(listOf("create:"), seal(1, 1, 0))
        assertEquals(listOf("create:真实末轮"), seal(null, null, null))
        assertEquals(listOf("create:真实末轮"), seal(1, 0, null))
        assertTrue(seal(0, 0, 1, confirmed = false).isEmpty())
        assertTrue(seal(0, 0, 1, confirmed = null).isEmpty())
    }

    @Test fun automaticFirstSendLeavesRecapSelectionWithTheBackend() = runTest {
        for (version in listOf(0, 1, null)) {
            val h = harness(version, version, emptyList(), StoryRecap("旧回顾", version))
            h.state.update { it.copy(session = it.session.copy(theater = h.theater.copy(activeSessionId = ""))) }
            h.gateway.source = flowOf(
                ChatStreamEvent.Session("new", "", "user", "model"),
                ChatStreamEvent.Done("new", "", "a", "正文", "model", 1, null),
            )
            h.start(false)
            runCurrent()
            assertEquals("create:", h.gateway.calls.single { it.startsWith("create:") })
            assertTrue(h.gateway.calls.any { it.startsWith("stream:") })
            h.assertReleased()
        }
    }

    private fun TestScope.noChangeReceipt(
        project: Int?, session: Int?, text: String = "没有新的剧情轮次",
        source: SessionSource = SessionSource.LOCAL, standalone: Boolean = true,
        updated: Boolean? = false, messages: List<TheaterMessage> = listOf(user, story),
    ): Phase2SendOrchestratorTest.Harness {
        val h = harness(project, session, messages, StoryRecap("旧兜底", session))
        val sid = if (source == SessionSource.LOCAL) "local_current" else "app_current"
        val book = h.theater.copy(activeSessionId = sid, activeSource = source.wire)
        h.state.update { it.copy(connection = it.connection.copy(standaloneMode = standalone),
            session = it.session.copy(theater = book)) }
        h.gateway.source = flowOf(ChatStreamEvent.Done(sid, "", "", text, "model", 0, null, archiveUpdated = updated))
        h.start(true)
        runCurrent()
        h.assertReleased()
        return h
    }

    @Test fun standaloneAlreadySavedRetainsTheKnownVersionAndUsesOnlyTheCurrentStory() = runTest {
        for ((project, session) in listOf(1 to 0, 1 to 1, null to null, 0 to 1, 0 to 0)) {
            val h = noChangeReceipt(project, session)
            val recap = if (project == 0) "" else story.text
            val steps = h.gateway.calls.filter { it == "colophon" || it.startsWith("create:") || it.startsWith("archive:") }
            assertEquals("$project/$session", listOf("colophon", "create:$recap", "archive:local_current:true"), steps)
            assertEquals(story.text, h.gateway.cards.single().closingExcerpt)
            assertEquals(listOf("new"), h.loaded)
        }
        val noStory = noChangeReceipt(1, 1, messages = listOf(user))
        assertEquals("create:", noStory.gateway.calls.single { it.startsWith("create:") })
        assertEquals("", noStory.gateway.cards.single().closingExcerpt)
    }

    @Test fun similarOrUnconfirmedReceiptsAndRemoteChaptersNeverTriggerLocalAlreadySaved() = runTest {
        val rejected = listOf(
            noChangeReceipt(1, 1, text = "没有新的剧情轮次。"),
            noChangeReceipt(1, 1, text = "存档未写入磁盘"),
            noChangeReceipt(1, 1, updated = null),
            noChangeReceipt(1, 1, source = SessionSource.APP, standalone = false),
        )
        for (h in rejected) {
            assertTrue(h.gateway.calls.any { it.startsWith("stream:") })
            assertFalse(h.gateway.calls.any { it.startsWith("create:") || it.startsWith("archive:") })
            assertTrue(h.gateway.cards.isEmpty())
            assertEquals(listOf(h.theater.activeSessionId), h.loaded)
        }
    }
}
