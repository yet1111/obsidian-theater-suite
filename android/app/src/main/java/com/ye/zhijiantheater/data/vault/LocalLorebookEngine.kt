package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.VaultLoreEntryEntity
import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.model.LoreCardItem
import com.ye.zhijiantheater.data.model.LoreOverview
import com.ye.zhijiantheater.data.savecore.PortableRegexLint
import kotlinx.serialization.json.Json

object LocalLorebookEngine {
    internal const val DEFAULT_REGEX_BUDGET_NS = 200_000_000L
    const val MAX_LORE_MATCHES = 3
    const val MAX_LORE_CHARS_TOTAL = 6000
    const val DEFAULT_RECURSION_DEPTH = 2
    private const val MAX_REGEX_CACHE_ENTRIES = 256

    private val compiledRegexCache = object : LinkedHashMap<Pair<String, Boolean>, Regex?>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Pair<String, Boolean>, Regex?>?): Boolean =
            size > MAX_REGEX_CACHE_ENTRIES
    }

    private fun cachedRegex(raw: String, sensitive: Boolean): Regex? {
        val key = raw to sensitive
        synchronized(compiledRegexCache) {
            if (compiledRegexCache.containsKey(key)) return compiledRegexCache[key]
        }
        val compiled = if (PortableRegexLint.validate(raw).valid) {
            Regex(raw, if (sensitive) emptySet() else setOf(RegexOption.IGNORE_CASE))
        } else {
            null
        }
        synchronized(compiledRegexCache) { compiledRegexCache[key] = compiled }
        return compiled
    }

    private fun strings(raw: String, json: Json): List<String> = try {
        json.decodeFromString(raw)
    } catch (invalid: IllegalArgumentException) {
        emptyList()
    }

    private val VaultLoreEntryEntity.guard get() = category.equals("guard", ignoreCase = true)

    private fun cooldown(entry: VaultLoreEntryEntity, turn: Int, hit: Int?, turns: Int): Int {
        if (entry.guard || entry.constant || hit == null || turn <= hit) return 0
        return (turns.toLong() - (turn.toLong() - hit)).coerceAtLeast(0).toInt()
    }

    fun match(
        entries: List<VaultLoreEntryEntity>,
        queryTexts: List<String>,
        currentStage: Int?,
        currentTurn: Int,
        lastHitTurns: Map<String, Int>,
        json: Json,
        cooldownTurns: Int = 18,
        regexBudgetNs: Long = DEFAULT_REGEX_BUDGET_NS,
        maxRecursionDepth: Int = DEFAULT_RECURSION_DEPTH,
    ): List<VaultLoreEntryEntity> {
        val deadline = System.nanoTime() + regexBudgetNs
        var regexBudget = 96
        fun nextRegex(text: String, sensitive: Boolean): Regex? {
            if (regexBudget <= 0 || System.nanoTime() >= deadline) return null
            regexBudget--
            return cachedRegex(text, sensitive)
        }

        fun matchesEntry(entry: VaultLoreEntryEntity, query: String): Boolean {
            if (entry.constant) return entry.content.isNotBlank()
            if (query.isBlank()) return false
            if (cooldown(entry, currentTurn, lastHitTurns[entry.entryId], cooldownTurns) > 0) return false
            var evalText = query
            for (text in strings(entry.excludeRegexJson, json)) {
                if (regexBudget <= 0) break
                val pattern = nextRegex(text, entry.caseSensitive) ?: continue
                evalText = LoreRegexDeadlineLogic.evaluate(evalText, deadline) { pattern.replace(it, " ") }
                    ?: return false
            }
            val secondary = strings(entry.secondaryKeysJson, json).filter(String::isNotBlank)
            if (secondary.isNotEmpty()) {
                val matches = secondary.map { key ->
                    if (!entry.useRegex) {
                        evalText.contains(key, ignoreCase = !entry.caseSensitive)
                    } else {
                        val pattern = nextRegex(key, entry.caseSensitive) ?: return false
                        LoreRegexDeadlineLogic.evaluate(evalText, deadline, pattern::containsMatchIn) ?: return false
                    }
                }
                val passes = when (entry.secondaryMode) {
                    "AND_ALL" -> matches.all { it }
                    "NOT_ALL" -> !matches.all { it }
                    "NOT_ANY" -> matches.none { it }
                    else -> matches.any { it }
                }
                if (!passes) return false
            }
            val threshold = entry.minScore.takeIf { it.isFinite() && it > 0 } ?: 1.0
            val defaultWeight = entry.keywordWeight.takeIf { it.isFinite() } ?: 1.0
            var score = 0.0
            val keys = LoreMatchRuleLogic.decode(entry.keywordsJson, json)
            if (!entry.useRegex) {
                for (rule in keys) {
                    if (!rule.inStage(currentStage)) continue
                    if (!evalText.contains(rule.text.trim(), ignoreCase = !entry.caseSensitive)) continue
                    score += rule.score(defaultWeight)
                    if (score >= threshold) return entry.content.isNotBlank()
                }
            }
            if (regexBudget <= 0) return false
            val explicit = LoreMatchRuleLogic.decode(entry.regexPatternsJson, json)
            for (rule in if (entry.useRegex) keys + explicit else explicit) {
                if (regexBudget <= 0 || System.nanoTime() >= deadline) break
                if (!rule.inStage(currentStage)) continue
                val pattern = nextRegex(rule.text, entry.caseSensitive) ?: continue
                val matched = LoreRegexDeadlineLogic.evaluate(evalText, deadline, pattern::containsMatchIn) ?: break
                if (matched) score += rule.score(defaultWeight)
                if (score >= threshold) return entry.content.isNotBlank()
            }
            return false
        }

        val order = compareByDescending<VaultLoreEntryEntity> { it.guard }
            .thenByDescending { it.constant }
            .thenByDescending { it.priority }
            .thenBy { it.entryId }
        val pool = entries
            .filter { it.enabled && (currentStage == null || currentStage in it.minStage..it.maxStage) }
            .sortedWith(order)
            .take(64)

        val matchedIds = linkedSetOf<String>()
        val collected = mutableListOf<VaultLoreEntryEntity>()
        var currentQuery = queryTexts.filter { it.isNotEmpty() }.joinToString("\n").take(2000)
        val rounds = maxRecursionDepth.coerceIn(1, 3)

        for (depth in 0 until rounds) {
            if (collected.size >= MAX_LORE_MATCHES) break
            val newlyMatched = mutableListOf<VaultLoreEntryEntity>()
            for (entry in pool) {
                if (entry.entryId in matchedIds) continue
                if (depth > 0 && entry.constant) continue
                if (matchesEntry(entry, currentQuery)) {
                    matchedIds += entry.entryId
                    collected += entry
                    newlyMatched += entry
                    if (collected.size >= MAX_LORE_MATCHES) break
                }
            }
            if (newlyMatched.isEmpty() || collected.size >= MAX_LORE_MATCHES) break
            if (System.nanoTime() >= deadline || regexBudget <= 0) break
            val recursiveFeed = newlyMatched
                .filterNot { it.constant }
                .joinToString("\n") { it.content }
                .take(2000)
            if (recursiveFeed.isBlank()) break
            currentQuery = recursiveFeed
        }

        val orderedHits = collected.sortedWith(order)
        var remaining = MAX_LORE_CHARS_TOTAL
        return buildList {
            for (entry in orderedHits.take(MAX_LORE_MATCHES)) {
                if (remaining < 300) break
                val body = entry.content.trim().take(minOf(2600, remaining))
                add(entry.copy(content = body))
                remaining -= body.length
            }
        }
    }

    fun buildLoreOverview(
        novel: VaultNovelEntity,
        entries: List<VaultLoreEntryEntity>,
        currentTurn: Int,
        lastHitTurns: Map<String, Int>,
        json: Json,
        cooldownTurns: Int = 18,
    ): LoreOverview {
        val cards = entries.map { entry ->
            val hit = lastHitTurns[entry.entryId]
            LoreCardItem(
                id = entry.entryId,
                file = entry.file,
                title = entry.title,
                category = entry.category,
                priority = entry.priority,
                minStage = entry.minStage,
                maxStage = entry.maxStage,
                inStage = novel.stage == null || novel.stage in entry.minStage..entry.maxStage,
                sizeBytes = entry.sizeBytes,
                lastHitTurn = hit,
                cooldownLeft = cooldown(entry, currentTurn, hit, cooldownTurns),
                keywords = LoreMatchRuleLogic.displayTexts(entry.keywordsJson, json),
                regexCount = LoreMatchRuleLogic.decode(entry.regexPatternsJson, json).size,
                constant = entry.constant,
                enabled = entry.enabled,
                reminder = entry.reminder,
            )
        }
        return LoreOverview(
            cards.size,
            cards.count { it.inStage },
            cards.count { it.lastHitTurn != null },
            currentTurn,
            cooldownTurns,
            cards,
        )
    }
}
