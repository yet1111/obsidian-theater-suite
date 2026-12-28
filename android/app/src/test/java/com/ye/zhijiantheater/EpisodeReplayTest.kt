package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.RelayProfile
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.relay.*
import com.ye.zhijiantheater.data.vault.*
import com.ye.zhijiantheater.data.workspace.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.toList
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

internal class EpisodeReplayTest : LocalPromptReplayFixture() {
    private val sentinel = "仅幕间卡持有的哨兵词"
    private val payload = EpisodePayload("码头", null, null, sentinel, listOf("沈舟"), emptyList(), listOf(EpisodeEvidence(1, "沈舟")))

    @Test fun capturedProtocolBodiesDifferOnlyInNewUserTextAcrossBothLayouts() = runBlocking {
        val previous = episodeStory(1)
        val (http, captured) = httpClient { _, _ -> sseBody("下一幕") }
        val client = DirectRelayClient(http, json)
        val telemetry = PromptCacheTelemetry()
        for (protocol in DirectRelayProtocol.entries) for (layout in DirectSystemPromptMode.entries) {
            val profile = RelayProfile("p", protocol = protocol.wire, baseUrl = "https://relay.example.com", systemPromptMode = layout.wire)
            for (memory in listOf(EpisodeDelivery(), EpisodeDelivery(sentinel, listOf(EpisodeRef("card", 1))))) {
                val prompt = LocalPromptCacheLogic.resolveFreshTurn(VaultNovelEntity("book1", geminiMd = "设定"), emptyMap(), "",
                    previous, "next", "雨夜", "", listOf(VaultLoreEntryEntity("book1", "l", keywordsJson = """["雨夜"]""", content = "世界书")),
                    emptyMap(), listOf("手动钉"), layout.wire, null, emptyList(), json, memory = memory,
                    coreBlock = if (memory.text.isEmpty()) "" else "活体哨兵")
                val sticky = telemetry.stickyContext("local:test", "book1", "s", prompt.promptVersion, layout.wire)
                val request = DirectRelayRequest(profile, "gemini-4-hydrogen", prompt.systemPrompt, prompt.turns, cacheContext = sticky)
                client.streamChat(request, secretKey).toList()
            }
            val (before, after) = captured.takeLast(2)
            val field = if (protocol == DirectRelayProtocol.GEMINI) "contents" else "messages"
            assertEquals(before - field, after - field)
            val base = before.getValue(field).jsonArray
            val changed = after.getValue(field).jsonArray
            assertEquals(base.dropLast(1), changed.dropLast(1))
            val tail = changed.last().toString()
            assertTrue(tail.indexOf("世界书") < tail.indexOf(sentinel))
            assertTrue(tail.indexOf(sentinel) < tail.indexOf("活体哨兵"))
            assertTrue(tail.indexOf("活体哨兵") < tail.indexOf("手动钉"))
        }
    }

