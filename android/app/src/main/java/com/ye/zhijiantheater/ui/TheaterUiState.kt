package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.model.ContextWaterlineState
import com.ye.zhijiantheater.data.model.NovelSummary
import com.ye.zhijiantheater.data.model.RecapGuardLogic
import com.ye.zhijiantheater.data.model.ReturnRecapSnapshot
import com.ye.zhijiantheater.data.model.SendReceipt
import com.ye.zhijiantheater.data.model.StoryTimePeriod
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic

enum class AppRoute {
    SPLASH,
    PAIRING,
    BOOKSHELF,
    THEATER,
}

data class TheaterUiState(
    val route: AppRoute = AppRoute.SPLASH,
    val pairingReturnRoute: AppRoute? = null,
    val isLoading: Boolean = false,
    val isRefreshing: Boolean = false,
    val isLoadingOlder: Boolean = false,
    val errorMessage: String? = null,
    val toastMessage: String? = null,
    val connection: ConnectionState = ConnectionState(),
    val relay: RelayState = RelayState(),
    val session: SessionState = SessionState(),
    val reader: ReaderState = ReaderState(),
    val director: DirectorState = DirectorState(),
) {
    val isNightDimEffective: Boolean
        get() = (session.theater?.prefs?.nightDim ?: true) &&
            (reader.nightClockHour >= 23 || reader.nightClockHour < 6)
    val canNavigateBackFromPairing: Boolean get() = pairingReturnRoute != null
    val isStreamingVisibleHere: Boolean get() = session.isStreamingVisibleHere
    val lastReadNovel: NovelSummary? get() = connection.lastReadNovel
    val contextWaterline: ContextWaterlineState get() = session.contextWaterline
    val showWaterlineSealBanner: Boolean get() = session.showWaterlineSealBanner
    val storyTimePeriod: StoryTimePeriod
        get() = if (!connection.config.storyTimeTintEnabled) StoryTimePeriod.NEUTRAL
        else M2ExperienceLogic.detectStoryTimePeriod(
            storyDate = session.theater?.moment?.storyDate.orEmpty().ifBlank { session.theater?.project?.storyDate.orEmpty() },
            stopPoint = session.theater?.moment?.stopPoint.orEmpty(),
        )
    val totalLoreCount: Int get() = (session.theater?.lore?.totalCount ?: 0) + director.localLoreEntries.size
    val activeDirectorNoteCount: Int get() = director.activeDirectorNoteCount
    val activeCustomLoreCount: Int get() = director.activeCustomLoreCount
    val highlightedMsgIds: Set<String> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        TheaterUiDerivedLogic.highlightedMsgIds(session.theater?.highlights)
    }
    val visibleSessionReceipts: List<SendReceipt> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        TheaterUiDerivedLogic.visibleSessionReceipts(session.theater?.project?.id,
            session.theater?.activeSessionId, session.pendingReceipts)
    }
}

/** Pure, deterministic M2 helpers shared by ViewModel, UI & JVM tests. */
object M2ExperienceLogic {
    const val RETURN_RECAP_THRESHOLD_MS: Long = 6L * 3600L * 1000L

    fun computeWaterline(health: com.ye.zhijiantheater.data.model.SessionHealth?): ContextWaterlineState {
        if (health == null || !health.hasStory) return ContextWaterlineState()
        val turnRatio = (health.turns / 58f).coerceIn(0f, 1f)
        val tokenRatio = (health.totalContextTokens / 160_000f).coerceIn(0f, 1f)
        val ratio = maxOf(turnRatio, tokenRatio)
        val cacheDropped = health.seenCacheHit &&
            health.cacheHitRatePct != null &&
            health.cacheHitRatePct < 45 &&
            health.turns >= 6
        val level = when {
            ratio >= 0.85f || cacheDropped -> "hot"
            ratio >= 0.70f -> "warm"
            else -> "hidden"
        }
        val hint = when {
            cacheDropped -> "缓存命中降至 ${health.cacheHitRatePct}% · 建议一键封卷续写"
            ratio >= 0.85f -> "本卷已聊 ${health.turns} 轮 · 一键封卷开新卷更稳"
            ratio >= 0.70f -> "上下文渐满 · 适时封卷"
            else -> ""
        }
        return ContextWaterlineState(
            ratio = ratio,
            level = level,
            cacheDropped = cacheDropped,
            turns = health.turns,
            totalTokens = health.totalContextTokens,
            promptHint = hint,
        )
    }

