package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.model.LightboxItem
import com.ye.zhijiantheater.data.model.SendReceipt
import com.ye.zhijiantheater.data.model.TheaterResponse
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

internal interface SessionStateWriter {
    val state: StateFlow<TheaterUiState>
    fun updateSession(transform: (SessionState) -> SessionState)
    fun updateSessionWithState(transform: (TheaterUiState) -> SessionState)
    fun markProjectGenerating(projectId: String, sessionId: String)
    fun consumePinnedLoreCards(ids: Set<String>)
    fun restorePinnedLoreCards(ids: Set<String>, maxCount: Int = 3)
    fun requireReauth(errorMessage: String?)
}

internal interface DirectorStateWriter {
    val state: StateFlow<TheaterUiState>
    fun updateDirector(transform: (DirectorState) -> DirectorState)
    fun updateDirectorWithState(transform: (TheaterUiState) -> DirectorState)
    fun openDirectorOverlay(
        sheet: SheetState? = null,
        closeActionDock: Boolean = false,
        clearLongPress: Boolean = false,
        director: (DirectorState) -> DirectorState = { it },
    )
    fun applySceneMutation(transform: (TheaterUiState) -> DirectorSceneMutation?)
    fun putPendingReceipt(receipt: SendReceipt)
    fun requireReauthWithDirector(errorMessage: String?, director: (DirectorState) -> DirectorState)
}

/** Null fields leave their current values intact. A null mutation skips the entire write. */
internal data class DirectorSceneMutation(
    val theater: TheaterResponse? = null,
    val director: DirectorState? = null,
    val removeFromLightbox: ((LightboxItem) -> Boolean)? = null,
    val dismissIfMatching: SheetState.SceneStudio? = null,
)

/** Transforms run inside the atomic update and may be retried against a newer snapshot. */
internal class ScopedTheaterStateWriters(
    private val mutableState: MutableStateFlow<TheaterUiState>,
    private val removeLightboxItems: (TheaterUiState, (LightboxItem) -> Boolean) -> TheaterUiState,
) : SessionStateWriter, DirectorStateWriter {
    override val state: StateFlow<TheaterUiState> = mutableState.asStateFlow()

    override fun updateSession(transform: (SessionState) -> SessionState) =
        updateSessionWithState { transform(it.session) }

    override fun updateSessionWithState(transform: (TheaterUiState) -> SessionState) {
        mutableState.update { cur -> cur.copy(session = transform(cur)) }
    }

    override fun markProjectGenerating(projectId: String, sessionId: String) {
        mutableState.update { cur ->
            val theater = cur.session.theater
            val session = if (theater?.project?.id == projectId && theater.activeSessionId == sessionId && !theater.isGenerating) {
                cur.session.copy(theater = theater.copy(isGenerating = true))
            } else cur.session
            val novels = cur.connection.novels.map {
                if (it.id == projectId && !it.isGenerating) it.copy(isGenerating = true) else it
            }
            val connection = if (novels == cur.connection.novels) cur.connection else cur.connection.copy(novels = novels)
            cur.copy(session = session, connection = connection)
        }
    }

    override fun consumePinnedLoreCards(ids: Set<String>) {
        mutableState.update { cur ->
            val pins = cur.director.pinnedLoreCardIds
            cur.copy(
                session = if (cur.session.isCancelling) cur.session.copy(isCancelling = false) else cur.session,
                director = if (ids.any { it in pins }) cur.director.copy(pinnedLoreCardIds = pins - ids) else cur.director,
            )
        }
    }

    override fun restorePinnedLoreCards(ids: Set<String>, maxCount: Int) {
        updateDirector { it.copy(pinnedLoreCardIds = (ids + it.pinnedLoreCardIds).take(maxCount).toSet()) }
    }

    override fun requireReauth(errorMessage: String?) = requireReauthWithDirector(errorMessage) { it }

    override fun updateDirector(transform: (DirectorState) -> DirectorState) =
        updateDirectorWithState { transform(it.director) }

    override fun updateDirectorWithState(transform: (TheaterUiState) -> DirectorState) {
        mutableState.update { cur -> cur.copy(director = transform(cur)) }
    }

    override fun openDirectorOverlay(
        sheet: SheetState?,
        closeActionDock: Boolean,
        clearLongPress: Boolean,
        director: (DirectorState) -> DirectorState,
    ) {
        mutableState.update { cur ->
            // Transient tools keep the previous back stack. The lorebook uses normal dossier navigation.
            var reader = when (sheet) {
                null -> cur.reader
                SheetState.Suggest, SheetState.Rehearse, is SheetState.SceneStudio -> cur.reader.copy(sheet = sheet)
                else -> SheetStackLogic.open(cur.reader, sheet)
            }
            if (closeActionDock) reader = reader.copy(showActionDock = false)
            if (clearLongPress) reader = reader.copy(longPressedMessage = null, textSelectorMessage = null)
            cur.copy(reader = reader, director = director(cur.director))
        }
    }

    override fun applySceneMutation(transform: (TheaterUiState) -> DirectorSceneMutation?) {
        mutableState.update { cur ->
            val change = transform(cur) ?: return@update cur
            val session = if (change.theater != null && change.theater !== cur.session.theater) {
                cur.session.copy(theater = change.theater)
            } else cur.session
            var reader = cur.reader
            change.removeFromLightbox?.let { predicate ->
                // The host callback returns a whole state. Import only its lightbox fields.
                val cleaned = removeLightboxItems(cur, predicate).reader
                reader = reader.copy(lightboxItems = cleaned.lightboxItems, lightboxIndex = cleaned.lightboxIndex)
            }
            if (reader.sheet == change.dismissIfMatching) reader = SheetStackLogic.dismiss(reader)
            cur.copy(director = change.director ?: cur.director, session = session, reader = reader)
        }
    }

    override fun putPendingReceipt(receipt: SendReceipt) {
        updateSession { it.copy(pendingReceipts = it.pendingReceipts + (receipt.requestId to receipt)) }
    }

    override fun requireReauthWithDirector(errorMessage: String?, director: (DirectorState) -> DirectorState) {
        mutableState.update {
            it.copy(
                route = AppRoute.PAIRING,
                pairingReturnRoute = null,
                errorMessage = errorMessage,
                director = director(it.director),
            )
        }
    }
}
