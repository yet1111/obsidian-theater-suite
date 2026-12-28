package com.ye.zhijiantheater

import androidx.room.Room
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.vault.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class EpisodeRecallRoomTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val json = Json { ignoreUnknownKeys = true }
    private val owner = "local:room"
    private val book = "room-book"
    private val session = "room-session"

    @Test fun roomRoundTripPreservesMemoryWindowCooldownBranchHashAndBudget() = runBlocking {
        val db = Room.inMemoryDatabaseBuilder(context, OfflineDb::class.java).build()
        try {
            val dao = db.vaultDao()
            val replay = db.vaultPromptReplayDao()
            val episodes = db.vaultEpisodeDao()
            val story = episodeStory().map { it.copy(bookId = book, sessionId = session) }
            val hashes = EpisodeTree.hashes(story)
            dao.upsertNovel(VaultNovelEntity(book, legacyProjectId = "room-project", geminiMd = "固定设定"))
            dao.putVaultState(LocalStateEntity("vault.owner.$book", owner, 1))
            dao.upsertSession(VaultSessionEntity(book, session, source = "local", headMsgId = "a22"))
            dao.upsertMessages(story)

            val matching = EpisodePayload(
                title = "码头回声", time = null, place = "旧码头", summary = "沈舟把铜钥匙带回码头。",
                keywords = listOf("沈舟", "铜钥匙", "拿起", "码头", "回声", "暗锁"),
                openThreads = emptyList(), evidence = listOf(EpisodeEvidence(1, "沈舟开门")),
            )
            val ordinary = EpisodePayload(
                title = "幕间" + "甲".repeat(46), time = "时间" + "乙".repeat(46), place = "地点" + "丙".repeat(46),
                summary = "摘要" + "丁".repeat(118), keywords = listOf("普通卡"),
                openThreads = listOf("伏笔" + "戊".repeat(78), "线索" + "己".repeat(78), "约定" + "庚".repeat(78)),
                evidence = listOf(EpisodeEvidence(1, "沈舟开门")),
            )
            for (i in 1..6) {
                val sourceHash = if (i == 4) "stale-source-hash" else hashes.getValue("a$i")
                val status = if (i == 5) EpisodeStatus.STALE else EpisodeStatus.READY
                episodes.occupy(
                    VaultEpisodeEntity(
                        owner, book, session, "card$i", "u$i", "a$i", sourceHash, 1,
                        status, i.toLong(), payloadJson = json.encodeToString(
                            if (i == 1) matching else ordinary,
                        ),
                    ),
                )
            }

            val ref = EpisodeRef("card1", 1)
            replay.upsertTurnSnapshot(
                VaultPromptTurnSnapshotEntity(
                    owner, book, session, "a17", "u17", 1, "上一轮已投递", "[]", "u1", "", 17,
                    injectedMemoryRefsJson = json.encodeToString(listOf(ref)),
                ),
            )
            assertEquals(book, requireNotNull(dao.findNovel(book)).bookId)
            assertEquals(session, requireNotNull(dao.findSession(book, session)).sessionId)
            val prior = dao.listMessages(book, session)
            assertEquals(story, prior)
            assertEquals(6, episodes.list(owner, book, session).size)
            val snapshots = replay.listTurnSnapshots(owner, book, session)
            assertEquals(1, snapshots.size)
            val window = LocalPromptCacheLogic.buildReplayWindow(prior, snapshots, json)
            assertTrue(ref in window.activeMemory)
            val memoryHit = requireNotNull(window.memoryHits[ref])
            assertEquals(17, memoryHit)
            assertEquals(18, 35 - memoryHit)

            val row = VaultTurnDraftEntity(
                owner, book, session, "room-request", "turn", 1, 0, "normal", "", "", "a22", "u23", "a23",
                "沈舟把铜钥匙拿起，回到码头，回声敲着暗锁", "", "model", "STREAMING", "", 23,
            )
            val delivery = EpisodeRecallLogic.resolve(episodes, dao, row, prior, window)
            assertFalse(delivery.refs.any { it.cardId == "card1" })
            assertFalse(delivery.refs.any { it.cardId == "card4" })
            assertFalse(delivery.refs.any { it.cardId == "card5" })
            assertTrue(delivery.text.length + LocalPromptAssembler.EPISODE_HEADER.length <= 1600)

            val positive = row.copy(userText = "青铜钥匙回到旧码头，码头回声敲着暗锁")
            val unique = matching.copy(keywords = listOf("青铜钥匙"), aliases = listOf("青铜钥匙"))
            val firstCard = episodes.list(owner, book, session).first { it.cardId == "card1" }
            episodes.update(firstCard.copy(payloadJson = json.encodeToString(unique)))
            val positiveWindow = window.copy(activeMemory = emptySet(), memoryHits = emptyMap())
            val recalled = EpisodeRecallLogic.resolve(episodes, dao, positive, prior, positiveWindow)
            assertTrue(recalled.refs.any { it.cardId == "card1" })

            val evicted = window.copy(activeMemory = emptySet())
            val cards = episodes.list(owner, book, session)
            val blocked = EpisodeRecallLogic.select(prior, cards, mapOf("card1" to 100), evicted, 34, hashes = hashes)
            val released = EpisodeRecallLogic.select(prior, cards, mapOf("card1" to 100), evicted, 35, hashes = hashes)
            assertFalse(EpisodeRef("card1", 1) in blocked.refs)
            assertTrue(EpisodeRef("card1", 1) in released.refs)
            assertFalse(released.refs.any { it.cardId == "card4" })
            assertFalse(released.refs.any { it.cardId == "card5" })
            assertTrue(released.text.length + LocalPromptAssembler.EPISODE_HEADER.length <= 1600)
            val budgetCards = cards.map { it.copy(payloadJson = json.encodeToString(ordinary)) }
            val budgeted = EpisodeRecallLogic.select(prior, budgetCards, emptyMap(), evicted, 35, hashes = hashes)
            assertTrue("1600 字预算应跳过至少一张超长卡", budgeted.refs.size < 3)
            assertTrue(budgeted.text.length + LocalPromptAssembler.EPISODE_HEADER.length <= 1600)
        } finally {
            db.close()
        }
    }

    @Test fun roomTrimsActualLongHistoryAndKeepsSiblingSwipeBranchesIsolated() = runBlocking {
        val db = Room.inMemoryDatabaseBuilder(context, OfflineDb::class.java).build()
        try {
            val dao = db.vaultDao()
            val replay = db.vaultPromptReplayDao()
            val episodes = db.vaultEpisodeDao()
            val longBook = "room-long"
            val longSession = "long-session"
            val longStory = (1..50).flatMap { i ->
                val parent = if (i == 1) "" else "a${i - 1}"
                listOf(
                    VaultMessageEntity(longBook, longSession, "u$i", 2 * i - 2, parent, "user", "问".repeat(900)),
                    VaultMessageEntity(longBook, longSession, "a$i", 2 * i - 1, "u$i", "assistant", "答".repeat(900)),
                )
            }
            dao.upsertNovel(VaultNovelEntity(longBook))
            dao.upsertSession(VaultSessionEntity(longBook, longSession, "local", headMsgId = "a50"))
            dao.upsertMessages(longStory)
            val earlyRef = EpisodeRef("early-card", 1)
            for (i in 1..50) {
                replay.upsertTurnSnapshot(
                    VaultPromptTurnSnapshotEntity(
                        owner, longBook, longSession, "a$i", "u$i", 1, "问$i", "[]", "", "", i.toLong(),
                        injectedMemoryRefsJson = if (i == 1) json.encodeToString(listOf(earlyRef)) else "[]",
                    ),
                )
            }
            val trimmed = LocalPromptCacheLogic.buildReplayWindow(
                dao.listMessages(longBook, longSession), replay.listTurnSnapshots(owner, longBook, longSession), json,
            )
            assertTrue(trimmed.turns.size < 100)
            assertTrue(trimmed.turns.sumOf { it.content.length.toLong() } <= LocalPromptAssembler.TARGET_HISTORY_CHARS)
            assertTrue(trimmed.trimAnchorMsgId.isNotBlank())
            assertFalse(earlyRef in trimmed.activeMemory)
            assertEquals(1, trimmed.memoryHits[earlyRef])

            val branchBook = "room-branch"
            val branchSession = "branch-session"
            val common = episodeStory().take(2).map { it.copy(bookId = branchBook, sessionId = branchSession) }
            val main = listOf(
                VaultMessageEntity(branchBook, branchSession, "u2", 2, "a1", "user", "主线提问"),
                VaultMessageEntity(branchBook, branchSession, "a2", 3, "u2", "assistant", "主线回答"),
                VaultMessageEntity(branchBook, branchSession, "a2_alt", 4, "u2", "assistant", "主线替代回答"),
            )
            val sibling = listOf(
                VaultMessageEntity(branchBook, branchSession, "u2b", 2, "a1", "user", "支线提问"),
                VaultMessageEntity(branchBook, branchSession, "a2b", 3, "u2b", "assistant", "支线回答"),
            )
            val all = common + main + sibling
            dao.upsertNovel(VaultNovelEntity(branchBook))
            dao.upsertSession(VaultSessionEntity(branchBook, branchSession, "local", headMsgId = "a2"))
            dao.upsertMessages(all)
            val mainPath = EpisodeTree.chain(all, "a2")
            val siblingPath = EpisodeTree.chain(all, "a2b")
            val mainHash = EpisodeTree.hash(mainPath)
            val siblingHash = EpisodeTree.hash(siblingPath)
            val branchReplay = db.vaultPromptReplayDao()
            val inactiveSwipeRef = EpisodeRef("inactive-swipe", 1)
            branchReplay.upsertTurnSnapshot(
                VaultPromptTurnSnapshotEntity(
                    owner, branchBook, branchSession, "a2_alt", "u2", 1, "主线提问", "[]", "", "", 2,
                    injectedMemoryRefsJson = json.encodeToString(listOf(inactiveSwipeRef)),
                ),
            )
            val payload = json.encodeToString(
                EpisodePayload("支点", null, null, "分支", listOf("沈舟"), emptyList(), listOf(EpisodeEvidence(1, "沈舟"))),
            )
            val mainCard = VaultEpisodeEntity(
                owner, branchBook, branchSession, "main", "u2", "a2", mainHash, 1,
                EpisodeStatus.READY, 1, payloadJson = payload,
            )
            val siblingCard = mainCard.copy(
                cardId = "sibling", startUserId = "u2b", endAssistantId = "a2b", sourceHash = siblingHash,
            )
            episodes.occupy(mainCard)
            episodes.occupy(siblingCard)
            val cards = episodes.list(owner, branchBook, branchSession)
            assertEquals(listOf("u1", "a1", "u2b", "a2b"), siblingPath.map { it.msgId })
            val storedSibling = requireNotNull(cards.singleOrNull { it.cardId == "sibling" })
            assertEquals(EpisodeStatus.READY, storedSibling.status)
            assertEquals(siblingHash, storedSibling.sourceHash)
            assertNotNull(EpisodeContent.decode(requireNotNull(storedSibling.payloadJson)))
            assertEquals(2, EpisodeTree.pairs(siblingPath).size)
            assertEquals("u2b", EpisodeTree.pairs(siblingPath).last().first.msgId)
            assertEquals(siblingHash, EpisodeTree.hashes(siblingPath)["a2b"])
            val siblingWindow = LocalPromptCacheLogic.buildReplayWindow(siblingPath, emptyList(), json)
            assertTrue(siblingWindow.activeMemory.isEmpty())
            val mainWindow = LocalPromptCacheLogic.buildReplayWindow(
                mainPath, branchReplay.listTurnSnapshots(owner, branchBook, branchSession), json,
            )
            assertFalse(inactiveSwipeRef in mainWindow.activeMemory)
            assertTrue(inactiveSwipeRef !in mainWindow.memoryHits)
            assertEquals(
                listOf("main"),
                EpisodeRecallLogic.select(
                    mainPath, cards, emptyMap(), LocalPromptCacheLogic.buildReplayWindow(mainPath, emptyList(), json), 3,
                ).refs.map { it.cardId },
            )
            assertTrue(siblingPath.any { it.msgId == storedSibling.endAssistantId })
            assertFalse(siblingPath.any { it.msgId == "a2" })
            val swipe = StandaloneSessionTreeLogic.resolveSwipeTarget(all, "a2", "a2")
            assertEquals("u2", swipe?.pairedUser?.msgId)
            assertEquals(listOf("u1", "a1"), swipe?.context?.map { it.msgId })
            assertTrue(StandaloneSessionTreeLogic.resolveVariantSwitch(all, "a2", "a2", "a2_alt", json) != null)
        } finally {
            db.close()
        }
    }

    private fun episodeStory(): List<VaultMessageEntity> = (1..22).flatMap { i ->
        val parent = if (i == 1) "" else "a${i - 1}"
        listOf(
            VaultMessageEntity(book, session, "u$i", 2 * i - 2, parent, "user", "沈舟开门"),
            VaultMessageEntity(book, session, "a$i", 2 * i - 1, "u$i", "assistant", "铜钥匙在旧码头"),
        )
    }
}
