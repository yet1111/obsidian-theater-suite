package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.RepoSource
import com.ye.zhijiantheater.data.local.VaultMessageEntity
import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.local.VaultSessionEntity
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.vault.LocalPromptCacheLogic
import com.ye.zhijiantheater.data.vault.VaultReadModelMapper
import com.ye.zhijiantheater.ui.BookInteractionLogic
import com.ye.zhijiantheater.ui.M2ExperienceLogic
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

internal class RecapGuardIntegrationTest : LocalPromptReplayFixture() {

    @Test
    fun mapperKeepsSessionVersionEvidenceWhenHidingVersionZeroRecap() = runBlocking {
        val novel = VaultNovelEntity(
            "book", legacyProjectId = "p", version = 1, stopPoint = "旧停点",
            momentJson = "{\"stopPoint\":\"旧停点\"}",
        )
        val session = VaultSessionEntity(
            "book", "local_s", source = "local", recapSnapshot = "旧回顾", recapVersion = 0,
        )
        val theater = VaultReadModelMapper.toOfflineTheater(
            novel, emptyList(), listOf(session), "local_s", "local", { emptyList() }, emptyList(), json, 80, true,
        )
        assertNull(theater.recap)
        assertEquals(0, theater.recapVersion)
        assertEquals("旧停点", theater.moment?.stopPoint)
        assertNull(BookInteractionLogic.recapMessage(theater))
        val now = 100_000_000L
        val then = now - M2ExperienceLogic.RETURN_RECAP_THRESHOLD_MS
        assertNull(M2ExperienceLogic.buildReturnRecap(theater, then, now))
        val userOnly = theater.copy(messages = listOf(TheaterMessage("u", "user", "继续")), recap = StoryRecap("旧回顾", 1))
        assertNull(M2ExperienceLogic.buildReturnRecap(userOnly, then, now))
        val loaded = VaultReadModelMapper.toOfflineTheater(
            novel, emptyList(), listOf(session), "local_s", "local",
            { listOf(VaultMessageEntity("book", "local_s", "a", role = "assistant", text = "我等你。")) },
            emptyList(), json, 80, true,
        )
        assertEquals(0, loaded.recapVersion)
        val back = requireNotNull(M2ExperienceLogic.buildReturnRecap(loaded, then, now))
        assertEquals("", back.stopPointLine)
        assertEquals("我等你。", back.lastLine)
    }

    @Test
    fun mapperPreservesNonzeroAndUnknownLegacyRecaps() = runBlocking {
        val current = VaultReadModelMapper.toOfflineTheater(
            VaultNovelEntity("book", legacyProjectId = "p", version = 1, stopPoint = "旧停点"),
            emptyList(), listOf(VaultSessionEntity("book", "s", source = "local", recapSnapshot = "上一轮", recapVersion = 1)),
            "s", "local", { emptyList() }, emptyList(), json, 80, true,
        )
        assertEquals("上一轮", current.recap?.text)
        assertEquals("上一轮", BookInteractionLogic.recapMessage(current)?.text)

        val legacy = VaultReadModelMapper.toOfflineTheater(
            VaultNovelEntity(
                "book", legacyProjectId = "p", stopPoint = "旧停点",
                momentJson = "{\"stopPoint\":\"旧停点\"}",
            ),
            emptyList(), listOf(VaultSessionEntity("book", "s", source = "local")),
            "s", "local", { emptyList() }, emptyList(), json, 80, true,
        )
        assertEquals("旧停点", legacy.recap?.text)
        assertEquals("旧停点", BookInteractionLogic.recapMessage(legacy)?.text)
        assertEquals(RecapOrigin.STOP_POINT, legacy.recapOrigin)
        val returnRecap = M2ExperienceLogic.buildReturnRecap(
            legacy, 100_000_000L - M2ExperienceLogic.RETURN_RECAP_THRESHOLD_MS, 100_000_000L,
        )
        assertEquals("旧停点", returnRecap?.stopPointLine)
        assertEquals("", returnRecap?.lastLine)
        assertNull(RecapGuardLogic.context(legacy)?.snapshot)
        assertEquals("上一轮", RecapGuardLogic.context(current)?.snapshot?.text)
    }

