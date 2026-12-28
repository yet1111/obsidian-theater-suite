package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.*
import kotlinx.serialization.Serializable

@Serializable internal data class EpisodeRef(val cardId: String, val revision: Long)
internal data class EpisodeDelivery(val text: String = "", val refs: List<EpisodeRef> = emptyList())

internal object EpisodeRecallLogic {
    fun select(
        path: List<VaultMessageEntity>, cards: List<VaultEpisodeEntity>, scores: Map<String, Int>,
        window: ReplayWindow, turn: Int, maxChars: Int = 1600, suppressed: Set<String> = emptySet(),
        hashes: Map<String, String> = EpisodeTree.hashes(path),
    ): EpisodeDelivery {
        if (cards.isEmpty() || path.isEmpty()) return EpisodeDelivery()
        val pairs = EpisodeTree.pairs(path)
        val starts = pairs.mapIndexed { i, pair -> pair.first.msgId to (i + 1) }.toMap()
        val ends = pairs.mapIndexed { i, pair -> pair.second.msgId to (i + 1) }.toMap()
        val eligible = cards.mapNotNull { card ->
            val first = starts[card.startUserId]
            val last = ends[card.endAssistantId]
            if (first == null || last == null || first > last || card.status != EpisodeStatus.READY ||
                card.sourceHash != hashes[card.endAssistantId]
            ) return@mapNotNull null
            val payload = card.payloadJson?.let(EpisodeContent::decodeOrNull) ?: return@mapNotNull null
            card to payload
        }.sortedWith(compareByDescending<Pair<VaultEpisodeEntity, EpisodePayload>> { it.first.endAssistantId.let(ends::getValue) }
            .thenBy { it.first.cardId })
        fun absent(card: VaultEpisodeEntity) = EpisodeRef(card.cardId, card.revision) !in window.activeMemory
        val earlier = eligible.drop(3).filter { (card, _) ->
            val lastHit = window.memoryHits[EpisodeRef(card.cardId, card.revision)]
            absent(card) && card.cardId in scores && (lastHit == null || turn - lastHit >= 18)
        }.sortedByDescending { scores[it.first.cardId] }.take(1)
        val refs = mutableListOf<EpisodeRef>()
        val text = buildString {
            for ((card, payload) in eligible.take(3).filter { absent(it.first) } + earlier) {
                val body = payload.render(suppressed)
                val header = LocalPromptAssembler.EPISODE_HEADER.length + 1
                if (header + length + body.length + (if (isEmpty()) 0 else 1) > maxChars) continue
                if (isNotEmpty()) append('\n')
                append(body)
                refs.add(EpisodeRef(card.cardId, card.revision))
            }
        }
        return EpisodeDelivery(text, refs)
    }

    suspend fun resolve(
        episodes: VaultEpisodeDao, dao: VaultDao, row: VaultTurnDraftEntity, prior: List<VaultMessageEntity>,
        window: ReplayWindow, maxChars: Int = 1600, suppressed: Set<String> = emptySet(), proof: ChainProof? = null,
    ): EpisodeDelivery {
        if (prior.isEmpty()) return EpisodeDelivery()
        val cards = episodes.list(row.ownerKey, row.bookId, row.sessionId)
        if (cards.isEmpty()) return EpisodeDelivery()
        val valid = proof ?: StrictChainProofLogic.verify(dao.listMessages(row.bookId, row.sessionId), row.expectedHeadMsgId, prior)
        val path = (valid as? ChainProof.ValidPrefix)?.priorPath ?: return EpisodeDelivery()
        val turn = path.count { it.isStoryNode() && it.role == "user" } + 1
        val pairs = EpisodeTree.pairs(path)
        val starts = pairs.mapIndexed { index, pair -> pair.first.msgId to (index + 1) }.toMap()
        val ends = pairs.mapIndexed { index, pair -> pair.second.msgId to (index + 1) }.toMap()
        val hashes = valid.hashes
        val candidates = cards.mapNotNull { card ->
            val start = starts[card.startUserId]
            val end = ends[card.endAssistantId]
            if (card.status != EpisodeStatus.READY || start == null || end == null || start > end ||
                hashes[card.endAssistantId] != card.sourceHash) return@mapNotNull null
            val raw = card.payloadJson ?: return@mapNotNull null
            val payload = EpisodeContent.decodeOrNull(raw) ?: return@mapNotNull null
            EpisodeRecallScoring.Candidate(card.cardId, payload, end)
        }
        val scores = EpisodeRecallScoring.score(row.userText.take(1500), candidates, turn)
        return select(path, cards, scores, window, turn, maxChars, suppressed, valid.hashes)
    }
}
