package com.ye.zhijiantheater.data.backup

import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.SaveCore
import com.ye.zhijiantheater.data.vault.LoreMatchRuleLogic
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private val portableDevices = setOf("android", "mac", "phone", "desktop", "app", "local")
private val archiveFilenames = ArchiveLayout.LAYERED.fileOrder.toSet()

private val runtimeFields = setOf(
    "ownerkey", "gatewayid", "accesskey", "apikey", "authorization", "envelope", "envelopejson", "downloadpath",
    "relaycredentials", "relaysecrets", "baseurl", "primaryurl", "lanurl",
)

private fun checkStoryDocument(value: JsonElement, depth: Int = 0) {
    require(depth <= 64)
    when (value) {
        is JsonArray -> value.forEach { checkStoryDocument(it, depth + 1) }
        is JsonObject -> value.forEach { (key, element) ->
            require(key.lowercase().replace("-", "").replace("_", "") !in runtimeFields) { "剧情文件含运行态字段" }
            checkStoryDocument(element, depth + 1)
        }
        is JsonPrimitive -> require(!remoteLocation(value.content)) { "剧情文件含远端地址" }
    }
}

private fun archiveMap(raw: String, revision: String? = null): String {
    val files = Json.decodeFromString<Map<String, String>>(raw)
    if (revision != null) {
        if (ArchiveLayout.detect(files) == ArchiveLayout.LAYERED) {
            require(SaveCore.canonicalRev(files) == revision) { "分舱存档修订校验失败，请先同步完整存档" }
        }
        // Rewriting story files would invalidate the archive revision. Reject contaminated documents before export.
        for (name in listOf("state.json", "cast_memory.json")) {
            files[name]?.let { checkStoryDocument(Json.parseToJsonElement(it)) }
        }
    }
    return if (files.keys.all { it in archiveFilenames }) raw
    else Json.encodeToString(files.filterKeys { it in archiveFilenames })
}

private fun portablePrefs(raw: String): String {
    val projected = typedValue<TheaterPrefs>(raw)
    val prefs = Json.decodeFromString<TheaterPrefs>(projected)
    if (!remoteLocation(prefs.bgImage) && !remoteLocation(prefs.mobileBgImage)) return projected
    return Json.encodeToString(prefs.copy(bgImage = prefs.bgImage.takeUnless(::remoteLocation).orEmpty(),
        mobileBgImage = prefs.mobileBgImage.takeUnless(::remoteLocation).orEmpty()))
}

internal fun BackupBook.projectMetadata(): BackupBook = copy(
    novel = novel.copy(
        prefsJson = portablePrefs(novel.prefsJson),
        momentJson = novel.momentJson?.let { typedValue<StoryMoment?>(it) },
        highlightsJson = typedValue<List<HighlightItem>>(novel.highlightsJson),
        archiveFileHashesJson = archiveMap(novel.archiveFileHashesJson),
    ),
    messages = messages.map { it.copy(
        sourceDevice = it.sourceDevice.takeIf { device -> device in portableDevices }.orEmpty(),
        variantsJson = typedValue<List<MessageVariant>>(it.variantsJson),
        usageJson = it.usageJson?.let { raw -> typedValue<TokenUsage?>(raw) },
    ) },
    snapshots = snapshots.map { it.copy(
        filesJson = archiveMap(it.filesJson, it.rev),
        coveredTurnRefsJson = typedValue<List<String>>(it.coveredTurnRefsJson),
        coveredTurnsJson = typedValue<List<SyncPushTurnItem>>(it.coveredTurnsJson),
    ) },
    cards = cards.map { it.copy(
        tagsJson = typedValue<List<String>>(it.tagsJson),
        alternateGreetingsJson = typedValue<List<String>>(it.alternateGreetingsJson),
        extensionsSummaryJson = typedValue<List<String>>(it.extensionsSummaryJson),
    ) },
    lore = lore.map { it.copy(
        keywordsJson = LoreMatchRuleLogic.normalizeJson(it.keywordsJson, Json),
        regexPatternsJson = LoreMatchRuleLogic.normalizeJson(it.regexPatternsJson, Json),
        secondaryKeysJson = typedValue<List<String>>(it.secondaryKeysJson),
        excludeRegexJson = typedValue<List<String>>(it.excludeRegexJson),
    ) },
    drafts = drafts.map { it.copy(errorReason = "") },
)
