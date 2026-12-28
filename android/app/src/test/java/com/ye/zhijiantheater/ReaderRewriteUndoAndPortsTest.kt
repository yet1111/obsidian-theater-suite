package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.cardforge.CardForgeEngine
import com.ye.zhijiantheater.data.cardforge.ForgeCardCommitter
import com.ye.zhijiantheater.data.cardforge.ForgeImageExecutor
import com.ye.zhijiantheater.data.cardforge.ForgeTextExecutor
import com.ye.zhijiantheater.data.cardimport.CardImageRole
import com.ye.zhijiantheater.data.cardimport.CardImageSanitizer
import com.ye.zhijiantheater.data.cardimport.CardImportLimits
import com.ye.zhijiantheater.data.model.MessageVariant
import com.ye.zhijiantheater.data.model.ProjectMeta
import com.ye.zhijiantheater.data.model.RelayProfile
import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.ui.*
import com.ye.zhijiantheater.ui.components.overlays.vaultSyncActions
import com.ye.zhijiantheater.ui.components.relay.RelayAction
import com.ye.zhijiantheater.ui.components.relay.RelayDraft
import com.ye.zhijiantheater.ui.components.relay.dispatchTo
import com.ye.zhijiantheater.ui.screens.reader.ReaderRewriteUndoPort
import com.ye.zhijiantheater.ui.screens.reader.RewriteUndoSnapshot
import com.ye.zhijiantheater.ui.screens.reader.restoreReaderRewrite
import java.io.File
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class ReaderRewriteUndoAndPortsTest {
    @get:Rule val folder = TemporaryFolder()

    private val undo = RewriteUndoSnapshot("row", "old", "原段", 5_000, "request", "book", "chapter")
    private val rewritten = TheaterMessage(
        id = undo.msgId, text = "重写", activeVariantId = "new",
        variants = listOf(MessageVariant("old", "原段"), MessageVariant("new", "重写")),
    )
    private val live = StreamingLiveState(
        active = true, projectId = undo.bookId, sessionId = undo.sessionId, targetMsgId = undo.msgId, mode = "swipe",
    )

    private inner class UndoPort(message: TheaterMessage = rewritten) : ReaderRewriteUndoPort {
        val theater = TheaterResponse(project = ProjectMeta(id = undo.bookId), activeSessionId = undo.sessionId, messages = listOf(message))
        override val state = MutableStateFlow(TheaterUiState(session = SessionState(theater = theater)))
        override val streamingLiveState = MutableStateFlow(StreamingLiveState())
        var request: String? = undo.requestId
        var stops = 0
        val selections = mutableListOf<Pair<TheaterMessage, String>>()
        val toasts = mutableListOf<String>()

        override fun activeStreamRequestId() = request
        override fun cancelStreaming() { stops++ }
        override fun selectMessageVariant(msg: TheaterMessage, variantId: String) { selections += msg to variantId }
        override fun showToast(msg: String) { toasts += msg }
        suspend fun restore() = restoreReaderRewrite(this, undo.bookId, undo.sessionId, undo)
    }

    @Test fun undoStopsOnlyItsOwnRewriteAndWaitsForTheChapterToSettle() = runTest {
        val port = UndoPort()
        val settled = port.state.value
        port.state.value = settled.copy(session = settled.session.copy(swipeBusyMsgId = undo.msgId))
        port.streamingLiveState.value = live
        val pending = async(start = CoroutineStart.UNDISPATCHED) { port.restore() }
        assertEquals(1, port.stops)
        port.streamingLiveState.value = live.copy(active = false)
        testScheduler.runCurrent()
        assertFalse(pending.isCompleted)
        port.streamingLiveState.value = StreamingLiveState()
        testScheduler.runCurrent()
        assertTrue(port.selections.isEmpty())
        assertFalse(pending.isCompleted)
        port.request = null
        port.state.value = settled
        pending.await()
        assertEquals(listOf(rewritten to "old"), port.selections)
        assertTrue(port.toasts.isEmpty())
        assertEquals(0L, testScheduler.currentTime)
    }

    @Test fun undoDoesNotCancelOrSelectAgainstAReplacementRequest() = runTest {
        val port = UndoPort()
        port.streamingLiveState.value = live
        port.request = "replacement"
        port.restore()
        assertEquals(0, port.stops)
        port.request = undo.requestId
        val pending = async(start = CoroutineStart.UNDISPATCHED) { port.restore() }
        assertEquals(1, port.stops)
        port.request = "replacement"
        port.streamingLiveState.value = live.copy(taskId = "another-task")
        pending.await()
        assertEquals(1, port.stops)
        assertTrue(port.toasts.isEmpty() && port.selections.isEmpty())
        assertEquals(0L, testScheduler.currentTime)
    }

    @Test fun undoDoesNotRestoreIfANewRequestTakesOverDuringTheChapterRefresh() = runTest {
        val port = UndoPort()
        val settled = port.state.value
        port.state.value = settled.copy(session = settled.session.copy(swipeBusyMsgId = undo.msgId))
        val pending = async(start = CoroutineStart.UNDISPATCHED) { port.restore() }
        assertFalse(pending.isCompleted)
        port.request = "replacement"
        port.state.value = settled
        pending.await()
        assertEquals(0, port.stops)
        assertTrue(port.selections.isEmpty() && port.toasts.isEmpty())
    }

    @Test fun timeoutWarnsIfBusyButRecoversASettledChapterWithAStaleCursor() = runTest {
        val port = UndoPort()
        val settled = port.state.value
        port.streamingLiveState.value = live.copy(active = false)
        port.state.value = settled.copy(session = settled.session.copy(isCancelling = true))
        port.restore()
        assertEquals(10_000L, testScheduler.currentTime)
        assertEquals(listOf("重写尚未停止，请稍后在版本栏选择原段"), port.toasts)
        assertTrue(port.selections.isEmpty())
        port.state.value = settled
        port.restore()
        assertEquals(20_000L, testScheduler.currentTime)
        assertEquals(0, port.stops)
        assertEquals(listOf(rewritten to "old"), port.selections)
        assertEquals(1, port.toasts.size)
    }

    @Test fun undoReportsSingleVariantAndLeavesAnotherChapterUntouched() = runTest {
        val port = UndoPort(rewritten.copy(text = "原段", activeVariantId = "old", variants = rewritten.variants.take(1)))
        port.restore()
        assertEquals(listOf("原段已保留，暂无其他变体"), port.toasts)
        val other = port.theater.copy(activeSessionId = "other", messages = listOf(rewritten))
        port.state.value = TheaterUiState(session = SessionState(theater = other))
        port.restore()
        assertEquals(1, port.toasts.size)
        assertTrue(port.selections.isEmpty())
    }

    @Test fun undoCancellationPropagatesWithoutLateUiActions() = runTest {
        val port = UndoPort()
        port.streamingLiveState.value = live.copy(targetMsgId = "")
        val pending = launch(start = CoroutineStart.UNDISPATCHED) { port.restore() }
        pending.cancelAndJoin()
        port.streamingLiveState.value = live
        testScheduler.advanceUntilIdle()
        assertTrue(pending.isCancelled)
        assertEquals(0, port.stops)
        assertTrue(port.toasts.isEmpty() && port.selections.isEmpty())
    }

    private data class Call(val name: String, val args: List<Any?>)
    private val calls = mutableListOf<Call>()
    private fun call(name: String, vararg args: Any?) = Call(name, args.toList())

    private inline fun <reified T> recordingPort(): T =
        Proxy.newProxyInstance(T::class.java.classLoader, arrayOf(T::class.java)) { _, method, args ->
            calls += Call(method.name, args?.toList().orEmpty())
            null
        } as T

    @Test fun workspaceNavigationForwardsOnlyTheRequestedNavigationAndBindsOnce() {
        val bridge = TheaterActionProxy()
        val workspace: WorkspaceNavigationPort = bridge
        val coordinator = recordingPort<TheaterCoordinatorActions>()
        val navigation = recordingPort<SessionNavigationController>()
        bridge.bind(coordinator, navigation)
        assertTrue(calls.isEmpty())
        workspace.openNovel("book", "chapter")
        workspace.probeUsbQuick()
        workspace.loadBookshelf(autoOpenProjectId = "book", autoOpenSessionId = "chapter")
        workspace.loadBookshelf(refreshModels = true)
        workspace.openPairingScreen()
        bridge.showToast("已切换")
        assertEquals(listOf(
            call("openNovel", "book", "chapter", null),
            call("probeUsbQuick"),
            call("loadBookshelf", false, "book", "chapter"),
            call("loadBookshelf", true, null, null),
            call("openPairingScreen"),
            call("showToast", "已切换"),
        ), calls)
        assertThrows(IllegalStateException::class.java) { bridge.bind(coordinator, navigation) }
    }

    @Test fun compatibilityControllerRetainsAllSevenDomainsAndTheirDefaults() {
        val controller = recordingPort<TheaterController>()
        val navigation: SessionNavigationController = controller
        val composer: ComposerDraftController = controller
        val turns: TurnSendController = controller
        val media: ReaderMediaController = controller
        val director: DirectorLoreController = controller
        val relay: RelayChannelController = controller
        val vault: VaultSyncController = controller
        navigation.initialize()
        composer.appendQuoteToComposer("引文")
        turns.sendMessage()
        media.openLightbox("image", "图")
        director.openSuggestSheet()
        relay.openModelsSheet()
        vault.syncLocalVault()
        assertEquals(listOf(
            call("initialize", null, null), call("appendQuoteToComposer", "引文"), call("sendMessage", null),
            call("openLightbox", "image", "图", null, null), call("openSuggestSheet", false),
            call("openModelsSheet", false), call("syncLocalVault"),
        ), calls)
    }

    @Test fun relayDispatchWorksWithoutAggregateOrOptionalCapabilities() {
        val relay = recordingPort<RelayChannelController>()
        assertFalse(relay is TheaterController)
        val profile = RelayProfile(id = "p")
        val draft = RelayDraft(
            id = profile.id, name = "中转", protocol = "openai", baseUrl = "https://relay.example", apiKey = null,
            defaultModel = "main", models = listOf("main"), reasoningEffort = "high", temperature = 0.5, maxTokens = 2048, enabled = true,
        )
        var saved = false
        val onSaved = { saved = true }
        listOf(
            RelayAction.Refresh, RelayAction.SelectModel(profile, "main"), RelayAction.UpdateEffort(profile, "low"),
            RelayAction.UpdateProtocol(profile, "gemini"), RelayAction.SaveProfile(draft, onSaved),
            RelayAction.DeleteProfile("p"), RelayAction.TestProfile(null, draft.protocol, draft.baseUrl, null),
            RelayAction.ClearTest, RelayAction.RefreshCcs, RelayAction.ImportCcs(listOf("ref")), RelayAction.DeepTestProfile(profile),
            RelayAction.UpdateSystemPromptMode(profile, "system"), RelayAction.LoadCacheSnapshot(profile, null),
            RelayAction.ProbeCache(profile, null), RelayAction.UpdateCacheHintPref(profile, null),
        ).forEach { it.dispatchTo(relay) }
        assertEquals(listOf(
            call("refreshRelays"), call("selectRelayModel", profile, "main"), call("updateRelayEffort", profile, "low"),
            call("updateRelayProtocol", profile, "gemini"),
            call("saveRelayProfile", "p", draft.name, draft.protocol, draft.baseUrl, null, "main", draft.models,
                "high", 0.5, 2048, true, "system", onSaved),
            call("deleteRelayProfile", "p"), call("testRelayProfile", null, draft.protocol, draft.baseUrl, null),
            call("clearRelayTestState"), call("refreshCcsChannels"), call("importCcsChannels", listOf("ref")),
            call("deepTestRelayProfile", profile, null),
        ), calls)
        assertFalse(saved)
    }

    @Test fun vaultCallbacksUseOnlyTheSyncPortAndRetainBookIds() {
        val vault = recordingPort<VaultSyncController>()
        assertFalse(vault is TheaterController)
        val actions = vault.vaultSyncActions()
        assertTrue(calls.isEmpty())
        actions.sync()
        actions.export("first")
        actions.adopt("second")
        assertEquals(listOf(call("syncLocalVault"), call("exportDivergedArchive", "first"), call("adoptMacArchiveHead", "second")), calls)
    }

    @Test fun clearAfterCancellationRunsOnlyOnTheInjectedCleanupScope() = runBlocking {
        val scheduler = TestCoroutineScheduler()
        val cleanup = CoroutineScope(SupervisorJob() + StandardTestDispatcher(scheduler))
        val worker = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val controller = CardForgeController(
                scope = worker,
                cleanupScope = cleanup,
                engine = stagingEngine(),
                currentState = { TheaterUiState() },
                resolveOwnerKey = { "local" },
                ensureLocalForCommit = { "local" },
                openSheet = {},
                onBookCommitted = {},
                toast = {},
                openInputStream = { null },
                refreshImageRelay = {},
            )
            controller.importImageStream(CardImageRole.AVATAR) { byteArrayOf(1, 2, 3).inputStream() }
            val state = withTimeout(5_000) { controller.uiState.first { !it.isBusy } }
            assertNull(state.errorMessage)
            val dir = requireNotNull(state.sessionStagingDir)
            assertTrue(state.assets.getValue(CardImageRole.AVATAR).sanitized.isFile)
            worker.cancel()
            controller.clear()
            val cleanupJob = requireNotNull(cleanup.coroutineContext[Job])
            assertTrue(dir.isDirectory)
            assertTrue(cleanupJob.children.any())
            scheduler.runCurrent()
            assertFalse(dir.exists())
            assertTrue(cleanupJob.children.none())
        } finally {
            worker.cancel()
            cleanup.cancel()
        }
    }

    @Test fun cardForgeHasNoProcessWideCoroutineScope() {
        val controllerFields = CardForgeController::class.java.declaredFields.filter { Modifier.isStatic(it.modifiers) }
        val companionFields = CardForgeController.Companion::class.java.declaredFields
        val scopes = (controllerFields + companionFields).filter { CoroutineScope::class.java.isAssignableFrom(it.type) }
        assertTrue(scopes.isEmpty())
    }

    private fun stagingEngine() = CardForgeEngine(
        stagingRoot = folder.newFolder("staging"),
        textExecutor = object : ForgeTextExecutor {
            override suspend fun complete(
                ownerKey: String, modelSelection: String, systemPrompt: String, userPrompt: String,
                maxTokens: Int, reasoningEffort: String?,
            ): String = error("Unexpected text request")
        },
        imageExecutor = ForgeImageExecutor { _, _, _ -> error("Unexpected image request") },
        committer = ForgeCardCommitter { _, _, _ -> error("Unexpected commit") },
        onCommitted = {},
        sanitizer = object : CardImageSanitizer {
            override fun sanitize(source: File, output: File, role: CardImageRole, limits: CardImportLimits) {
                source.copyTo(output)
            }
        },
    )
}
