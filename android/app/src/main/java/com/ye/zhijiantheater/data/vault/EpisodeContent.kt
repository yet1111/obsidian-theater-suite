package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.VaultMessageEntity
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import java.text.Normalizer
import java.util.Locale

@Serializable
data class EpisodeEvidence(val floor: Int, val quote: String)
@Serializable
data class EpisodePayload(
    val title: String, val time: String?, val place: String?, val summary: String,
    val keywords: List<String>, val openThreads: List<String>, val evidence: List<EpisodeEvidence>,
    val aliases: List<String> = emptyList(), val topics: List<String> = emptyList(),
) {
    fun render(suppressed: Set<String> = emptySet()): String {
        val threads = openThreads.filterNot { EpisodeContent.threadHash(it) in suppressed }.map { "当时待确认：$it" }
        return (listOfNotNull(title, time, place, summary) + threads).joinToString(" · ")
    }
}

internal object EpisodeContent {
    private val spaces = Regex("[\\s\\p{Z}]+")
    private val keywordSplit = Regex("[,，、;；\\n\\r]+")

    fun normalize(text: String) = Normalizer.normalize(text, Normalizer.Form.NFKC)
        .lowercase(Locale.ROOT).replace(spaces, " ").trim()

    fun threadHash(text: String) = LocalPromptCacheLogic.sha256Hex(normalize(text))

    fun splitKeywords(raw: String): List<String> = raw.split(keywordSplit)
        .map(::normalize)
        .filter { it.isNotBlank() }
        .distinct()

    internal fun unwrapCodeFence(raw: String): String {
        val trimmed = raw.trim()
        if (!trimmed.startsWith("```") || !trimmed.endsWith("```") || trimmed.length < 6) return trimmed
        val firstNewline = trimmed.indexOf('\n')
        if (firstNewline < 0) return trimmed
        val tag = trimmed.substring(3, firstNewline).trim()
        if (tag.isNotEmpty() && !tag.equals("json", ignoreCase = true)) return trimmed
        val inner = trimmed.substring(firstNewline + 1, trimmed.length - 3).trim()
        return if (inner.startsWith("{") && inner.endsWith("}")) inner else trimmed
    }

    fun parse(raw: String, nodes: List<VaultMessageEntity>, credential: String = "", verifyQuotes: Boolean = true): EpisodePayload {
        require(raw.length <= 8192 && (credential.isEmpty() || credential !in raw))
        val clean = unwrapCodeFence(raw)
        requireUniqueKeys(clean)
        val obj = Json.parseToJsonElement(clean).jsonObject
        fun isText(value: JsonElement?) = (value as? JsonPrimitive)?.isString == true
        require(listOf("title", "summary").all { isText(obj[it]) })
        require(listOf("time", "place").all { obj[it] == JsonNull || isText(obj[it]) })
        require(listOf("keywords", "openThreads").all { obj.getValue(it).jsonArray.all(::isText) })
        fun optionalTextArray(name: String): JsonArray {
            val value = obj[name] ?: return JsonArray(emptyList())
            if (value == JsonNull) return JsonArray(emptyList())
            return value.jsonArray.also { require(it.all(::isText)) }
        }
        val migrated = JsonObject(obj + mapOf(
            "aliases" to optionalTextArray("aliases"),
            "topics" to optionalTextArray("topics"),
        ))
        require(obj.getValue("evidence").jsonArray.all {
            val item = it.jsonObject
            val floor = item.getValue("floor").jsonPrimitive
            !floor.isString && floor.intOrNull != null && isText(item["quote"])
        })
        val card = Json.decodeFromJsonElement<EpisodePayload>(migrated)
        fun bounded(value: String, limit: Int) {
            require(value.codePoints().noneMatch { it in 0xD800..0xDFFF })
            require(value.isNotBlank() && value.codePointCount(0, value.length) <= limit)
            require(value.none { it.isISOControl() } && (credential.isEmpty() || credential !in value))
        }
        bounded(card.title, 48)
        bounded(card.summary, 120)
        listOfNotNull(card.time, card.place).forEach { bounded(it, 48) }
        require(card.keywords.size <= 8 && card.openThreads.size <= 3 && card.evidence.size in 1..8)
        require(card.aliases.size <= 8 && card.topics.size <= 4)
        card.keywords.forEach { bounded(it, 32) }
        card.openThreads.forEach { bounded(it, 80) }
        card.aliases.forEach { bounded(it, 24) }
        card.topics.forEach { bounded(it, 16) }
        for (item in card.evidence) {
            bounded(item.quote, 80)
            require(item.floor in 1..nodes.size && (!verifyQuotes || item.quote in nodes[item.floor - 1].text))
        }
        val normalizedKeywords = card.keywords.map(::normalize).distinct().also { keys ->
            keys.forEach { bounded(it, 32) }
        }
        val normalizedAliases = card.aliases.map(::normalize).distinct().also { values ->
            values.forEach { bounded(it, 24) }
        }
        val normalizedTopics = card.topics.map(::normalize).distinct().also { values ->
            values.forEach { bounded(it, 16) }
        }
        return card.copy(keywords = normalizedKeywords, aliases = normalizedAliases, topics = normalizedTopics)
    }

