package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.VaultDao
import com.ye.zhijiantheater.data.model.HighlightItem
import com.ye.zhijiantheater.data.model.TheaterPrefChange
import com.ye.zhijiantheater.data.toWirePatch
import kotlinx.serialization.json.*

class VaultBookMutationOps(
    private val dao: VaultDao,
    private val txRunner: VaultTransactionRunner = VaultTransactionRunner.DIRECT,
    private val json: Json = Json,
) {
    suspend fun updateOwnedPref(
        projectId: String,
        owner: String,
        change: TheaterPrefChange,
        now: Long,
    ): Boolean = txRunner.run {
        val novel = dao.findOwnedNovel(projectId, owner) ?: return@run false
        val prefs = json.parseToJsonElement(novel.prefsJson).jsonObject
        val merged = JsonObject(prefs + change.toWirePatch())
        val enabled = merged["bgEnabled"]?.jsonPrimitive?.booleanOrNull ?: novel.bgEnabled
        dao.upsertNovel(novel.copy(prefsJson = merged.toString(), bgEnabled = enabled, lastUpdatedMs = now))
        true
    }

    suspend fun updateOwnedHighlight(
        projectId: String,
        owner: String,
        item: HighlightItem,
        add: Boolean,
        now: Long,
    ): Boolean = txRunner.run {
        val novel = dao.findOwnedNovel(projectId, owner) ?: return@run false
        require(item.id.isNotBlank()) { "缺少珍藏 ID" }
        val rows = json.parseToJsonElement(novel.highlightsJson).jsonArray.filterNot {
            ((it as? JsonObject)?.get("id") as? JsonPrimitive)?.content == item.id
        }
        val next = if (add) rows + json.encodeToJsonElement(item) else rows
        dao.updateNovelHighlightsJson(novel.bookId, JsonArray(next).toString(), now)
        true
    }
}
