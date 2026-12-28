package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.vault.EpisodeContent
import com.ye.zhijiantheater.data.vault.EpisodeEvidence
import com.ye.zhijiantheater.data.vault.EpisodePayload
import com.ye.zhijiantheater.data.vault.EpisodeRecallScoring
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

internal class EpisodeRecallScoringTest {
    private fun card(
        id: String,
        keywords: List<String> = emptyList(),
        aliases: List<String> = emptyList(),
        topics: List<String> = emptyList(),
        endTurn: Int = 1,
    ) =
        EpisodeRecallScoring.Candidate(
            id,
            EpisodePayload(
                "标题", null, "地点", "摘要", keywords, emptyList(), listOf(EpisodeEvidence(1, "正文")), aliases, topics,
            ),
            endTurn,
        )

    @Test fun exactEntitiesAndChineseNgramsRecallWithoutAssistantContext() {
        val candidate = card(
            "one",
            keywords = listOf("铜钥匙", "旧码头", "后来", "带回"),
            aliases = listOf("铜钥匙"),
        )
        val scores = EpisodeRecallScoring.score("铜钥匙后来被带回旧码头", listOf(candidate), 2)
        assertTrue(requireNotNull(scores["one"]) >= EpisodeRecallScoring.RECALL_THRESHOLD)
    }

    @Test fun explicitEntityDoesNotMatchANameLikeSuffix() {
        val scores = EpisodeRecallScoring.score("沈舟然已经离开", listOf(card("one", keywords = listOf("沈舟"))), 2)
        assertFalse(scores.containsKey("one"))
    }

    @Test fun singleExplicitEntitySurvivesHistoricalDecay() {
        val payload = card(
            "one",
            aliases = listOf("舟哥"),
            endTurn = 1,
        )
        val candidates = listOf(payload) + (2..4).map { card("filler$it", keywords = listOf("别名$it")) }
        val scores = EpisodeRecallScoring.score("舟哥回到旧码头", candidates, 31)
        assertTrue(requireNotNull(scores["one"]) >= EpisodeRecallScoring.RECALL_THRESHOLD)
    }

    @Test fun sameValueKeepsHighestFieldWeightAndHistoricalOldStillRecalls() {
        val query = "同名实体"
        val candidates = listOf(
            card("alias", aliases = listOf(query), endTurn = 1),
            card("keyword", keywords = listOf(query), endTurn = 1),
            card("place", endTurn = 1).copy(payload = card("place").payload.copy(place = query)),
            card("title", endTurn = 1).copy(payload = card("title").payload.copy(title = query)),
        )
        fun scoreOne(candidate: EpisodeRecallScoring.Candidate): Int {
            val fillers = (1..3).map { card("filler$it", keywords = listOf("填充$it")) }
            val score = EpisodeRecallScoring.score(query, listOf(candidate) + fillers, 1)
            return requireNotNull(score[candidate.cardId])
        }
        val scores = candidates.map(::scoreOne)
        assertTrue(scores[0] > scores[1])
        assertTrue(scores[1] > scores[2])
        assertTrue(scores[2] > scores[3])
        assertTrue(scores[0] >= EpisodeRecallScoring.RECALL_THRESHOLD)
        val merged = card("merged", keywords = listOf(query), aliases = listOf(query))
            .copy(payload = card("merged").payload.copy(title = query, place = query, keywords = listOf(query), aliases = listOf(query)))
        assertEquals(scores[0], scoreOne(merged))
    }

    @Test fun residentNameSuppressionAndCommonTwoCharacterCallRemainSeparate() {
        val resident = (1..4).map { card("resident$it", aliases = listOf("沈舟"), endTurn = 1) }
        val residentScores = EpisodeRecallScoring.score("沈舟来了", resident, 31)
        assertFalse(residentScores.containsKey("resident1"))
        val commonCall = listOf(card("call", aliases = listOf("阿宁"), endTurn = 1)) +
            (2..4).map { card("call-filler$it", keywords = listOf("别名$it")) }
        assertTrue(EpisodeRecallScoring.score("阿宁回来了", commonCall, 31).containsKey("call"))
    }

    @Test fun ngramCapAndAsciiWordBoundariesAreEnforced() {
        val ngramOnly = card("ngrams", topics = listOf("甲乙丙丁戊己庚辛壬癸"))
        assertFalse(EpisodeRecallScoring.score("甲乙丙丁戊己庚辛壬癸", listOf(ngramOnly), 1).containsKey("ngrams"))
        val ascii = listOf(card("ascii", aliases = listOf("abc")))
        assertFalse(EpisodeRecallScoring.score("xabc", ascii, 1).containsKey("ascii"))
        assertFalse(EpisodeRecallScoring.score("abc_", ascii, 1).containsKey("ascii"))
        assertTrue(EpisodeRecallScoring.score("abc!", ascii, 1).containsKey("ascii"))
    }

    @Test fun lowInformationTwoCharacterWordCannotCrossThresholdAlone() {
        assertFalse(EpisodeRecallScoring.score("这个", listOf(card("one", topics = listOf("这个"))), 1).containsKey("one"))
    }

    @Test fun olderRowsDecayButRemainEligibleWhenEvidenceIsStrong() {
        val query = "沈舟 铜钥匙 旧码头"
        val freshCard = card("fresh", keywords = listOf("沈舟", "铜钥匙", "旧码头"), endTurn = 70)
        val oldCard = card("old", keywords = listOf("沈舟", "铜钥匙", "旧码头"), endTurn = 1)
        val fresh = EpisodeRecallScoring.score(query, listOf(freshCard), 71)
        val old = EpisodeRecallScoring.score(query, listOf(oldCard), 71)
        assertTrue(fresh.containsKey("fresh"))
        assertTrue(old.containsKey("old"))
        assertTrue((fresh["fresh"] ?: 0) >= (old["old"] ?: 0))
    }

    @Test fun legacyNullMetadataDecodesToEmptyAndRenderOmitsNewFields() {
        val legacy = """
            {"title":"标题","time":null,"place":null,"summary":"摘要","keywords":[],"openThreads":[],
            "evidence":[{"floor":1,"quote":"正文"}],"aliases":null,"topics":null}
        """.trimIndent()
        val payload = EpisodeContent.decode(legacy)
        assertEquals(emptyList<String>(), payload.aliases)
        assertEquals(emptyList<String>(), payload.topics)
        assertFalse(payload.render().contains("aliases"))
        assertFalse(Json.encodeToString(payload).contains("\"aliases\":null"))
    }
}
