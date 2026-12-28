package com.ye.zhijiantheater.ui

import android.app.Application
import android.os.SystemClock
import androidx.lifecycle.AndroidViewModel
import com.ye.zhijiantheater.ZhijianApp
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.GatewayIdentityLogic
import com.ye.zhijiantheater.data.relay.RelayCacheHintPref
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.service.GenerationMonitorService
import com.ye.zhijiantheater.ui.components.relay.RelayCacheDiagnosticsController
import com.ye.zhijiantheater.ui.components.relay.RelaySystemModeController
import com.ye.zhijiantheater.ui.screens.reader.ReaderBottomModeLogic
import com.ye.zhijiantheater.ui.screens.reader.ReaderRewriteUndoPort
import com.ye.zhijiantheater.ui.screens.reader.RewriteUndoSnapshot
import java.util.Calendar
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*

class TheaterViewModel private constructor(private val graph: TheaterSessionGraph) :
    AndroidViewModel(graph.app), TheaterController, TheaterCoordinatorActions, ReaderRewriteUndoPort,
    ReaderMediaController by graph.mediaCoordinator,
    DirectorLoreController by graph.directorCoordinator,
    VaultSyncController by graph.vaultCoordinator,
    RelaySystemModeController, RelayCacheDiagnosticsController {
    constructor(application: Application) : this(TheaterSessionGraph(application as ZhijianApp))

    private val app = graph.app
    private val repo = app.repository
    private val gateway = app.gatewayClient
    private val prefs = app.prefs
    private val host = graph.host
    private val _state = host.state
    private val loadSeq = graph.loadSeq
    private val gatewayWork = graph.gatewayWork
    private val vaultCoordinator = graph.vaultCoordinator
    private val sendOrchestrator = graph.sendOrchestrator
    private val draftJobs = mutableMapOf<String, Job>()
    private var toastJob: Job? = null

    override val state = graph.state
    override val composerTextFlow = host.composerText.asStateFlow()
    override val composerSyncFlow = host.composerSync.asStateFlow()
    override val streamingLiveState = graph.streamingCoordinator.liveState
    override val highlightedMsgIdsFlow: StateFlow<Set<String>>
    override val visibleSessionReceiptsFlow: StateFlow<List<SendReceipt>>
    private val _effects = MutableSharedFlow<TheaterEffect>(extraBufferCapacity = 32)
    override val effects = _effects.asSharedFlow()
    private val _rewriteUndo = MutableStateFlow<RewriteUndoSnapshot?>(null)
    internal val rewriteUndoFlow: StateFlow<RewriteUndoSnapshot?> = _rewriteUndo.asStateFlow()
    internal fun clearRewriteUndo() { _rewriteUndo.value = null }
    override fun activeStreamRequestId(): String? = sendOrchestrator.currentStreamRequestId

    val interruptedDraft = graph.interruptedDraft
    val gallery = graph.gallery
    val imageRelay = graph.imageRelay
    val studyVault: StudyVaultController
    val playerPersonas: PlayerPersonaController
    val cardForge: CardForgeController
    val storyBranch: LocalStoryBranchController
    internal val episodeMemory: EpisodeMemoryController?
    private val channelCoordinator: ChannelCoordinator = graph.createChannels(::selectModel, ::applyModelInternal)
    internal val localWorkspaceCoordinator = graph.createLocalWorkspace(::openNotification)
    val sheetStack = SheetStackController(_state) { page ->
        if (page == SheetState.ByokWizard) localWorkspaceCoordinator.closeByokWizard()
        if (page is SheetState.BookDossier) closeLoreEntryDetail()
    }
    private val gatewayOwner = graph.createGatewayOwner(::saveBeforeGatewaySwitch, ::resetAfterGatewaySwitch) {
        vaultCoordinator.refreshSummary()
        if (_state.value.route == AppRoute.SPLASH && localWorkspaceCoordinator.initializationJob?.isActive == false) {
            localWorkspaceCoordinator.initializationJob = null
            initialize()
        }
    }

    init {
        graph.bindActions(this)
        highlightedMsgIdsFlow = TheaterUiDerivedLogic.highlightedMsgIdsFlow(state, graph.vmScope)
        visibleSessionReceiptsFlow = TheaterUiDerivedLogic.visibleSessionReceiptsFlow(state, graph.vmScope)
        app.gatewayWork.register(gatewayOwner)
        graph.relayCacheDiagnostics.observeChanges(graph.vmScope)
        _state.update { it.copy(reader = it.reader.copy(nightClockHour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY))) }
        observeTheaterConnection(graph.vmScope, host, app, graph.mediaCoordinator)
        interruptedDraft.observeStreamCompletion()
        studyVault = graph.createStudyVault(::ensureLocalForVault)
        playerPersonas = graph.createPlayerPersonas()
        cardForge = graph.createCardForge(::ensureLocalForVault)
        storyBranch = graph.createStoryBranch()
        episodeMemory = graph.createEpisodeMemory()
    }

    override fun onCleared() {
        try {
            studyVault.closePreview()
            playerPersonas.clear()
            cardForge.clear()
            app.gatewayWork.unregister(gatewayOwner)
            graph.receiptCoordinator.clearAllAutoVerifyJobs()
            app.mdnsDiscovery.stop()
        } finally {
            graph.vmScope.cancel()
            super.onCleared()
        }
    }

    override fun emitEffect(effect: TheaterEffect) {
        _effects.tryEmit(effect)
        dispatchTheaterEffect(effect, _state, ::openModelsSheet)
    }

    private suspend fun saveBeforeGatewaySwitch() {
        val pid = host.loadedLocalProject.takeIf { it.isNotBlank() && it == host.activeProjectId } ?: return
        host.localWrite {
            host.saveDirtyDraft(pid, repo::saveDraft)
            repo.saveLocalTypography(pid, _state.value.reader.localTypography)
            graph.directorCoordinator.persistNotesForProject(pid, graph.directorCoordinator.noteVersionFor(pid), _state.value)
        }
    }

    private fun resetAfterGatewaySwitch(bootstrap: BootstrapResponse) {
        if (AppEdition.allowMacGateway) app.mdnsDiscovery.start()
        GenerationMonitorService.cancelCompletionNotification(app)
        host.clearNavigationPointers()
        host.loadedLocalProject = ""
        host.syncComposerText("")
        host.markDraftClean()
        graph.receiptCoordinator.clearAllAutoVerifyJobs()
        graph.receiptCoordinator.receiptLorePins.clear()
        graph.receiptCoordinator.receiptNoteVersions.clear()
        graph.directorCoordinator.clearGatewayNotes()
        graph.mediaCoordinator.clearGatewayPreferences()
        imageRelay.clearTest()
        graph.relayCacheDiagnostics.reset()
        graph.streamingCoordinator.reset()
        graph.books.pendingReturnExitMs.clear()
        draftJobs.clear()
        _state.update {
            val next = graph.connectionCoordinator.applyBootstrap(it.afterGatewaySwitch(), bootstrap, offline = false)
            next.copy(connection = next.connection.copy(workspace = app.workspaceHolder.current.value))
        }
    }

    override fun onAppBackgrounded() = graph.foreground.background()
    override fun onAppResumed() = graph.foreground.resume()
    override fun initialize(pendingProjectId: String?, pendingSessionId: String?) =
        localWorkspaceCoordinator.initialize(pendingProjectId, pendingSessionId)
    override fun openByokWizard() = localWorkspaceCoordinator.openByokWizard()
    override fun enterLocalWorkspace() = localWorkspaceCoordinator.enterLocalWorkspace()
    override fun selectPrologueChoice(choiceId: String) = localWorkspaceCoordinator.selectPrologueChoice(choiceId)
    override fun resetPrologueBook() = localWorkspaceCoordinator.resetPrologueBook()
    override fun clearByokTestState() = localWorkspaceCoordinator.clearByokTestState()
    override fun testByokConnection(protocol: String, baseUrl: String, apiKey: String) =
        localWorkspaceCoordinator.testByokConnection(protocol, baseUrl, apiKey)
    override fun saveByokProvider(name: String, protocol: String, baseUrl: String, apiKey: String, defaultModel: String,
        models: List<String>, reasoningEffort: String, temperature: Double?, maxTokens: Int?, onSaved: () -> Unit) =
        localWorkspaceCoordinator.saveByokProvider(
            name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort, temperature, maxTokens, onSaved,
        )

    fun openNotification(projectId: String, sessionId: String?, gatewayId: String? = null) {
        gatewayWork.launch {
            localWorkspaceCoordinator.initializationJob?.join()
            if (!GatewayIdentityLogic.acceptsNotification(gatewayId, gateway.pinnedGatewayId.value)) {
                showToast("该通知已失效或来自另一台 Mac，已忽略")
                return@launch
            }
            if (_state.value.connection.config.accessKey.isNotBlank()) openNovel(projectId, sessionId)
        }
    }

    override fun probeUsbQuick() {
        if (!AppEdition.allowMacGateway || _state.value.connection.isLocalWorkspace) return
        gatewayWork.launch {
            val ok = gateway.ping("http://127.0.0.1:8788", quick = true).isSuccess
            _state.update { it.copy(connection = it.connection.copy(usbReachable = ok)) }
        }
    }
    override fun handlePairDeepLink(url: String?, key: String?) = graph.connectionCoordinator.prefillPairing(url, key)

    override fun pairAndConnect(url: String, accessKey: String, keyFromSavedConfig: Boolean) =
        graph.connectionCoordinator.pairAndConnect(url, accessKey, keyFromSavedConfig)

    override fun loadBookshelf(refreshModels: Boolean, autoOpenProjectId: String?, autoOpenSessionId: String?) =
        graph.connectionCoordinator.loadBookshelf(refreshModels, autoOpenProjectId, autoOpenSessionId)

    override fun openNovel(projectId: String, sessionId: String?, source: String?) {
        if (studyVault.isMaintaining) return showToast("正在整理书架数据，请稍候")
        graph.books.openNovel(projectId, sessionId, source)
    }
    override fun continueLastReading() { _state.value.lastReadNovel?.let { openNovel(it.id) } }

    override fun refreshRelays() {
        if (_state.value.connection.isLocalWorkspace || _state.value.route != AppRoute.PAIRING) {
            channelCoordinator.refreshRelays()
            return
        }
        gatewayWork.launch {
            if (gateway.ping(gateway.activeBaseUrl.value, quick = true).isSuccess) {
                channelCoordinator.refreshRelays()
            } else {
                _state.update { it.copy(relay = it.relay.copy(actionError = "网关身份不匹配或离线，请先核对配对信息")) }
            }
        }
    }
    override fun saveRelayProfile(
        id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String, temperature: Double?, maxTokens: Int?,
        enabled: Boolean, systemPromptMode: String, onSaved: () -> Unit,
    ) = channelCoordinator.saveRelayProfile(
        id, name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort,
        temperature, maxTokens, enabled, systemPromptMode, onSaved,
    )
    override fun updateRelayEffort(profile: RelayProfile, effort: String) = channelCoordinator.updateRelayEffort(profile, effort)
    override fun updateRelayProtocol(profile: RelayProfile, protocol: String) = channelCoordinator.updateRelayProtocol(profile, protocol)
    override fun updateRelaySystemPromptMode(profile: RelayProfile, mode: String) =
        channelCoordinator.updateRelaySystemPromptMode(profile, mode)
    override fun loadRelayCacheSnapshot(profile: RelayProfile, modelId: String?) =
        graph.relayCacheDiagnostics.loadSnapshot(profile, modelId)
    override fun probeRelayCache(profile: RelayProfile, modelId: String?) =
        graph.relayCacheDiagnostics.probe(profile, modelId)
    override fun updateRelayCacheHintPref(
        profile: RelayProfile,
        modelId: String?,
        stickyRoutingPref: RelayCacheHintPref?,
        cacheControlPref: RelayCacheHintPref?,
    ) = graph.relayCacheDiagnostics.updatePreference(profile, modelId, stickyRoutingPref, cacheControlPref)
    override fun deleteRelayProfile(id: String) = channelCoordinator.deleteRelayProfile(id)
    override fun testRelayProfile(id: String?, protocol: String, baseUrl: String, apiKey: String?) =
        channelCoordinator.testRelayProfile(id, protocol, baseUrl, apiKey)
    override fun clearRelayTestState() = channelCoordinator.clearRelayTestState()
    override fun selectRelayModel(profile: RelayProfile, upstreamModelId: String) =
        channelCoordinator.selectRelayModel(profile, upstreamModelId)
    override fun refreshCcsChannels() = channelCoordinator.refreshCcsChannels()
    override fun importCcsChannels(ccsRefs: List<String>) = channelCoordinator.importCcsChannels(ccsRefs)
    override fun deepTestRelayProfile(profile: RelayProfile, modelOverride: String?) =
        channelCoordinator.deepTestRelayProfile(profile, modelOverride)
    override fun refreshUsageLedger() = channelCoordinator.refreshUsageLedger()

    override fun refreshTheater(silent: Boolean) = host.refreshVisibleTheater(silent)
    override suspend fun loadTheaterInternal(
        projectId: String,
        sessionId: String?,
        source: String?,
        silent: Boolean,
        overrideLimit: Int?,
    ): Boolean {
        val loaded = graph.theaterLoadCoordinator.load(projectId, sessionId, source, silent, overrideLimit)
        if (loaded) interruptedDraft.refresh(projectId, state.value.session.theater?.activeSessionId.orEmpty())
        return loaded
    }

    override fun goBackToBookshelf() = graph.books.goBackToBookshelf()
    override fun openPairingScreen() {
        persistVisibleProject()
        host.navigationId++
        loadSeq.incrementAndGet()
        _state.update(PairingScreenLogic::open)
        probeUsbQuick()
    }
    override fun closePairingScreen() {
        val cur = _state.value
        if (cur.route != AppRoute.PAIRING) return
        val target = cur.pairingReturnRoute ?: return
        host.navigationId++
        loadSeq.incrementAndGet()
        if (target == AppRoute.THEATER && cur.session.theater != null) {
            val th = cur.session.theater
            host.activeProjectId = th.project.id
            host.desiredSessionId = th.activeSessionId.ifBlank { host.desiredSessionId }
            host.desiredSource = th.activeSource.ifBlank { host.desiredSource }
            _state.update { PairingScreenLogic.close(it, AppRoute.THEATER) }
        } else {
            host.clearNavigationPointers()
            _state.update { PairingScreenLogic.close(it, AppRoute.BOOKSHELF) }
            if (cur.connection.novels.isEmpty()) { loadBookshelf(refreshModels = false) }
        }
    }
    override fun resolveImageUrl(pathOrUrl: String): String =
        if (_state.value.connection.isLocalWorkspace) pathOrUrl else gateway.resolveImageUrl(pathOrUrl)

    override fun onUserTypingComposer(text: String) = host.updateDraft(repo::saveDraft, draftJobs, text)
    override fun updateComposerText(text: String) {
        onUserTypingComposer(text)
        host.syncComposerText(text)
    }
    override fun appendQuoteToComposer(snippet: String) {
        val current = composerTextFlow.value
        updateComposerText(if (current.isBlank()) "「$snippet」\n" else "$current\n「$snippet」")
    }

    private suspend fun ensureLocalForVault() {
        if (!state.value.connection.isLocalWorkspace) {
            check(!state.value.session.busyForModeSwitch(graph.streamSlotBusy())) { "请等待当前回合结束" }
            enterLocalWorkspace()
            localWorkspaceCoordinator.initializationJob?.join()
        }
    }

    override fun openTreasurySheet(initialTab: TreasuryTab) = openSheet(SheetState.Treasury(initialTab))
    override fun openSheet(sheet: SheetState) {
        if (sheet is SheetState.Models) return openModelsSheet(sheet.initialTab == ModelsTab.RELAY)
        if (_state.value.reader.sheet is SheetState.BookDossier) closeLoreEntryDetail()
        _state.update { it.copy(reader = SheetStackLogic.open(it.reader, sheet)) }
        if (sheet == SheetState.StudySettings) {
            vaultCoordinator.refreshSummary()
            refreshRelays()
            refreshUsageLedger()
            refreshQuota(false)
        }
    }
    override fun openModelsSheet(relayTab: Boolean) = channelCoordinator.openModelsSheet(relayTab, ::closeLoreEntryDetail)
    override fun closeSheet() {
        if (_state.value.reader.sheet == SheetState.ByokWizard) localWorkspaceCoordinator.closeByokWizard()
        if (_state.value.reader.sheet is SheetState.BookDossier) closeLoreEntryDetail()
        _state.update { it.copy(reader = it.reader.let(SheetStackLogic::dismiss)) }
    }

    override fun insertDirectorNote() {
        val curText = composerTextFlow.value
        updateComposerText(if (curText.trim().startsWith("((")) curText else "(($curText))")
        _state.update { it.copy(reader = it.reader.copy(showActionDock = false)) }
        persistVisibleProject()
    }
    override fun effectiveModel(): String {
        val st = _state.value
        if (st.connection.standaloneMode) return standaloneModel(st.connection.config.selectedModel, st.relay.relays).orEmpty()
        return NovelModelResolver.resolve("", st.connection.config.selectedModel, st.session.theater?.activeModel.orEmpty(),
            st.connection.models, st.relay.relays)
    }

    override fun switchSession(session: UnifiedSession) = graph.books.switchSession(session)
    override fun openNewSessionDialog() {
        _state.update {
            it.copy(
                session = it.session.copy(showNewSessionDialog = true),
                reader = it.reader.copy(showActionDock = false, sheetBackStack = emptyList(), sheet = SheetState.None),
            )
        }
    }
    override fun dismissNewSessionDialog() { _state.update { it.copy(session = it.session.copy(showNewSessionDialog = false)) } }
    override fun createNewBlankSession(title: String?, archiveOld: Boolean, recapOverride: String?) =
        vaultCoordinator.withWritableTheater { graph.sessionActions.create(title, archiveOld, recapOverride) }

    override fun renameSession(session: UnifiedSession, newTitle: String) =
        vaultCoordinator.withWritableTheater { graph.sessionActions.rename(session, newTitle) }

    override fun toggleArchiveSession(session: UnifiedSession) =
        vaultCoordinator.withWritableTheater { graph.sessionActions.toggleArchive(session) }

    override suspend fun bindModel(projectId: String, sessionId: String,
        modelId: String) = channelCoordinator.bindModel(host, prefs, projectId, sessionId, modelId)
    private fun applyModelInternal(model: ModelOption) = channelCoordinator.applyModelInternal(host, prefs, model)
    override fun selectModel(model: ModelOption) = channelCoordinator.selectModelForRetry(model, ::retryPendingSendWithModel)
    override fun showToast(msg: String) { toastJob = host.showTimedToast(msg, toastJob) }
    override fun triggerLightHaptic() = graph.mediaCoordinator.triggerLightHaptic()
    override fun persistVisibleProject() {
        val pid = host.activeProjectId.takeIf { it.isNotBlank() && it == host.loadedLocalProject } ?: return
        val snapshot = _state.value
        val draftSnapshot = host.dirtyDraftSnapshot()
        val noteVersion = graph.directorCoordinator.noteVersionFor(pid)
        draftJobs.remove(pid)?.cancel()
        graph.directorCoordinator.cancelNoteJob(pid)
        graph.directorCoordinator.persistVisibleSnapshot(pid, snapshot, draftSnapshot, noteVersion)
    }
    override fun loadOlderMessages() = graph.books.loadOlderMessages()

    override fun verifyPendingSend(requestId: String) = graph.receiptCoordinator.verifyPendingSend(requestId)
    override fun dismissPendingSend(requestId: String) = graph.receiptCoordinator.dismissPendingSend(requestId)
    override fun sendMessage(overrideText: String?) =
        vaultCoordinator.withWritableTheater(freeText = (overrideText ?: composerTextFlow.value).isNotBlank()) {
            sendOrchestrator.sendMessage(overrideText)
        }
    override fun retryPendingSend(requestId: String) =
        vaultCoordinator.withWritableTheater { sendOrchestrator.retryPendingSend(requestId) }
    override fun cancelStreaming() = sendOrchestrator.cancelStreaming()
    override fun sendQuickSave() = vaultCoordinator.withWritableTheater { sendOrchestrator.sendQuickSave() }
    override fun rewriteLastTurn() = runSwipeRewrite(null)
    override fun swipeRegenerateLastTurn(modelOverride: String?) = runSwipeRewrite(modelOverride)
    private fun runSwipeRewrite(modelOverride: String?) = vaultCoordinator.withWritableTheater {
        val beforeReq = sendOrchestrator.currentStreamRequestId
        val theater = _state.value.session.theater
        val target = theater?.let(TurnEditEligibility::lastAssistant)
        sendOrchestrator.swipeRegenerateLastTurn(modelOverride)
        val acceptedReq = sendOrchestrator.currentStreamRequestId
        if (theater != null && target != null && acceptedReq != null && acceptedReq != beforeReq) {
            val expires = SystemClock.uptimeMillis() + ReaderBottomModeLogic.REWRITE_UNDO_DURATION_MS
            _rewriteUndo.value = RewriteUndoSnapshot(target.id, target.activeVariantId, target.text, expires,
                acceptedReq, theater.project.id, theater.activeSessionId)
        }
    }
    override fun selectMessageVariant(msg: TheaterMessage, variantId: String) =
        vaultCoordinator.withWritableTheater { sendOrchestrator.selectMessageVariant(msg, variantId) }
    override fun startEditLastUserMessage(msg: TheaterMessage) =
        vaultCoordinator.withWritableTheater { sendOrchestrator.startEditLastUserMessage(msg) }
    override fun cancelEditLastUserMessage() = sendOrchestrator.cancelEditLastUserMessage()
    override fun openRetryWithChannel(requestId: String) = sendOrchestrator.openRetryWithChannel(requestId)
    override fun cancelRetryWithChannel() = sendOrchestrator.cancelRetryWithChannel()
    override fun retryPendingSendWithModel(requestId: String, modelId: String) =
        vaultCoordinator.withWritableTheater { sendOrchestrator.retryPendingSendWithModel(requestId, modelId) }
    override fun saveArchiveAndStartNewSession(archiveOld: Boolean) =
        vaultCoordinator.withWritableTheater { sendOrchestrator.saveArchiveAndStartNewSession(archiveOld) }

    override fun refreshQuota(force: Boolean) = channelCoordinator.refreshQuota(force)
    override fun isAppForeground() = ZhijianApp.isAppForeground.get()
    override fun startMonitor(heroineName: String, sessionId: String) = GenerationMonitorService.start(app, heroineName, sessionId)
    override fun stopMonitor(sessionId: String) = GenerationMonitorService.stop(app, sessionId)
    override fun recomputeSearch(latest: Boolean) = graph.mediaCoordinator.recomputeSearch(latest)
    override suspend fun consumeOneShot(receipt: SendReceipt) = graph.directorCoordinator.consumeOneShot(receipt)
    override fun noteVersionFor(projectId: String) = graph.directorCoordinator.noteVersionFor(projectId)
    override fun removeLightboxItems(cur: TheaterUiState, predicate: (LightboxItem) -> Boolean) =
        graph.mediaCoordinator.removeLightboxItems(cur, predicate)
    override fun showLightbox(imageUrl: String, title: String, sceneId: String?, galleryFile: String?) =
        openLightbox(imageUrl, title, sceneId, galleryFile)
}