    @Test
    fun newerResponseCacheRetainsVaultZeroOnlyForSameBookSourceAndNonblankSession() {
        val vault = TheaterResponse(
            project = ProjectMeta(id = "p", version = 1), activeSessionId = "s", activeSource = "app",
            totalMessages = 1, recapVersion = 0, moment = StoryMoment(stopPoint = "不应带入"),
            messages = listOf(TheaterMessage(tsMs = 1L)),
        )
        val newer = vault.copy(totalMessages = 2, messages = listOf(TheaterMessage(tsMs = 2L)))
        val cached = json.decodeFromString<TheaterResponse>(json.encodeToString(newer))
        assertNull(cached.recapVersion)
        fun select(cache: TheaterResponse, db: TheaterResponse = vault): TheaterResponse {
            val result = requireNotNull(VaultReadModelMapper.pickFresherOfflineTheater(cache, db, 80))
            assertEquals(RepoSource.ResponseCache, result.source)
            return result.data
        }
        assertEquals(0, select(cached).recapVersion)
        assertNull(BookInteractionLogic.recapMessage(select(cached)))
        assertNull(select(cached.copy(project = ProjectMeta("other"))).recapVersion)
        assertNull(select(cached.copy(activeSource = "desktop")).recapVersion)
        assertNull(select(cached.copy(activeSessionId = "other")).recapVersion)
        assertNull(select(cached.copy(activeSessionId = ""), vault.copy(activeSessionId = "")).recapVersion)
    }

    @Test
    fun stateVersionUsesMacZeroSemanticsWithoutParsingStringZeroVariantsAsNumbers() {
        fun rendered(state: String): String = LocalPromptCacheLogic.resolveFreshTurn(
            VaultNovelEntity("book", version = 2, geminiMd = "设定"),
            mapOf("state.json" to "{\"state_version\":$state}"), "", emptyList(), "u", "推门", "旧回顾",
            emptyList(), emptyMap(), emptyList(), "system", null, emptyList(), json,
        ).renderedUserText
        assertFalse(rendered("0").contains("旧回顾"))
        assertFalse(rendered("0.0").contains("旧回顾"))
        assertTrue(rendered("null").contains("旧回顾"))
        assertFalse(rendered("\" 0 \"").contains("旧回顾"))
        assertTrue(rendered("\"00\"").contains("旧回顾"))
        assertTrue(RecapGuardLogic.shouldInjectRecap("旧回顾", projectVersion = 2, stateVersion = "00"))
    }

    @Test
    fun onlyNonblankStoryNodesCanConsumeTheFirstTurnEvenIfReplayTrimsThem() {
        val novel = VaultNovelEntity("book", version = 2, geminiMd = "设定")
        val old = VaultMessageEntity("book", "s", "a", role = "assistant", text = "开场正文")
        fun rendered(prior: List<VaultMessageEntity>) = LocalPromptCacheLogic.resolveFreshTurn(
            novel, emptyMap(), "", prior, "story", "推门", "旧回顾", emptyList(), emptyMap(), emptyList(),
            "system", null, emptyList(), json,
        ).renderedUserText
        assertEquals("推门", rendered(listOf(old)))
        val notStory = listOf(old.copy(isOoc = true), old.copy(tombstone = true), old.copy(kind = "save"), old.copy(text = " "))
        assertTrue("旧回顾" in rendered(notStory))
    }

    @Test
    fun returnRecapKeepsRealStoryLineButDropsVersionZeroStopPoint() {
        val now = 100_000_000L
        val theater = TheaterResponse(
            project = ProjectMeta(version = 1),
            recapVersion = 0,
            moment = StoryMoment(stopPoint = "旧停点"),
            messages = listOf(TheaterMessage(role = "assistant", text = "新正文")),
        )
        val recap = M2ExperienceLogic.buildReturnRecap(
            theater, now - M2ExperienceLogic.RETURN_RECAP_THRESHOLD_MS, now,
        )
        assertEquals("", recap?.stopPointLine)
        assertTrue(recap?.lastLine.orEmpty().contains("新正文"))
    }

