package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.model.HighlightItem
import com.ye.zhijiantheater.data.model.RecapGuardLogic
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic

enum class DossierEntry { IDENTITY, LEFT_EDGE }

object BookInteractionLogic {
    const val RECAP_MSG_ID = "__recap__"
    const val RECAP_MSG_KIND = "recap"

    fun dossier(entry: DossierEntry) = when (entry) {
        DossierEntry.IDENTITY, DossierEntry.LEFT_EDGE -> SheetState.BookDossier(DossierTab.NOW)
    }
    fun treasury() = SheetState.Treasury(TreasuryTab.HIGHLIGHTS)
    fun savedExcerpt(book: TheaterResponse, message: TheaterMessage) = book.highlights.firstOrNull {
        it.sessionId == book.activeSessionId && it.msgId == message.id && it.text == message.text
    }

    fun postcard(message: TheaterMessage, book: TheaterResponse) = HighlightItem(
        msgId = message.id, sessionId = book.activeSessionId, text = message.text,
        role = message.role, speaker = if (message.role == "user") book.playerName else book.heroineName,
        time = message.time,
    )

    fun recapMessage(theater: TheaterResponse): TheaterMessage? {
        val context = RecapGuardLogic.context(theater) ?: return null
        val body = (context.snapshot?.text ?: context.stopPoint).trim()
        if (body.isEmpty()) return null
        return TheaterMessage(
            id = RECAP_MSG_ID,
            role = "assistant",
            text = body,
            time = theater.recap?.storyDate.orEmpty(),
            kind = RECAP_MSG_KIND,
        )
    }

    fun canLocalBranch(canSend: Boolean, activeSource: String, message: TheaterMessage): Boolean =
        canSend && activeSource == "local" && message.kind != RECAP_MSG_KIND && TurnMessageKindLogic.isStory(message)

    fun sceneTargetMsgId(message: TheaterMessage): String =
        if (message.kind == RECAP_MSG_KIND) RECAP_MSG_ID else message.id
}

val TreasuryTab.title: String get() = when (this) {
    TreasuryTab.HIGHLIGHTS -> "金句本"
    TreasuryTab.SCENES -> "剧照册"
    TreasuryTab.COLOPHONS -> "卷尾页"
}
