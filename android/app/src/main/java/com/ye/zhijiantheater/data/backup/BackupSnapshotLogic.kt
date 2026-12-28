package com.ye.zhijiantheater.data.backup

import com.ye.zhijiantheater.data.local.VaultBookPersonaBindingEntity
import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.model.HighlightItem
import com.ye.zhijiantheater.data.model.StoryMoment
import com.ye.zhijiantheater.data.model.TheaterPrefs
import com.ye.zhijiantheater.data.persona.bindingsByBook
import com.ye.zhijiantheater.data.workspace.Workspace
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

internal fun snapshotBindings(
    owner: String, novels: List<VaultNovelEntity>, rows: List<VaultBookPersonaBindingEntity>,
): List<BackupBookPersonaBinding> {
    val byBook = bindingsByBook(rows, novels.associate { it.legacyProjectId to it.bookId })
    return novels.mapNotNull { novel ->
        val row = byBook[novel.bookId] ?: return@mapNotNull null
        BackupBookPersonaBinding(novel.bookId.removePrefix("$owner:"), row.mode, row.personaId, row.updatedAtMs)
    }
}

// 同步保留这三个原始 JSON 字段。只在 Mac 导出端沿用网关的 null 默认值，随后仍走严格的元数据投影。
private val macMetadata = Json(sourceJson) { coerceInputValues = true }

private inline fun <reified T> normalizeMacDefaults(raw: String): String {
    if ("null" !in raw) return raw
    return try {
        sourceJson.decodeFromString<T>(raw)
        raw
    } catch (_: SerializationException) {
        Json.encodeToString(macMetadata.decodeFromString<T>(raw))
    }
}

internal fun VaultNovelEntity.snapshotNovel(workspace: Workspace): BackupNovel {
    val prefix = "${workspace.ownerKey}:"
    val novel = portable().copy(bookId = bookId.removePrefix(prefix), legacyProjectId = legacyProjectId.removePrefix(prefix))
    if (workspace !is Workspace.Mac) return novel
    return novel.copy(
        prefsJson = normalizeMacDefaults<TheaterPrefs>(prefsJson),
        momentJson = momentJson?.let { normalizeMacDefaults<StoryMoment?>(it) },
        highlightsJson = normalizeMacDefaults<List<HighlightItem>>(highlightsJson),
    )
}