    @Test
    fun returnRecapKeepsUnknownLegacyRelationSummary() {
        val now = 100_000_000L
        val theater = TheaterResponse(
            project = ProjectMeta(version = null),
            moment = StoryMoment(relationSummary = "旧书关系摘要"),
        )
        val recap = M2ExperienceLogic.buildReturnRecap(
            theater, now - M2ExperienceLogic.RETURN_RECAP_THRESHOLD_MS, now,
        )
        assertEquals("旧书关系摘要", recap?.stopPointLine)
        assertEquals("", recap?.lastLine)
    }

    @Test
    fun localSessionCreationClearsV0RecapAndCarriesV1Recap() = runBlocking {
        val dao = ChapterDao("book1", "local:test")
        seedBook(dao)
        val (http, _) = httpClient { _, _ -> sseBody("正文") }
        val (engine, creds, _) = createEngine(dao, MemoryPromptReplayDao(), http)
        val model = relayModel(creds)

        dao.book = dao.book.copy(version = 0, stopPoint = "v0停点")
        val v0 = requireNotNull(engine.createLocalSession("p1", "v0", model, "显式旧回顾").session).id
        assertEquals(0, dao.rows.getValue(v0).recapVersion)
        assertEquals("", dao.rows.getValue(v0).recapSnapshot)
        val automatic = requireNotNull(engine.createLocalSession("p1", "首局", model, "").session).id
        assertEquals("", dao.rows.getValue(automatic).recapSnapshot)
        assertEquals(0, dao.rows.getValue(automatic).recapVersion)
        assertNull(requireNotNull(engine.readStandaloneTheater("p1", automatic, "local", 80)).recap)

        dao.book = dao.book.copy(version = 1, stopPoint = "v1停点")
        val v1 = requireNotNull(engine.createLocalSession("p1", "v1", model, "显式新回顾").session).id
        assertEquals(1, dao.rows.getValue(v1).recapVersion)
        assertEquals("显式新回顾", dao.rows.getValue(v1).recapSnapshot)
    }
    @Test fun defaultLocalSessionKeepsTheStopPointSeparateFromPreviousDialogue() = runBlocking {
        val dao = ChapterDao("book1", "local:test")
        seedBook(dao)
        val (http, requests) = httpClient { _, _ -> sseBody("答") }
        val (engine, creds) = createEngine(dao, MemoryPromptReplayDao(), http)
        val model = relayModel(creds)
        val sid = requireNotNull(engine.createLocalSession("p1", "默认", model, "").session).id
        val view = requireNotNull(engine.readStandaloneTheater("p1", sid, "local", 80))
        assertEquals("初始停点", dao.rows.getValue(sid).recapSnapshot)
        assertEquals("初始停点", BookInteractionLogic.recapMessage(view)?.text)
        assertNull(RecapGuardLogic.context(view)?.snapshot)
        val back = requireNotNull(M2ExperienceLogic.buildReturnRecap(view, 1L, 100_000_000L))
        assertEquals("初始停点", back.stopPointLine)
        assertEquals("", back.lastLine)
        assertTrue(engine.streamLocalTurn("p1", sid, "继续", model, "r").toList().last() is ChatStreamEvent.Done)
        assertTrue("初始停点" in requests.single().userTexts().single())
    }

    private fun JsonObject.userTexts() = getValue("messages").jsonArray.map { it.jsonObject }
        .filter { it.getValue("role").jsonPrimitive.content == "user" }
        .map { it.getValue("content").jsonPrimitive.content }

    @Test fun localRunnerHonorsSessionZeroAfterBookUpgradeAndSkipsOocBeforeFirstStory() = runBlocking {
        val dao = ChapterDao("book1", "local:test")
        seedBook(dao)
        val replay = MemoryPromptReplayDao()
        val (http, requests) = httpClient { _, _ -> sseBody("回应") }
        val (engine, creds) = createEngine(dao, replay, http)
        val model = relayModel(creds)
        suspend fun chapter() = requireNotNull(engine.createLocalSession("p1", "章", model, "旧回顾").session).id
        val old = chapter()
        dao.rows[old] = dao.rows.getValue(old).copy(recapVersion = 0)
        suspend fun turn(id: String, text: String) {
            val events = engine.streamLocalTurn("p1", id, text, model, "req_" + requests.size).toList()
            assertTrue(events.last() is ChatStreamEvent.Done)
        }
        turn(old, "向前走")
        assertEquals(listOf("向前走"), requests.last().userTexts())
        val current = chapter()
        turn(current, "（（场外提问））")
        assertEquals(listOf("（（场外提问））"), requests.last().userTexts())
        assertTrue(dao.listMessages("book1", current).all { it.isOoc })
        assertTrue(replay.listTurnSnapshots("local:test", "book1", current).isEmpty())
        turn(current, "向前走")
        val first = requests.last().userTexts().single()
        assertTrue("旧回顾" in first && "场外提问" !in first)
        turn(current, "点头")
        assertEquals(listOf(first, "点头"), requests.last().userTexts())
        val alternate = chapter()
        turn(alternate, "((场外))")
        turn(alternate, "开场三！")
        turn(alternate, "继续")
        assertEquals(listOf("开场三！", "继续"), requests.last().userTexts())
    }

