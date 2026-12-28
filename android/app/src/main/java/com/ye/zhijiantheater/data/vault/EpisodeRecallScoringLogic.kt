package com.ye.zhijiantheater.data.vault

import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Small, deterministic scorer for offline episode recall. It deliberately has no DAO or Room
 * dependency so its thresholds can be exercised with JVM tests and remain stable on device.
 */
internal object EpisodeRecallScoring {
    const val RECALL_THRESHOLD = 36

    data class Candidate(val cardId: String, val payload: EpisodePayload, val endTurn: Int)

    private data class Term(val value: String, val weight: Double, val entity: Boolean)

    private val lowInformationBigrams = setOf(
        "这个", "那个", "这些", "那些", "什么", "怎么", "可以", "可能", "已经", "还是", "不是", "因为", "所以",
        "然后", "真的", "自己", "有人", "我们", "你们", "他们", "这里", "那里", "时候", "地方", "东西", "事情",
        "问题", "消息", "故事", "人物", "角色", "关系", "一点", "一下", "一会", "的话", "现在", "名字",
    )

    /** Returns only candidates whose evidence clears the recall threshold. */
    fun score(query: String, candidates: List<Candidate>, currentTurn: Int): Map<String, Int> {
        if (query.isBlank() || candidates.isEmpty()) return emptyMap()
        val normalizedQuery = EpisodeContent.normalize(query.take(1500))
        if (normalizedQuery.isBlank()) return emptyMap()
        val indexed = candidates.map { candidate ->
            val terms = terms(candidate.payload)
            val text = searchableText(candidate.payload)
            candidate to Indexed(terms, text)
        }
        val documentFrequency = mutableMapOf<String, Int>()
        indexed.forEach { (_, index) ->
            (index.terms.map { it.value } + chineseNgrams(index.text)).distinct().forEach { term ->
                if (termMatches(normalizedQuery, term, false)) {
                    documentFrequency[term] = (documentFrequency[term] ?: 0) + 1
                }
            }
        }

        return indexed.mapNotNull { (candidate, index) ->
            val exact = index.terms.filter { term ->
                term.value.length >= 2 && termMatches(normalizedQuery, term.value, term.entity) &&
                    !isLowInformation(term.value, term.entity)
            }.groupBy { it.value }.values.map { same ->
                same.maxWithOrNull(compareBy<Term> { it.weight }.thenBy { it.entity }) ?: error("empty term group")
            }
            val exactRaw = exact.sumOf { term ->
                val proportion = (documentFrequency[term.value] ?: 0).toDouble() / indexed.size
                val stableProportion = proportion.takeIf { indexed.size >= 4 } ?: 0.0
                term.weight * frequencyMultiplier(stableProportion, term.entity)
            }

            val ngrams = chineseNgrams(normalizedQuery).filter { ngram ->
                ngram.length >= 2 && !isLowInformation(ngram, false) && ngram in index.text &&
                    ngram !in exact.map { it.value }
            }.distinct().sortedWith(compareByDescending<String> { it.length }.thenBy { it }).take(MAX_NGRAMS)
            val ngramRaw = ngrams.sumOf { ngram ->
                val proportion = (documentFrequency[ngram] ?: 0).toDouble() / indexed.size
                ngramWeight(ngram.length) * frequencyMultiplier(proportion, false)
            }.coerceAtMost(MAX_NGRAM_SCORE)
            val raw = exactRaw + ngramRaw
            if (raw <= 0.0) return@mapNotNull null
            val age = max(0, currentTurn - candidate.endTurn)
            val decay = max(MIN_DECAY, 0.55 + 0.45 / (1.0 + age / 48.0))
            val score = (raw * decay).roundToInt()
            candidate.cardId to score
        }.filter { it.second >= RECALL_THRESHOLD }.toMap()
    }

    private data class Indexed(val terms: List<Term>, val text: String)

    private fun terms(payload: EpisodePayload): List<Term> {
        val all = buildList {
        fun add(values: List<String>, weight: Double, entity: Boolean) {
            values.map(EpisodeContent::normalize).filter { it.length >= 2 }.distinct().forEach {
                add(Term(it, weight, entity))
            }
        }
        add(listOf(payload.title), 44.0, true)
        add(listOfNotNull(payload.place, payload.time), 48.0, true)
        add(payload.keywords, 56.0, true)
        add(payload.aliases, 64.0, true)
        add(payload.topics, 7.0, false)
        add(payload.openThreads, 4.0, false)
        add(listOf(payload.summary), 3.0, false)
        }
        return all.groupBy { it.value }.values.map { same ->
            same.maxWithOrNull(compareBy<Term> { it.weight }.thenBy { it.entity }) ?: error("empty term group")
        }
    }

