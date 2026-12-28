package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.data.model.VolumeColophonCard

/** Builds a local keepsake from the sealed session, never from a later active session. */
object ColophonBuilder {
    fun newestFirst(cards: List<VolumeColophonCard>): List<VolumeColophonCard> =
        cards.sortedByDescending { it.createdAt }.take(40)

    fun lastStoryTurn(theater: TheaterResponse): String =
        theater.messages.lastOrNull {
            it.role == "assistant" && TurnMessageKindLogic.isStory(it) && it.text.isNotBlank()
        }?.text?.trim().orEmpty()

    fun highlightQuote(theater: TheaterResponse): String {
        val bookmark = theater.highlights.filter {
            it.sessionId == theater.activeSessionId && it.text.isNotBlank()
        }.maxByOrNull { it.savedAt }
        if (bookmark != null) return bookmark.text.trim()
        val story = lastStoryTurn(theater)
        val quoted = Regex("[“「『\"]([^”」』\"]+)[”」』\"]").findAll(story)
            .map { it.groupValues[1].trim() }.filter(String::isNotBlank).toList()
        return (quoted.filter { it.length in 8..160 }.maxByOrNull { it.length }
            ?: quoted.maxByOrNull { it.length }
            ?: story.split(Regex("(?<=[。！？!?])")).lastOrNull { it.isNotBlank() }.orEmpty()).take(260)
    }

    fun build(
        theater: TheaterResponse,
        recap: String,
        archiveVersion: Int?,
        nowMs: Long = System.currentTimeMillis(),
        suffix: String = java.util.UUID.randomUUID().toString(),
    ): VolumeColophonCard = VolumeColophonCard(
        id = "col_${nowMs}_$suffix",
        projectId = theater.project.id,
        sessionId = theater.activeSessionId,
        novelTitle = theater.project.title.ifBlank { theater.project.name },
        heroineName = theater.heroineName,
        volumeTitle = theater.sessions.firstOrNull { it.id == theater.activeSessionId }?.title.orEmpty()
            .ifBlank { theater.project.suggestedChapterTitle }.ifBlank { "未命名卷" },
        storyDate = theater.moment?.storyDate.orEmpty().ifBlank { theater.project.storyDate },
        stageLabel = theater.moment?.stageLabel.orEmpty().ifBlank { theater.moment?.stageShort.orEmpty() }
            .ifBlank { theater.project.stageLabel },
        archiveVersion = archiveVersion,
        turns = theater.health?.turns ?: TurnMessageKindLogic.countStoryTurns(theater.messages),
        highlightQuote = highlightQuote(theater),
        summary = theater.moment?.stopPoint.orEmpty(),
        closingExcerpt = recap.takeLast(320),
        coverImageUrl = theater.scenes.lastOrNull()?.fullUrl ?: theater.bgImageUrl,
        createdAt = nowMs,
    )
}