    @Test fun firstTurnSwipesAndEditsFollowTheEffectiveUserTextOnEachBranch() = runBlocking {
        val dao = ChapterDao("book1", "local:test")
        seedBook(dao)
        val (http, requests) = httpClient { i, _ -> sseBody("第" + i + "稿") }
        val (engine, creds) = createEngine(dao, MemoryPromptReplayDao(), http)
        val model = relayModel(creds)
        val sid = requireNotNull(engine.createLocalSession("p1", "首轮", model, "旧回顾").session).id
        suspend fun send(text: String, mode: String = "normal") {
            val head = dao.nodes.lastOrNull()
            val events = engine.streamLocalTurn("p1", sid, text, model, "r" + requests.size, mode = mode,
                targetMsgId = head?.msgId.takeIf { mode == "swipe" },
                targetUserMsgId = head?.parentId.takeIf { mode == "edit_last" }).toList()
            assertTrue(events.last() is ChatStreamEvent.Done)
        }
        send("开始")
        assertEquals("开始", requests.last().userTexts().single())
        send("", "swipe")
        assertTrue(requests.last().userTexts().single().startsWith("开始"))
        send("开始吧", "edit_last")
        assertTrue("旧回顾" in requests.last().userTexts().single())
        send("", "swipe")
        assertTrue("旧回顾" in requests.last().userTexts().single())
        send("默认开场！", "edit_last")
        assertEquals("默认开场！", requests.last().userTexts().single())
        send("走近一步")
        assertEquals(listOf("默认开场！", "走近一步"), requests.last().userTexts())
    }

    @Test fun recoverAndRetryKeepExistingSnapshotAndHistoricalTurnByteForByteAfterVersionChange() = runBlocking {
        for (retry in listOf(false, true)) {
            val dao = ChapterDao("book1", "local:test")
            seedBook(dao)
            val replay = MemoryPromptReplayDao()
            val (http, requests) = httpClient { i, _ -> if (i == 1) interruptedBody() else sseBody("落定") }
            val (engine, creds) = createEngine(dao, replay, http)
            val model = relayModel(creds)
            val sid = requireNotNull(engine.createLocalSession("p1", "断点", model, "旧回顾").session).id
            val result = engine.streamLocalTurn("p1", sid, "推开门", model, "d", listOf("导演备注")).toList()
            assertTrue(result.filterIsInstance<ChatStreamEvent.Error>().single().interruptedDraft)
            val snapshot = requireNotNull(replay.findDraftSnapshot("local:test", "book1", sid, "d"))
            assertTrue("旧回顾" in snapshot.renderedUserText)
            dao.book = dao.book.copy(version = 0)
            dao.rows[sid] = dao.rows.getValue(sid).copy(recapVersion = 0)
            val recovery = if (retry) engine.retryInterruptedDraft("p1", sid, "d")
                else engine.continueInterruptedDraft("p1", sid, "d")
            assertTrue(recovery.toList().last() is ChatStreamEvent.Done)
            assertEquals(requests[0].getValue("messages").jsonArray.toList(), requests[1].getValue("messages").jsonArray.take(2))
            assertEquals(snapshot.renderedUserText, requests[1].userTexts().first())
            assertTrue(engine.streamLocalTurn("p1", sid, "新一轮", model, "next").toList().last() is ChatStreamEvent.Done)
            assertEquals(listOf(snapshot.renderedUserText, "新一轮"), requests[2].userTexts())
        }
    }
}