    fun decode(raw: String): EpisodePayload {
        require(raw.length <= 8192)
        val clean = unwrapCodeFence(raw)
        requireUniqueKeys(clean)
        val value = Json.parseToJsonElement(clean).jsonObject
        val allowed = setOf("title", "time", "place", "summary", "keywords", "openThreads", "evidence", "aliases", "topics")
        require(value.keys.all { it in allowed })
        fun isText(element: JsonElement?) = (element as? JsonPrimitive)?.isString == true
        require(isText(value["title"]) && isText(value["summary"]))
        require(listOf("time", "place").all { value[it] == JsonNull || isText(value[it]) })
        require(listOf("keywords", "openThreads").all { (value[it] as? JsonArray)?.all(::isText) == true })
        val evidence = value["evidence"] as? JsonArray
        require(evidence != null && evidence.all { item ->
            val obj = item as? JsonObject ?: return@all false
            val floor = obj["floor"] as? JsonPrimitive
            floor != null && !floor.isString && floor.intOrNull != null && isText(obj["quote"]) &&
                obj.keys.all { it == "floor" || it == "quote" }
        })
        fun optionalTextArray(name: String): JsonArray {
            val field = value[name] ?: return JsonArray(emptyList())
            if (field == JsonNull) return JsonArray(emptyList())
            return field.jsonArray.also { require(it.all(::isText)) }
        }
        val card = Json.decodeFromJsonElement<EpisodePayload>(
            EpisodePayload.serializer(),
            JsonObject(value + mapOf("aliases" to optionalTextArray("aliases"), "topics" to optionalTextArray("topics"))),
        )
        val normalized = card.copy(
            keywords = card.keywords.map(::normalize).distinct(),
            aliases = card.aliases.map(::normalize).distinct(),
            topics = card.topics.map(::normalize).distinct(),
        )
        fun bounded(text: String, limit: Int) {
            require(text.isNotBlank() && text.codePointCount(0, text.length) <= limit)
            require(text.codePoints().noneMatch { it in 0xD800..0xDFFF } && text.none(Char::isISOControl))
        }
        bounded(normalized.title, 48)
        bounded(normalized.summary, 120)
        listOfNotNull(normalized.time, normalized.place).forEach { bounded(it, 48) }
        require(normalized.keywords.size <= 8 && normalized.openThreads.size <= 3 && normalized.evidence.size in 1..8)
        require(normalized.aliases.size <= 8 && normalized.topics.size <= 4)
        normalized.keywords.forEach { bounded(it, 32) }
        normalized.openThreads.forEach { bounded(it, 80) }
        normalized.aliases.forEach { bounded(it, 24) }
        normalized.topics.forEach { bounded(it, 16) }
        return normalized
    }

    fun decodeOrNull(raw: String): EpisodePayload? = try {
        decode(raw)
    } catch (_: IllegalArgumentException) {
        null
    } catch (_: IllegalStateException) {
        null
    }

    // The strict serializer validates grammar/types. Detect duplicate decoded names before it collapses objects.
    internal fun requireUniqueKeys(raw: String, maxDepth: Int = Int.MAX_VALUE) {
        var depth = 0
        val objects = ArrayDeque<MutableSet<String>>()
        var i = 0
        while (i < raw.length) {
            when (raw[i++]) {
                '{' -> {
                    require(++depth <= maxDepth)
                    objects.addLast(hashSetOf())
                }
                '[' -> require(++depth <= maxDepth)
                ']' -> require(--depth >= 0)
                '}' -> require(--depth >= 0 && objects.removeLastOrNull() != null)
                '"' -> {
                    val start = i - 1
                    while (i < raw.length && raw[i] != '"') {
                        if (raw[i] == '\\') i++
                        i++
                    }
                    require(i < raw.length)
                    i++
                    val end = i
                    while (i < raw.length && raw[i].isWhitespace()) i++
                    if (raw.getOrNull(i) == ':') {
                        val key = Json.decodeFromString<String>(raw.substring(start, end))
                        require(objects.lastOrNull()?.add(key) == true)
                    }
                }
            }
        }
        require(objects.isEmpty() && depth == 0)
    }
}
