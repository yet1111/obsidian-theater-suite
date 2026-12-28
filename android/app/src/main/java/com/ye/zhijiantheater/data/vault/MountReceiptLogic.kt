package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.*
import kotlinx.serialization.json.Json

internal object MountReceiptLogic {
    private data class Decoded<T>(val value: T, val malformed: Boolean)

    fun build(
        projections: List<VaultPromptMountProjection>, lore: List<VaultLoreEntryEntity>,
        episodes: List<VaultEpisodeEntity>, json: Json,
    ): Map<String, MountReceipt> {
        val loreTitles = lore.associate { it.entryId to it.title }
        val episodeTitles = episodes.asSequence()
            .filter { it.status == EpisodeStatus.READY }
            .mapNotNull { row ->
                EpisodeContent.decodeOrNull(row.payloadJson.orEmpty())?.title?.let {
                    (row.cardId to row.revision) to it
                }
            }.toMap()
        return projections.mapNotNull { row ->
            receipt(row, loreTitles, episodeTitles, json)?.let { row.assistantMsgId to it }
        }.toMap()
    }

    private fun receipt(
        row: VaultPromptMountProjection,
        loreTitles: Map<String, String>,
        episodeTitles: Map<Pair<String, Long>, String>,
        json: Json,
    ): MountReceipt? {
        val lore = decodeStrings(row.injectedLoreIdsJson, json)
        val refs = decodeRefs(row.injectedMemoryRefsJson, json)
        val core = coreState(row.injectedCoreStateHash)
        val corrupted = lore.malformed || refs.malformed
        if (!corrupted && lore.value.isEmpty() && refs.value.isEmpty() && core == MountReceiptCore.NONE) return null
        val reasons = linkedSetOf<String>()
        if (corrupted) reasons += "offline_snapshot_corrupted"
        reasons += "offline_notes_unstructured"
        val loreItems = lore.value.map { id ->
            val title = loreTitles[id]?.takeIf(String::isNotBlank) ?: id.also {
                reasons += "offline_lore_title_unobserved"
            }
            MountLoreItem(id, title, MountDelivery.INJECTED)
        }
        val episodeItems = refs.value.map { ref ->
            val title = episodeTitles[ref.cardId to ref.revision]?.takeIf(String::isNotBlank) ?: run {
                reasons += "offline_episode_title_unobserved"
                "${ref.cardId}@${ref.revision}"
            }
            val delivery = if (episodeTitles.containsKey(ref.cardId to ref.revision)) {
                MountDelivery.INJECTED
            } else MountDelivery.UNKNOWN
            MountEpisodeItem(ref.cardId, ref.revision, title, delivery)
        }
        val coverage = MountReceiptCoverage.PARTIAL
        val guards = buildList {
            add("assistant_only")
            add("no_model_use_claim")
            if (core == MountReceiptCore.CLEARED) add("core_clear_delivery")
        }
        return MountReceipt(
            coverage = coverage, lore = loreItems, episodes = episodeItems, core = core,
            guards = guards, unobservedReasons = reasons.toList(),
        )
    }

    private fun coreState(hash: String): MountReceiptCore = when {
        hash.isBlank() -> MountReceiptCore.NONE
        hash == LocalPromptCacheLogic.sha256Hex(CoreMemoryFoldLogic.CORE_CLEARED_NOTICE) -> MountReceiptCore.CLEARED
        else -> MountReceiptCore.INJECTED
    }

    private fun decodeStrings(raw: String, json: Json): Decoded<List<String>> {
        if (raw.isBlank() || raw.trim() == "[]") return Decoded(emptyList(), false)
        return try {
            Decoded(json.decodeFromString<List<String>>(raw).filter(String::isNotBlank).distinct(), false)
        } catch (_: IllegalArgumentException) {
            Decoded(emptyList(), true)
        }
    }

    private fun decodeRefs(raw: String, json: Json): Decoded<List<EpisodeRef>> {
        if (raw.isBlank() || raw.trim() == "[]") return Decoded(emptyList(), false)
        return try {
            val refs = json.decodeFromString<List<EpisodeRef>>(raw)
                .filter { it.cardId.isNotBlank() }.distinctBy { it.cardId to it.revision }
            Decoded(refs, false)
        } catch (_: IllegalArgumentException) {
            Decoded(emptyList(), true)
        }
    }
}
