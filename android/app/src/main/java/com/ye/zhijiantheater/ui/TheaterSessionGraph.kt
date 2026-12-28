package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.ZhijianApp
import com.ye.zhijiantheater.data.GatewayWorkOwner
import com.ye.zhijiantheater.data.GatewayWorkScope
import com.ye.zhijiantheater.data.model.BootstrapResponse
import com.ye.zhijiantheater.data.model.LightboxItem
import com.ye.zhijiantheater.data.model.ModelOption
import com.ye.zhijiantheater.data.model.SendReceipt
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Only construct passive dependencies here. The ViewModel binds callbacks before starting observers. */
internal class TheaterSessionGraph(val app: ZhijianApp) {
    val vmScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val gatewayWork = GatewayWorkScope(vmScope)
    private val repo = app.repository
    private val actions = TheaterActionProxy()
    private val mutableState = MutableStateFlow(TheaterUiState())
    val state = mutableState.asStateFlow()
    val host: TheaterCoordinatorHost = DefaultTheaterCoordinatorHost(gatewayWork, mutableState, MutableStateFlow(""), actions)
    val loadSeq = AtomicLong(0)

    val streamingCoordinator = StreamingCoordinator(repo) { meta ->
        mutableState.update { it.copy(session = it.session.copy(activeStream = meta)) }
    }
    private val sendGateway = RoutingSendGateway(
        RepositorySendGateway(repo),
        StandaloneSendGateway(repo, app.vaultRepository) { host.activeProjectId },
    ) { state.value.connection.standaloneMode }
    val receiptCoordinator = ReceiptSyncCoordinator(host, sendGateway, streamingCoordinator, repo::getActiveStreamCursor)
    val sendOrchestrator = SendOrchestrator(host, sendGateway, streamingCoordinator, receiptCoordinator) { archiveOld, recap ->
        actions.navigation.createNewBlankSession(null, archiveOld, recap)
    }
    val sessionActions = SessionActionsCoordinator(host, sendGateway, sendOrchestrator::extractLastStoryTurn)
    val interruptedDraft = InterruptedDraftController(app.vaultRepository, host, streamingCoordinator, receiptCoordinator.control)
    val streamSlotBusy = { sendOrchestrator.currentStreamRequestId != null }

    val mediaCoordinator = TheaterMediaPrefsCoordinator(host, repo, app)
    val directorCoordinator = DirectorLoreCoordinator(host, repo, receiptCoordinator, mediaCoordinator::verifyMessageContext)
    val vaultCoordinator = VaultCoordinator(
        app.vaultRepository, host, app.prefs, repo::saveNovelModel, streamSlotBusy, app,
    ) { actions.loadBookshelf() }
    val connectionCoordinator = ConnectionCoordinator(
        host, repo, loadSeq, vmScope, app.gatewayWork::switch, streamSlotBusy, vaultCoordinator::onGatewayConnected, actions::openNovel,
    )
    val foreground = TheaterForegroundCoordinator(
        app, host, receiptCoordinator, { actions.loadBookshelf() }, vaultCoordinator::onGatewayConnected,
    )

    val books = BookNavigationCoordinator(app, host, actions, loadSeq, directorCoordinator, receiptCoordinator, foreground)
    val theaterLoadCoordinator = TheaterLoadCoordinator(
        host, repo, receiptCoordinator, loadSeq, books.pendingReturnExitMs, vaultCoordinator::onGatewayConnected,
    )
    val gallery = GalleryManageController(
        app, repo, vmScope, mutableState, host.prefsMutex, host::showToast, mediaCoordinator::removeLightboxItems,
    ) { block -> gatewayWork.launch { block() } }
    val imageRelay = LocalImageRelayController(repo, vmScope, mutableState, host::showToast) { block ->
        gatewayWork.launch { block() }
    }
    val relayCacheDiagnostics = RelayCacheDiagnosticsCoordinator(app.vaultRepository, gatewayWork, mutableState, host::showToast)

    fun <T> bindActions(target: T) where T : TheaterCoordinatorActions, T : SessionNavigationController {
        actions.bind(target, target)
    }

    fun createChannels(select: (ModelOption) -> Unit, fallback: (ModelOption) -> Unit) =
        ChannelCoordinator(repo, gatewayWork, mutableState, host::showToast, select, fallback, relayCacheDiagnostics)

    fun createLocalWorkspace(openNotification: (String, String?) -> Unit) = LocalWorkspaceCoordinator(
        app, host, actions, streamingCoordinator, receiptCoordinator.control, connectionCoordinator,
        { vaultCoordinator.refreshSummary() }, openNotification, relayCacheDiagnostics::leaveWorkspace,
        closeSheet = { actions.navigation.closeSheet() },
    )