    @Test fun deleteInvalidatesPublishedAndInterruptedSnapshotsBeforeAnyRecoveryHttp() = runBlocking {
        val owner = "local:test"
        val dao = ChapterDao("book1", owner)
        seedBook(dao)
        val nodes = episodeStory(1)
        dao.nodes.addAll(nodes)
        dao.upsertSession(VaultSessionEntity("book1", "s", "local", headMsgId = "a1"))
        val replay = MemoryPromptReplayDao()
        val (http, posts) = httpClient { n, _ -> if (n == 2) interruptedBody() else sseBody("正文") }
        val (_, creds, drafts) = createEngine(dao, replay, http)
        val episodes = MemoryEpisodeDao()
        val row = VaultEpisodeEntity(owner, "book1", "s", "card", "u1", "a1", EpisodeTree.hash(nodes), 1,
            EpisodeStatus.READY, 1, payloadJson = json.encodeToString(payload))
        episodes.occupy(row)
        val background = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val client = DirectRelayClient(http, json)
            val memory = EpisodeMemoryEngine(episodes, dao, replay, VaultTransactionRunner.DIRECT, WorkspaceHolder(Workspace.Local("test")),
                background, creds, client)
            val engine = StandaloneVaultEngine(RoomStandaloneVaultStore(dao, json), creds, client, json, { owner }, drafts,
                promptReplay = replay, memory = memory)
            val model = relayModel(creds)
            engine.streamLocalTurn("book1", "s", "续写", model, "first").toList()
            assertTrue(posts.single().toString().contains(sentinel))
            engine.streamLocalTurn("book1", "s", "续写", model, "interrupted").toList()
            val second = posts.last().getValue("messages").jsonArray
            assertFalse(second.last().toString().contains(sentinel))
            assertTrue(second.dropLast(1).toString().contains(sentinel))
            memory.cards.modify(owner, "book1", "s", "card", 1, null)
            assertTrue(replay.sessions.isNotEmpty() && replay.drafts.isEmpty())
            assertTrue(replay.turns.values.none { sentinel in it.renderedUserText })
            assertEquals(EpisodeStatus.USER_DELETED, episodes.rows.single().status)
            assertNull(episodes.rows.single().payloadJson)
            assertTrue(engine.continueInterruptedDraft("book1", "s", "interrupted").toList().any { it is ChatStreamEvent.Error })
            assertEquals(2, posts.size)
            engine.streamLocalTurn("book1", "s", "新请求", model, "fresh").toList()
            assertEquals(3, posts.size)
            assertFalse(posts.last().toString().contains(sentinel))
        } finally { background.cancel() }
    }

    @Test fun actualKeywordLookupIncludesDoubleCharacterTermsAndTheSixtyFifthCard() = runBlocking {
        val owner = "local:test"
        val story = episodeStory(70)
        val dao = ChapterDao("book1", owner)
        dao.nodes.addAll(story)
        val hashes = EpisodeTree.hashes(story)
        val memories = MemoryEpisodeDao()
        for (i in 1..70) {
            val terms = if (i == 65) listOf("沈舟", "铜钥匙", "abc") else listOf("旧码头")
            memories.occupy(VaultEpisodeEntity(owner, "book1", "s", "card$i", "u$i", "a$i", hashes.getValue("a$i"), 1,
                EpisodeStatus.READY, 1, payloadJson = json.encodeToString(payload.copy(keywords = terms))))
            memories.insertKeywords(terms.map { VaultEpisodeKeywordEntity(owner, "book1", "s", "card$i", it) })
        }
        val draft = VaultTurnDraftEntity(owner, "book1", "s", "r", "t", 1, 0, "normal", "", "", "a70", "next", "reply",
            "沈舟把铜钥匙放回旧码头 ＡＢＣ", "", "", "STREAMING", "", 0)
        val window = LocalPromptCacheLogic.buildReplayWindow(story, emptyList(), json)
        val result = EpisodeRecallLogic.resolve(memories, dao, draft, story, window)
        assertEquals(listOf("card70", "card69", "card68", "card65"), result.refs.map { it.cardId })
    }

    @Test fun evictedResidentIsRedeliveredAndHistoricalCandidateUsesBranchCooldownAndAllKeywords() {
        val story = episodeStory(70)
        val hashes = EpisodeTree.hashes(story)
        val cards = (1..70).map { i ->
            VaultEpisodeEntity("local:test", "book1", "s", "card$i", "u$i", "a$i", hashes.getValue("a$i"), 1,
                EpisodeStatus.READY, 1, payloadJson = json.encodeToString(payload))
        }
        val ref = EpisodeRef("card65", 1)
        val snap = VaultPromptTurnSnapshotEntity("local:test", "book1", "s", "a2", "u2", 1, "投递", "[]", "u1", "", 0,
            json.encodeToString(listOf(EpisodeRef("card70", 1))))
        val window = LocalPromptCacheLogic.buildReplayWindow(story, listOf(snap), json)
        assertFalse(EpisodeRef("card70", 1) in window.activeMemory)
        val hits = window.copy(memoryHits = mapOf(ref to 54))
        fun result(turn: Int) = EpisodeRecallLogic.select(story, cards, mapOf("card65" to 2, "card1" to 1), hits, turn).refs
        assertEquals(listOf("card70", "card69", "card68", "card1"), result(71).map { it.cardId })
        assertEquals(ref, result(72).last())
    }

    @Test fun malformedReadyPayloadIsSkippedWithoutDroppingFollowingCards() = runBlocking {
        val story = episodeStory(7)
        val hashes = EpisodeTree.hashes(story)
        val malformed = listOf("{bad payload", "[]", "null", "42")
        val cards = (1..7).map { i ->
            VaultEpisodeEntity("local:test", "book1", "s", "card$i", "u$i", "a$i", hashes.getValue("a$i"), 1,
                EpisodeStatus.READY, 1, payloadJson = if (i >= 4) malformed[i - 4] else json.encodeToString(payload.copy(
                    title = "卡$i",
                )))
        }

        val result = EpisodeRecallLogic.select(story, cards, emptyMap(), ReplayWindow(
            emptyList(), emptySet(), "", "", "", emptyMap(), false,
        ), 5)

        assertEquals(listOf("card3", "card2", "card1"), result.refs.map { it.cardId })
        assertTrue(result.text.contains("卡3"))
        assertFalse(result.text.contains("card4"))
        val dao = ChapterDao("book1", "local:test")
        dao.nodes.addAll(story)
        dao.upsertSession(VaultSessionEntity("book1", "s", "local", headMsgId = "a7"))
        val draft = VaultTurnDraftEntity(
            "local:test", "book1", "s", "bad-payload", "turn", 1, 0, "normal", "", "", "a7", "u8", "a8",
            "沈舟", "", "model", "STREAMING", "", 8,
        )
        val memoryDao = MemoryEpisodeDao()
        cards.forEach { memoryDao.occupy(it) }
        val resolved = EpisodeRecallLogic.resolve(memoryDao, dao, draft, story, ReplayWindow(
            emptyList(), emptySet(), "", "", "", emptyMap(), false,
        ))
        assertEquals(listOf("card3", "card2", "card1"), resolved.refs.map { it.cardId })
    }

    @Test fun roomStandaloneResolverPersistsMemoryWindowAndHonorsBranchCooldownBudget() = runBlocking {
        val owner = "local:test"
        val dao = ChapterDao("book1", owner)
        seedBook(dao)
        val story = episodeStory(22)
        dao.nodes.addAll(story)
        dao.upsertSession(VaultSessionEntity("book1", "s", "local", model = "", headMsgId = "a22"))
        val replay = MemoryPromptReplayDao()
        val episodes = MemoryEpisodeDao()
        val hashes = EpisodeTree.hashes(story)
        val matching = payload.copy(keywords = listOf("沈舟", "铜钥匙", "拿起", "码头", "回声", "暗锁"))
        for (i in 1..22) {
            episodes.occupy(
                VaultEpisodeEntity(
                    owner, "book1", "s", "card$i", "u$i", "a$i", hashes.getValue("a$i"), 1,
                    EpisodeStatus.READY, i.toLong(), payloadJson = json.encodeToString(
                        if (i == 1) matching else payload.copy(title = "普通卡$i", summary = "普通卡"),
                    ),
                ),
            )
        }
        // Same nodes, different source hash. It must stay out of the real resolver delivery.
        episodes.rows += VaultEpisodeEntity(
            owner, "book1", "s", "staleBranch", "u1", "a1", "wrong-branch-hash", 1,
            EpisodeStatus.READY, 999, payloadJson = json.encodeToString(matching),
        )
        val (http, posts) = httpClient { _, _ -> sseBody("正文") }
        val creds = VaultRelayCredentialStore(temp.newFolder().resolve("relays.enc.json"), testCodec(), json)
        val saved = creds.upsertLocalProfile(
            owner, null, "测试中转", "openai", "https://relay.example.com/v1", secretKey,
            "gemini-4-hydrogen-high", listOf("gemini-4-hydrogen-high"), "auto", null, null, true, "system",
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val client = DirectRelayClient(http, json)
            val memory = EpisodeMemoryEngine(
                episodes, dao, replay, VaultTransactionRunner.DIRECT, WorkspaceHolder(Workspace.Local("test")),
                scope, creds, client,
            )
            val engine = StandaloneVaultEngine(
                RoomStandaloneVaultStore(dao, json), creds, client, json, { owner }, MemoryCardDraftDao(dao, owner),
                promptReplay = replay, memory = memory,
            )
            val model = "relay:${saved.id}:${saved.defaultModel}"
            engine.streamLocalTurn("book1", "s", "沈舟把铜钥匙拿起，回到码头，回声敲着暗锁", model, "room-recall").toList()

            assertEquals(1, posts.size)
            val snapshots = replay.listTurnSnapshots(owner, "book1", "s")
            val memorySnapshot = snapshots.firstOrNull { it.injectedMemoryRefsJson.contains("card1") }
                ?: error("memory refs not persisted: $snapshots")
            val head = requireNotNull(dao.findSession("book1", "s")).headMsgId
            val chain = StandaloneSessionTreeLogic.resolveActiveChain(dao.listMessages("book1", "s"), head)
            val window = LocalPromptCacheLogic.buildReplayWindow(chain, snapshots, json)
            val ref = EpisodeRef("card1", 1)
            assertTrue(ref in window.activeMemory)
            assertEquals(23, window.memoryHits[ref])
            assertTrue(memorySnapshot.renderedUserText.contains(sentinel))

            val replayAfterEviction = window.copy(activeMemory = emptySet())
            val cards = episodes.rows.toList()
            val blocked = EpisodeRecallLogic.select(
                story, cards, mapOf("card1" to 100), replayAfterEviction, 40,
                maxChars = 1600, hashes = hashes,
            )
            val released = EpisodeRecallLogic.select(
                story, cards, mapOf("card1" to 100), replayAfterEviction, 41,
                maxChars = 1600, hashes = hashes,
            )
            assertFalse(ref in blocked.refs)
            assertTrue(ref in released.refs)
            assertTrue(released.text.length + LocalPromptAssembler.EPISODE_HEADER.length <= 1600)
            assertFalse(released.refs.any { it.cardId == "staleBranch" })
        } finally {
            scope.cancel()
        }
    }
}