    private val storyHour = Regex("""(?<!\d)([01]?\d|2[0-3])\s*[:：点时]""")
    private val nightWords = Regex("""(深夜|午夜|凌晨|半夜|入夜|夜里|夜晚|晚间|夜色|熄灯|晚上|晚饭后)""")
    private val duskWords = Regex("""(黄昏|傍晚|夕阳|日落|落日|薄暮|暮色)""")
    private val morningWords = Regex("""(清晨|早晨|早上|一大早|晨光|早饭|上午)""")
    private val afternoonWords = Regex("""(午后|下午|正午|中午|午饭|烈日)""")

    fun stripRecapMarkdown(raw: String): String =
        com.ye.zhijiantheater.ui.components.extractPlainProsePreview(raw)

    fun detectStoryTimePeriod(storyDate: String, stopPoint: String): StoryTimePeriod {
        val sample = "$storyDate $stopPoint"
        if (sample.isBlank()) return StoryTimePeriod.NEUTRAL
        val hourMatch = storyHour.find(sample)
        val hour = hourMatch?.groupValues?.getOrNull(1)?.toIntOrNull()
        if (hour != null) {
            return when (hour) {
                in 5..10 -> StoryTimePeriod.MORNING
                in 11..16 -> StoryTimePeriod.AFTERNOON
                in 17..19 -> StoryTimePeriod.DUSK
                else -> StoryTimePeriod.NIGHT
            }
        }
        return when {
            nightWords.containsMatchIn(sample) -> StoryTimePeriod.NIGHT
            duskWords.containsMatchIn(sample) -> StoryTimePeriod.DUSK
            morningWords.containsMatchIn(sample) -> StoryTimePeriod.MORNING
            afternoonWords.containsMatchIn(sample) -> StoryTimePeriod.AFTERNOON
            else -> StoryTimePeriod.NEUTRAL
        }
    }

    fun buildReturnRecap(
        theater: TheaterResponse,
        lastExitMs: Long,
        nowMs: Long = System.currentTimeMillis(),
    ): ReturnRecapSnapshot? {
        if (lastExitMs <= 0L) return null
        val elapsedMs = nowMs - lastExitMs
        if (elapsedMs < RETURN_RECAP_THRESHOLD_MS) return null
        val awayHours = (elapsedMs / 3_600_000L).toInt().coerceAtLeast(6)
        val moment = theater.moment
        val timePart = moment?.storyDate?.trim().orEmpty().ifBlank { theater.project.storyDate.trim() }
        val stagePart = moment?.stageShort?.trim().orEmpty().ifBlank { theater.project.stageLabel.trim() }
        val timeAndStage = listOf(timePart, stagePart).filter { it.isNotBlank() }.joinToString(" · ")
        val context = RecapGuardLogic.context(theater)
        val stopLine = stripRecapMarkdown(
            context?.stopPoint?.trim().orEmpty().ifBlank { context?.relationSummary?.trim().orEmpty() },
        ).take(72)
        val lastHeroine = theater.messages.lastOrNull {
            it.role == "assistant" && TurnMessageKindLogic.isStory(it) && it.text.isNotBlank()
        }?.text?.trim() ?: context?.snapshot?.text?.trim().orEmpty()
        val cleanedHeroine = stripRecapMarkdown(lastHeroine)
        val lastSentence = cleanedHeroine
            .takeLast(96)
            .trimStart()
            .let { if (cleanedHeroine.length > 96) "…$it" else it }
        if (stopLine.isBlank() && lastSentence.isBlank()) return null
        return ReturnRecapSnapshot(
            projectId = theater.project.id,
            awayHours = awayHours,
            timeAndStage = timeAndStage,
            stopPointLine = stopLine,
            lastLine = lastSentence,
        )
    }
}