    private fun searchableText(payload: EpisodePayload): String = EpisodeContent.normalize(
        listOf(payload.title, payload.time, payload.place, payload.summary)
            .plus(payload.keywords)
            .plus(payload.openThreads)
            .plus(payload.aliases)
            .plus(payload.topics)
            .joinToString(" "),
    )

    private fun frequencyMultiplier(proportion: Double, entity: Boolean): Double {
        val base = (1.0 - proportion * 0.65).coerceIn(0.35, 1.0)
        return if (entity && proportion >= RESIDENT_NAME_PROPORTION) base * RESIDENT_NAME_FACTOR else base
    }

    private fun ngramWeight(length: Int): Double = when {
        length >= 5 -> 3.5
        length == 4 -> 3.0
        length == 3 -> 2.5
        else -> 1.5
    }

    private fun termMatches(query: String, term: String, entity: Boolean): Boolean {
        var start = query.indexOf(term)
        while (start >= 0) {
            val end = start + term.length
            val asciiBoundary = if (term.any { it.isAsciiLetterOrDigit() }) {
                !query.getOrNull(start - 1).isAsciiWordChar() && !query.getOrNull(end).isAsciiWordChar()
            } else true
            if (asciiBoundary && (!entity || exactHit(term, query, true))) return true
            start = query.indexOf(term, start + 1)
        }
        return false
    }

    private fun Char?.isAsciiLetterOrDigit(): Boolean = this != null &&
        (this in 'a'..'z' || this in 'A'..'Z' || this in '0'..'9')

    private fun Char?.isAsciiWordChar(): Boolean = isAsciiLetterOrDigit() || this == '_'

    /**
     * Payload terms are explicit entities and should match ordinary prose such as “沈舟把门推开”.
     * Guard productive Chinese name or word suffixes so “沈舟然” does not match an entity that is
     * only “沈舟”. Longer payload terms still win when they are present.
     */
    private fun exactHit(term: String, query: String, entity: Boolean): Boolean {
        var start = query.indexOf(term)
        while (start >= 0) {
            val end = start + term.length
            val before = query.getOrNull(start - 1)
            val after = query.getOrNull(end)
            val shortEntity = term.codePointCount(0, term.length) <= 2
            val leftContinuation = entity && shortEntity && before != null && isHan(before) && isEntityPrefix(before)
            val rightContinuation = entity && shortEntity && after != null && isHan(after) && isEntitySuffix(after)
            if (!leftContinuation && !rightContinuation) return true
            start = query.indexOf(term, start + 1)
        }
        return false
    }

    private fun isHan(char: Char): Boolean = Character.UnicodeScript.of(char.code) == Character.UnicodeScript.HAN

    private fun isEntityPrefix(char: Char): Boolean = char in "老小大阿第约某"

    private fun isEntitySuffix(char: Char): Boolean = char in "然儿子氏们家性化度症学术党派类型者"

    private const val MAX_NGRAMS = 6
    private const val MAX_NGRAM_SCORE = 16.0
    private const val MIN_DECAY = 0.55
    private const val RESIDENT_NAME_PROPORTION = 0.65
    private const val RESIDENT_NAME_FACTOR = 0.45

    private fun isLowInformation(term: String, entity: Boolean): Boolean =
        !entity && term.codePointCount(0, term.length) == 2 && term in lowInformationBigrams

    private fun chineseNgrams(text: String): List<String> {
        val result = mutableListOf<String>()
        var run = StringBuilder()
        fun flush() {
            if (run.isEmpty()) return
            val value = run.toString()
            val length = value.codePointCount(0, value.length)
            for (size in 2..minOf(5, length)) {
                for (start in 0..length - size) {
                    val begin = value.offsetByCodePoints(0, start)
                    val end = value.offsetByCodePoints(begin, size)
                    result += value.substring(begin, end)
                }
            }
            run = StringBuilder()
        }
        text.forEach { char ->
            if (Character.UnicodeScript.of(char.code) == Character.UnicodeScript.HAN) run.append(char) else flush()
        }
        flush()
        return result
    }
}