    fun createGatewayOwner(save: suspend () -> Unit, reset: (BootstrapResponse) -> Unit, resumed: () -> Unit) =
        GatewayWorkOwner(gatewayWork, mediaCoordinator::finishPendingWrites, save, reset, resumed)

    fun createStudyVault(enterLocal: suspend () -> Unit) = StudyVaultController(
        app, vmScope, state, actions.navigation::openSheet, enterLocal,
        { book, sid -> actions.loadBookshelf(autoOpenProjectId = book, autoOpenSessionId = sid) }, host::showToast,
        isBusy = { state.value.session.busyForModeSwitch(streamSlotBusy()) },
    )

    fun createPlayerPersonas() = buildPlayerPersonaController(app, vmScope, state, actions.navigation::openSheet) {
        host.refreshTheater(silent = true)
    }

    fun createCardForge(enterLocal: suspend () -> Unit) = CardForgeController.create(
        app, vmScope, state, actions.navigation::openSheet, enterLocal,
        { book -> actions.loadBookshelf(autoOpenProjectId = book) }, host::showToast, imageRelay::refresh,
    )

    fun createStoryBranch() = buildLocalStoryBranchController(
        app, vmScope, state, streamSlotBusy, { host.refreshTheater(silent = true) }, actions::openNovel, host::showToast,
    )

    fun createEpisodeMemory() = buildEpisodeMemoryController(app, state, streamSlotBusy, host::showToast)
}

/** Constructor delegates need a stable receiver before their owning ViewModel exists. */
internal class TheaterActionProxy : TheaterCoordinatorActions, WorkspaceNavigationPort {
    private lateinit var actions: TheaterCoordinatorActions
    lateinit var navigation: SessionNavigationController
        private set

    fun bind(actions: TheaterCoordinatorActions, navigation: SessionNavigationController) {
        check(!this::actions.isInitialized)
        this.actions = actions
        this.navigation = navigation
    }

    override fun openNovel(projectId: String, sessionId: String?) = navigation.openNovel(projectId, sessionId)
    override fun probeUsbQuick() = navigation.probeUsbQuick()
    override fun loadBookshelf(refreshModels: Boolean, autoOpenProjectId: String?, autoOpenSessionId: String?) =
        navigation.loadBookshelf(refreshModels, autoOpenProjectId, autoOpenSessionId)
    override fun openPairingScreen() = navigation.openPairingScreen()

    override fun emitEffect(effect: TheaterEffect) = actions.emitEffect(effect)
    override fun showToast(msg: String) = actions.showToast(msg)
    override fun triggerLightHaptic() = actions.triggerLightHaptic()
    override fun isAppForeground() = actions.isAppForeground()
    override fun startMonitor(heroineName: String, sessionId: String) = actions.startMonitor(heroineName, sessionId)
    override fun stopMonitor(sessionId: String) = actions.stopMonitor(sessionId)
    override suspend fun loadTheaterInternal(
        projectId: String, sessionId: String?, source: String?, silent: Boolean, overrideLimit: Int?,
    ) = actions.loadTheaterInternal(projectId, sessionId, source, silent, overrideLimit)
    override fun refreshTheater(silent: Boolean) = actions.refreshTheater(silent)
    override fun refreshQuota(force: Boolean) = actions.refreshQuota(force)
    override fun refreshUsageLedger() = actions.refreshUsageLedger()
    override fun recomputeSearch(latest: Boolean) = actions.recomputeSearch(latest)
    override fun persistVisibleProject() = actions.persistVisibleProject()
    override fun effectiveModel() = actions.effectiveModel()
    override suspend fun bindModel(projectId: String, sessionId: String, modelId: String) =
        actions.bindModel(projectId, sessionId, modelId)
    override suspend fun consumeOneShot(receipt: SendReceipt) = actions.consumeOneShot(receipt)
    override fun noteVersionFor(projectId: String) = actions.noteVersionFor(projectId)
    override fun removeLightboxItems(cur: TheaterUiState, predicate: (LightboxItem) -> Boolean) =
        actions.removeLightboxItems(cur, predicate)
    override fun showLightbox(imageUrl: String, title: String, sceneId: String?, galleryFile: String?) =
        actions.showLightbox(imageUrl, title, sceneId, galleryFile)
    override fun updateComposerText(text: String) = actions.updateComposerText(text)
}
