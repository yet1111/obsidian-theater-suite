package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.vault.CoreMemoryFoldLogic
import com.ye.zhijiantheater.data.vault.EpisodeEvidence
import com.ye.zhijiantheater.data.vault.EpisodePayload
import com.ye.zhijiantheater.data.vault.LocalPromptCacheLogic
import com.ye.zhijiantheater.data.vault.MountReceiptLogic
import com.ye.zhijiantheater.data.vault.VaultReadModelMapper
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class MountReceiptLogicTest {
    private val json = Json
    private val lore = listOf(VaultLoreEntryEntity("book", "lore1", title = "雨夜档案"))
    private val episode = VaultEpisodeEntity(
        "owner", "book", "session", "card1", "u1", "a1", "hash", 2,
        EpisodeStatus.READY, 1, payloadJson = json.encodeToString(
            EpisodePayload("旧码头", null, null, "钥匙落在门后", emptyList(), emptyList(), listOf(EpisodeEvidence(1, "原文"))),
        ),
    )

    private fun projection(
        id: String,
        loreIds: String = "[\"lore1\"]",
        memory: String = "[{\"cardId\":\"card1\",\"revision\":2}]",
        coreHash: String = "core-hash",
    ) = VaultPromptMountProjection(id, loreIds, memory, coreHash)

    @Test fun structuredReceiptUsesNestedItemsAndExplicitUnknownNotes() {
        val receipt = requireNotNull(MountReceiptLogic.build(listOf(projection("a1")), lore, listOf(episode), json)["a1"])
        assertEquals(1, receipt.version)
        assertEquals("offline", receipt.channel)
        assertEquals(MountReceiptCoverage.PARTIAL, receipt.coverage)
        assertEquals(listOf(MountLoreItem("lore1", "雨夜档案", MountDelivery.INJECTED)), receipt.lore)
        assertEquals(listOf(MountEpisodeItem("card1", 2, "旧码头", MountDelivery.INJECTED)), receipt.episodes)
        assertEquals(MountReceiptCore.INJECTED, receipt.core)
        assertNull(receipt.directorNotes)
        assertTrue("no_model_use_claim" in receipt.guards)
    }

    @Test fun clearedCoreUsesSharedNoticeHashAndIsNotShownAsInjected() {
        val hash = LocalPromptCacheLogic.sha256Hex(CoreMemoryFoldLogic.CORE_CLEARED_NOTICE)
        val receipt = requireNotNull(
            MountReceiptLogic.build(listOf(projection("a1", "[]", "[]", hash)), lore, emptyList(), json)["a1"],
        )
        assertEquals(MountReceiptCore.CLEARED, receipt.core)
        assertTrue("core_clear_delivery" in receipt.guards)
    }

    @Test fun malformedJsonKeepsReceiptAndMarksPartialCoverage() {
        val receipt = requireNotNull(
            MountReceiptLogic.build(listOf(projection("a1", "{bad", "{bad", "")), emptyList(), emptyList(), json)["a1"],
        )
        assertEquals(MountReceiptCoverage.PARTIAL, receipt.coverage)
        assertEquals(MountReceiptCore.NONE, receipt.core)
        assertTrue("offline_snapshot_corrupted" in receipt.unobservedReasons)
    }

    @Test fun malformedJsonWithCoreHashStillReportsCoreAndCorruption() {
        val receipt = requireNotNull(
            MountReceiptLogic.build(listOf(projection("a1", "{bad", "{bad", "core-hash")), emptyList(), emptyList(), json)["a1"],
        )
        assertEquals(MountReceiptCore.INJECTED, receipt.core)
        assertTrue("offline_snapshot_corrupted" in receipt.unobservedReasons)
    }

    @Test fun idsAreDedupedAndOnlyReadyEpisodeCardsResolveTitles() {
        val stale = episode.copy(cardId = "stale", revision = 1, status = EpisodeStatus.STALE)
        val row = projection(
            "a1", "[\"lore1\",\"lore1\",\"\"]",
            "[{\"cardId\":\"card1\",\"revision\":2},{\"cardId\":\"card1\",\"revision\":2},{\"cardId\":\"stale\",\"revision\":1}]",
        )
        val receipt = requireNotNull(MountReceiptLogic.build(listOf(row), lore, listOf(episode, stale), json)["a1"])
        assertEquals(listOf("lore1"), receipt.lore.map { it.id })
        assertEquals(listOf("card1", "stale"), receipt.episodes.map { it.cardId })
        assertEquals("旧码头", receipt.episodes[0].title)
        assertTrue("offline_episode_title_unobserved" in receipt.unobservedReasons)
    }

    @Test fun emptyMountsHideEntryAndMissingProjectionDoesNotInventData() {
        val empty = projection("a0", "[]", "[]", "")
        assertNull(MountReceiptLogic.build(listOf(empty), lore, listOf(episode), json)["a0"])
        assertTrue(MountReceiptLogic.build(emptyList(), lore, listOf(episode), json).isEmpty())
    }

    @Test fun staleReceiptIsHiddenWhenActiveVariantChangesBeforeRefresh() {
        val receipt = requireNotNull(MountReceiptLogic.build(listOf(projection("a1")), lore, listOf(episode), json)["a1"])
        val message = TheaterMessage(
            id = "a1", activeVariantId = "a2", mountReceipt = receipt, mountReceiptBoundMsgId = "a1",
        )
        assertNull(message.visibleMountReceipt)
    }

    @Test fun onlineReceiptContractKeepsAddedReusedItemsUnknownGuardsAndUnboundVisibility() {
        val raw = """
            {
              "version": 1,
              "channel": "online",
              "coverage": "complete",
              "lore": [{"id":"lore1","title":"雨夜档案","delivery":"added"}],
              "episodes": [{"cardId":"card1","revision":2,"title":"旧码头","delivery":"reused"}],
              "core": "injected",
              "directorNotes": {
                "count": 2,
                "items": [
                  {"kind":"rhythm","summary":"保持慢节奏"},
                  {"kind":"deep_session","summary":"沿用深层会话"}
                ]
              },
              "guards": ["assistant_only", "rhythm_anchor", "deep_session"],
              "unobservedReasons": [],
              "futureField": {"kept": true}
            }
        """.trimIndent()
        val onlineJson = Json { ignoreUnknownKeys = true; coerceInputValues = true }
        val receipt = onlineJson.decodeFromString<MountReceipt>(raw)
        assertEquals(MountDelivery.ADDED, receipt.lore.single().delivery)
        assertEquals(MountDelivery.REUSED, receipt.episodes.single().delivery)
        assertEquals(
            listOf(MountDirectorNoteItem("rhythm", "保持慢节奏"), MountDirectorNoteItem("deep_session", "沿用深层会话")),
            receipt.directorNotes?.items,
        )
        assertEquals(0, onlineJson.decodeFromString<MountDirectorNotes>("{\"items\":[]}").count)
        assertEquals(listOf("assistant_only", "rhythm_anchor", "deep_session"), receipt.guards)
        val online = TheaterMessage(id = "a1", role = "assistant", text = "她看向窗外", mountReceipt = receipt)
        assertNotNull(online.visibleMountReceipt)
        assertNotNull(online.copy(mountReceiptBoundMsgId = "").visibleMountReceipt)
        assertNull(online.copy(role = "user").visibleMountReceipt)
        assertNull(online.copy(kind = "save").visibleMountReceipt)
    }

    @Test fun onlineTheaterMessageJsonExcludesTransientReceipt() {
        val receipt = requireNotNull(MountReceiptLogic.build(listOf(projection("a1")), lore, listOf(episode), json)["a1"])
        val encoded = json.encodeToString(TheaterMessage("a1", mountReceipt = receipt))
        assertFalse(encoded.contains("mountReceipt"))
    }

    @Test fun mapperLoadsOnlyCurrentPageAssistantIdsAndProjectsReceipt() = runBlocking {
        val novel = VaultNovelEntity("book", name = "青屿", title = "青屿")
        val session = VaultSessionEntity("book", "s", "local", headMsgId = "a2")
        val messages = listOf(
            VaultMessageEntity("book", "s", "u1", 0, "", "user", "第一问", turnId = "t1"),
            VaultMessageEntity("book", "s", "a1", 1, "u1", "assistant", "第一答", turnId = "t1"),
            VaultMessageEntity("book", "s", "u2", 2, "archive", "user", "第二问", turnId = "t2"),
            VaultMessageEntity("book", "s", "a2", 3, "u2", "assistant", "第二答", turnId = "t2"),
            VaultMessageEntity("book", "s", "b2", 4, "u2", "assistant", "兄弟答", turnId = "t2"),
            VaultMessageEntity("book", "s", "ooc", 5, "a1", "assistant", "幕后", isOoc = true),
            VaultMessageEntity("book", "s", "archive", 6, "ooc", "assistant", "存档", kind = "save"),
        )
        val requested = mutableListOf<List<String>>()
        val clearedHash = LocalPromptCacheLogic.sha256Hex(CoreMemoryFoldLogic.CORE_CLEARED_NOTICE)
        val theater = VaultReadModelMapper.toOfflineTheater(
            novel, emptyList(), listOf(session), "s", "local", { messages }, emptyList(), json, 10,
            standaloneMode = true,
            mountReceiptLoader = { ids ->
                requested += ids
                MountReceiptLogic.build(
                    ids.map { id ->
                        if (id == "a2") projection(id, "{bad", "[]", clearedHash) else projection(id)
                    }, lore, listOf(episode), json,
                )
            },
        )
        assertEquals(listOf(listOf("a1", "a2")), requested)
        val assistant = theater.messages.single { it.id == "a2" }
        assertNotNull(assistant.visibleMountReceipt)
        assertEquals("a2", assistant.mountReceiptBoundMsgId)
        assertEquals(MountReceiptCoverage.PARTIAL, assistant.visibleMountReceipt?.coverage)
        assertEquals(MountReceiptCore.CLEARED, assistant.visibleMountReceipt?.core)
        assertNull(assistant.visibleMountReceipt?.directorNotes)
        assertTrue(assistant.variants.any { it.id == "b2" })
        assertTrue(theater.messages.filter { it.id == "ooc" || it.id == "archive" }
            .all { it.mountReceipt == null })
        assertTrue(theater.messages.none { it.role == "user" && it.mountReceipt != null })
    }

    @Test fun mapperWithNoActiveSessionDoesNotQueryReceiptLoader() = runBlocking {
        var calls = 0
        val theater = VaultReadModelMapper.toOfflineTheater(
            VaultNovelEntity("book"), emptyList(), emptyList(), null, null,
            { emptyList() }, emptyList(), json, 10,
            mountReceiptLoader = { calls++; emptyMap() },
        )
        assertTrue(theater.messages.isEmpty())
        assertEquals(0, calls)
    }
}
