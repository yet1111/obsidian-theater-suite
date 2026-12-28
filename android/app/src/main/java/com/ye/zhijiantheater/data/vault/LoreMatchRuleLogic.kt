package com.ye.zhijiantheater.data.vault

import kotlinx.serialization.json.*

data class LoreMatchRule(
    val text: String,
    val weight: Double? = null,
    val minStage: Int? = null,
    val maxStage: Int? = null,
) {
    fun inStage(stage: Int?): Boolean =
        stage == null || ((minStage == null || stage >= minStage) && (maxStage == null || stage <= maxStage))

    fun score(defaultWeight: Double): Double = maxOf(1.0, weight?.takeIf { it.isFinite() } ?: defaultWeight)
}

object LoreMatchRuleLogic {
    private val fields = setOf("text", "pattern", "weight", "minStage", "maxStage", "min_stage", "max_stage")

    private fun JsonElement?.textValue() =
        (this as? JsonPrimitive)?.takeIf { it.isString && it.content.isNotBlank() }?.content

    private fun JsonElement?.number() = (this as? JsonPrimitive)?.takeUnless { it.isString }

    private fun parse(item: JsonElement): LoreMatchRule? {
        item.textValue()?.let { return LoreMatchRule(it) }
        val obj = item as? JsonObject ?: return null
        if (obj.keys.any { it !in fields }) return null
        if ("text" in obj && "pattern" in obj) return null
        if ("minStage" in obj && "min_stage" in obj || "maxStage" in obj && "max_stage" in obj) return null
        val text = (obj["text"] ?: obj["pattern"]).textValue() ?: return null
        val weight = obj["weight"]?.let { it.number()?.doubleOrNull?.takeIf(Double::isFinite) ?: return null }
        val min = (obj["minStage"] ?: obj["min_stage"])?.let { it.number()?.intOrNull ?: return null }
        val max = (obj["maxStage"] ?: obj["max_stage"])?.let { it.number()?.intOrNull ?: return null }
        return LoreMatchRule(text, weight, min, max)
    }

    fun decode(rawJson: String, json: Json): List<LoreMatchRule> = try {
        (json.parseToJsonElement(rawJson) as? JsonArray)?.mapNotNull(::parse).orEmpty()
    } catch (_: IllegalArgumentException) {
        emptyList()
    }

    fun encode(rules: List<LoreMatchRule>): String = buildJsonArray {
        for (rule in rules) {
            if (rule.text.isBlank()) continue
            val weight = rule.weight?.takeIf(Double::isFinite)
            if (weight == null && rule.minStage == null && rule.maxStage == null) {
                add(rule.text)
            } else {
                add(buildJsonObject {
                    put("text", rule.text)
                    weight?.let { put("weight", it) }
                    rule.minStage?.let { put("minStage", it) }
                    rule.maxStage?.let { put("maxStage", it) }
                })
            }
        }
    }.toString()

    fun displayTexts(rawJson: String, json: Json): List<String> = decode(rawJson, json).map { it.text }.distinct()

    fun normalizeJson(rawJson: String, json: Json): String {
        val items = json.parseToJsonElement(rawJson)
        require(items is JsonArray) { "世界书规则必须是数组" }
        // Old backups compare projected metadata byte-for-byte, including string array whitespace.
        if (items.all { it is JsonPrimitive && it.isString }) return rawJson
        return encode(items.map { requireNotNull(parse(it)) { "世界书规则结构无效" } })
    }
}
