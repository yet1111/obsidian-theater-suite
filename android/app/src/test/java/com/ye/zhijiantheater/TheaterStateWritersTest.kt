package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.ui.*
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class TheaterStateWritersTest {
    private val receipt = SendReceipt("r", "book", "chapter", "local", "正文", SendReceiptStatus.ACCEPTED, attachedOneShotNote = "提示")
    private val theater = TheaterResponse(
        project = ProjectMeta(id = "book"),
        activeSessionId = "chapter",
        scenes = listOf(SceneItem(id = "old")),
    )
    private val studio = SheetState.SceneStudio("target")
    private val retained = LightboxItem("cover", "封面", galleryFile = "cover")
    private val initial = TheaterUiState(
        route = AppRoute.THEATER,
        pairingReturnRoute = AppRoute.BOOKSHELF,
        errorMessage = "之前的错误",
        connection = ConnectionState(novels = listOf(NovelSummary(id = "book"), NovelSummary(id = "other"))),
        relay = RelayState(busy = true),
        session = SessionState(
            theater = theater,
            activeStream = ActiveStreamMeta(true, "book", "chapter"),
            isCancelling = true,
            pendingReceipts = mapOf(receipt.requestId to receipt),
        ),
        reader = ReaderState(
            sheet = studio,
            sheetBackStack = listOf(SheetState.BookMenu),
            showActionDock = true,
            longPressedMessage = TheaterMessage(id = "held"),
            textSelectorMessage = TheaterMessage(id = "selected"),
            lightboxItems = listOf(LightboxItem("old", "剧照", sceneId = "old"), retained),
            lightboxIndex = 1,
            searchQuery = "保留",
        ),
        director = DirectorState(pinnedLoreCardIds = linkedSetOf("a", "b"), sceneCustomNote = "夜景"),
    )
    private val mutable = MutableStateFlow(initial)
    private val writers = ScopedTheaterStateWriters(mutable) { cur, remove ->
        // Deliberately return unrelated changes. Only the filtered items and index may escape.
        cur.copy(
            route = AppRoute.SPLASH,
            connection = ConnectionState(),
            relay = RelayState(),
            session = SessionState(),
            director = DirectorState(),
            reader = ReaderState(lightboxItems = cur.reader.lightboxItems.filterNot(remove), lightboxIndex = 0),
        )
    }
    private val session: SessionStateWriter = writers
    private val director: DirectorStateWriter = writers

    // An unconfined collector sees synchronous intermediate states even when the final value is correct.
    private fun assertChange(expected: TheaterUiState, write: () -> Unit) = runBlocking {
        val before = mutable.value
        val seen = mutableListOf<TheaterUiState>()
        val observer = launch(Dispatchers.Unconfined) { session.state.drop(1).collect { seen.add(it) } }
        try {
            write()
        } finally {
            observer.cancelAndJoin()
        }
        val actual = seen.single()
        assertEquals(expected, actual)
        assertSame(mutable.value, actual)
        assertSame(director.state.value, actual)
        if (expected.session === before.session) assertSame(before.session, actual.session)
        if (expected.director === before.director) assertSame(before.director, actual.director)
        if (expected.reader === before.reader) assertSame(before.reader, actual.reader)
        if (expected.connection === before.connection) assertSame(before.connection, actual.connection)
        assertSame(before.relay, actual.relay)
        assertSame(before.session.activeStream, actual.session.activeStream)
        if (expected.session.pendingReceipts === before.session.pendingReceipts) {
            assertSame(before.session.pendingReceipts, actual.session.pendingReceipts)
        }
    }

    @Test fun bothPortsExposeOnlyLiveReadOnlyState() {
        assertFalse(session.state is MutableStateFlow<*>)
        assertFalse(director.state is MutableStateFlow<*>)
        val changed = initial.copy(session = initial.session.copy(loadedMessageLimit = 120))
        assertChange(changed) { session.updateSession { it.copy(loadedMessageLimit = it.loadedMessageLimit + 40) } }
        assertChange(changed.copy(director = changed.director.copy(loreSearchQuery = "夜景"))) {
            director.updateDirector { it.copy(loreSearchQuery = it.sceneCustomNote) }
        }
    }

    @Test fun transformsReadAllSlicesButReplaceOnlyTheirOwn() {
        val changed = initial.copy(session = initial.session.copy(editingLastUserMsgId = "held"))
        assertChange(changed) {
            session.updateSessionWithState { it.session.copy(editingLastUserMsgId = it.reader.longPressedMessage?.id) }
        }
        assertChange(changed.copy(director = changed.director.copy(selectedLoreCardId = "held"))) {
            director.updateDirectorWithState { it.director.copy(selectedLoreCardId = it.session.editingLastUserMsgId) }
        }
    }

    @Test fun matchingChapterAndShelfEntryStartGeneratingTogether() {
        val novels = initial.connection.novels
        val updated = listOf(novels.first().copy(isGenerating = true), novels.last())
        assertChange(initial.copy(
            session = initial.session.copy(theater = theater.copy(isGenerating = true)),
            connection = initial.connection.copy(novels = updated),
        )) { session.markProjectGenerating("book", "chapter") }
        assertSame(novels.last(), mutable.value.connection.novels.last())
    }

    @Test fun anotherBookOrChapterOnlyChangesItsShelfEntry() {
        val novels = initial.connection.novels
        val updated = listOf(novels.first(), novels.last().copy(isGenerating = true))
        assertChange(initial.copy(connection = initial.connection.copy(novels = updated))) {
            session.markProjectGenerating("other", "chapter")
        }
        assertSame(novels.first(), mutable.value.connection.novels.first())
        val both = listOf(novels.first().copy(isGenerating = true), updated.last())
        assertChange(initial.copy(connection = initial.connection.copy(novels = both))) {
            session.markProjectGenerating("book", "other-chapter")
        }
    }

    @Test fun consumingPinsClearsCancellationInTheSameEmission() {
        assertChange(initial.copy(
            session = initial.session.copy(isCancelling = false),
            director = initial.director.copy(pinnedLoreCardIds = setOf("b")),
        )) { session.consumePinnedLoreCards(setOf("a", "missing")) }
    }

    @Test fun emptyPinSelectionStillClearsCancellation() {
        assertChange(initial.copy(session = initial.session.copy(isCancelling = false))) {
            session.consumePinnedLoreCards(emptySet())
        }
    }

    @Test fun restoredPinsHavePriorityAreDeduplicatedAndRespectTheLimit() {
        val restored = initial.copy(director = initial.director.copy(pinnedLoreCardIds = linkedSetOf("c", "d", "a")))
        assertChange(restored) { session.restorePinnedLoreCards(linkedSetOf("c", "d", "a")) }
        assertEquals(listOf("c", "d", "a"), mutable.value.director.pinnedLoreCardIds.toList())
        assertChange(initial.copy(director = initial.director.copy(pinnedLoreCardIds = setOf("b", "c")))) {
            session.restorePinnedLoreCards(setOf("b"), maxCount = 2)
        }
    }

    @Test fun sendAuthFailurePublishesTheMessageWithPairing() {
        assertChange(initial.copy(route = AppRoute.PAIRING, pairingReturnRoute = null, errorMessage = "401")) {
            session.requireReauth("401")
        }
    }

    @Test fun sendAuthFailureClearsTheReturnRouteAndPreviousError() {
        assertChange(initial.copy(route = AppRoute.PAIRING, pairingReturnRoute = null, errorMessage = null)) {
            session.requireReauth(null)
        }
    }

    @Test fun directorAuthFailurePublishesPairingAndDetailErrorTogether() {
        assertChange(initial.copy(
            route = AppRoute.PAIRING,
            pairingReturnRoute = null,
            errorMessage = "401",
            director = initial.director.copy(loreDetailState = Async.Error("401")),
        )) {
            director.requireReauthWithDirector("401") { it.copy(loreDetailState = it.loreDetailState.toError("401")) }
        }
    }

    @Test fun overlayUpdatesOnlyRequestedReaderFieldsAndDirector() {
        val cleared = initial.copy(reader = initial.reader.copy(longPressedMessage = null, textSelectorMessage = null))
        assertChange(cleared) { director.openDirectorOverlay(clearLongPress = true) }
        assertChange(cleared.copy(
            reader = cleared.reader.copy(sheet = SheetState.Suggest, showActionDock = false),
            director = initial.director.copy(suggestState = Async.Loading()),
        )) {
            director.openDirectorOverlay(SheetState.Suggest, closeActionDock = true) {
                it.copy(suggestState = it.suggestState.toLoading())
            }
        }
    }

    @Test fun lorebookUsesSheetNavigation() {
        val sheet = SheetState.BookDossier(DossierTab.LORE)
        assertChange(initial.copy(reader = initial.reader.copy(sheet = sheet, sheetBackStack = emptyList(), showActionDock = false))) {
            director.openDirectorOverlay(sheet)
        }
    }

    @Test fun sceneCommitRemovesEvictedImagesAndDismissesOnlyTheMatchingStudio() {
        val updated = theater.copy(scenes = listOf(SceneItem(id = "new")))
        val ready = initial.director.copy(sceneState = Async.Success(Unit), sceneCustomNote = "")
        val cleaned = initial.reader.copy(
            sheet = SheetState.None,
            sheetBackStack = emptyList(),
            lightboxItems = listOf(retained),
            lightboxIndex = 0,
        )
        assertChange(initial.copy(session = initial.session.copy(theater = updated), director = ready, reader = cleaned)) {
            director.applySceneMutation {
                DirectorSceneMutation(
                    theater = updated,
                    director = ready,
                    removeFromLightbox = { it.sceneId == "old" },
                    dismissIfMatching = studio,
                )
            }
        }
    }

    @Test fun staleSceneResultsLeaveOtherSheetsAndUnchangedSlicesAlone() {
        director.applySceneMutation { null }
        assertSame(initial, mutable.value)
        val updated = theater.copy(scenes = emptyList())
        assertChange(initial.copy(session = initial.session.copy(theater = updated))) {
            director.applySceneMutation {
                DirectorSceneMutation(theater = updated, dismissIfMatching = SheetState.SceneStudio("other"))
            }
        }
    }

    @Test fun consumingOneShotOnlyReplacesTheTargetReceipt() {
        val second = receipt.copy(requestId = "second")
        val pending = initial.session.pendingReceipts + (second.requestId to second)
        assertChange(initial.copy(session = initial.session.copy(pendingReceipts = pending))) {
            director.putPendingReceipt(second)
        }
        val cleared = receipt.copy(attachedOneShotNote = "")
        val updated = pending + (receipt.requestId to cleared)
        assertChange(initial.copy(session = initial.session.copy(pendingReceipts = updated))) {
            director.putPendingReceipt(cleared)
        }
        assertSame(second, mutable.value.session.pendingReceipts[second.requestId])
    }

    @Test fun sessionTransformRetriesAgainstTheLatestDirectorSnapshot() {
        overlap(
            first = { pause ->
                session.updateSessionWithState { cur ->
                    pause()
                    cur.session.copy(loadedMessageLimit = cur.director.pinnedLoreCardIds.size)
                }
            },
            second = { director.updateDirector { it.copy(pinnedLoreCardIds = setOf("new")) } },
        )
        assertEquals(1, mutable.value.session.loadedMessageLimit)
        assertEquals(setOf("new"), mutable.value.director.pinnedLoreCardIds)
    }

    @Test fun sceneRetryPreservesConcurrentStreamAndReceiptChanges() {
        val active = ActiveStreamMeta(true, "book", "next")
        val pending = mapOf("next" to receipt.copy(requestId = "next"))
        overlap(
            first = { pause ->
                director.applySceneMutation { cur ->
                    pause()
                    DirectorSceneMutation(theater = cur.session.theater?.copy(scenes = emptyList()))
                }
            },
            second = { session.updateSession { it.copy(activeStream = active, pendingReceipts = pending) } },
        )
        val current = mutable.value.session
        assertTrue(requireNotNull(current.theater).scenes.isEmpty())
        assertSame(active, current.activeStream)
        assertSame(pending, current.pendingReceipts)
    }

    // Force a competing commit between snapshot and publication. Retries pass the already-open latch.
    private fun overlap(first: (() -> Unit) -> Unit, second: () -> Unit) {
        val snapshotRead = CountDownLatch(1)
        val resume = CountDownLatch(1)
        val worker = Executors.newSingleThreadExecutor()
        try {
            val task = worker.submit {
                first {
                    snapshotRead.countDown()
                    check(resume.await(10, TimeUnit.SECONDS))
                }
            }
            assertTrue(snapshotRead.await(10, TimeUnit.SECONDS))
            second()
            resume.countDown()
            task.get(10, TimeUnit.SECONDS)
        } finally {
            resume.countDown()
            worker.shutdownNow()
        }
    }
}
