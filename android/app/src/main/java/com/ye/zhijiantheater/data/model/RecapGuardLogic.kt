package com.ye.zhijiantheater.data.model

/** A stop point is a summary, not necessarily a quote from the previous turn. */
internal data class RecapContext(
    val snapshot: StoryRecap?,
    val stopPoint: String,
    val lastTurnRaw: String,
    val relationSummary: String,
)

/** Eligibility follows the Mac chat-turn helpers. Unknown versions remain compatible with older books. */
internal object RecapGuardLogic {
    private val openingCommand = Regex(
        """^(?:开始|默认开场|初见|备用开场|开场[一二三四五1-5]|[\u4e00-\u9fff]{1,6}开场)[。！!？?]*$""",
    )

    fun isFreshStartVersion(version: Any?): Boolean = when (version) {
        is Number -> version.toDouble() == 0.0
        is String -> version.trim() == "0"
        else -> false
    }

    fun isOpeningCommandText(message: String?): Boolean {
        val text = message.orEmpty().trim()
        return text.isNotEmpty() && openingCommand.matches(text)
    }

    fun context(theater: TheaterResponse): RecapContext? {
        if (isFreshStartVersion(theater.project.version) || isFreshStartVersion(theater.recapVersion) ||
            isFreshStartVersion(theater.recap?.version)
        ) return null
        val raw = theater.recap?.takeIf { it.text.isNotBlank() }
        val snapshot = raw?.takeIf { theater.recapOrigin == RecapOrigin.SNAPSHOT }
        val moment = theater.moment
        val stop = if (snapshot == null) raw?.text else null
        return RecapContext(snapshot, stop ?: moment?.stopPoint.orEmpty(), moment?.lastTurnRaw.orEmpty(),
            moment?.relationSummary.orEmpty())
    }

    fun shouldInjectRecap(
        recapSnapshot: String?,
        recapVersion: Any? = null,
        projectVersion: Any? = null,
        stateVersion: Any? = null,
        firstStoryMessage: String? = null,
    ): Boolean {
        if (recapSnapshot?.trim().isNullOrEmpty()) return false
        if (isFreshStartVersion(recapVersion) || isFreshStartVersion(projectVersion) ||
            isFreshStartVersion(stateVersion)
        ) return false
        if (isOpeningCommandText(firstStoryMessage)) return false
        return true
    }
}
