package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.model.HighlightItem
import com.ye.zhijiantheater.data.model.LightboxItem
import com.ye.zhijiantheater.data.model.LocalTypographyStyle
import com.ye.zhijiantheater.data.model.LoreCardItem
import com.ye.zhijiantheater.data.model.ModelOption
import com.ye.zhijiantheater.data.model.RelayProfile
import com.ye.zhijiantheater.data.model.SendReceipt
import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterPrefChange
import com.ye.zhijiantheater.data.model.UnifiedSession
import com.ye.zhijiantheater.data.model.VolumeColophonCard
import com.ye.zhijiantheater.ui.components.TypographyStylePreset
import com.ye.zhijiantheater.ui.theme.TheaterAtmosphere
import kotlinx.coroutines.flow.StateFlow

interface SessionNavigationController {
    val effects: kotlinx.coroutines.flow.SharedFlow<TheaterEffect>
    val highlightedMsgIdsFlow: StateFlow<Set<String>>

    fun onAppResumed()
    fun onAppBackgrounded()
    fun openByokWizard()
    fun enterLocalWorkspace()
    fun selectPrologueChoice(choiceId: String)
    fun resetPrologueBook()
    fun testByokConnection(protocol: String, baseUrl: String, apiKey: String)
    fun clearByokTestState()
    fun saveByokProvider(name: String, protocol: String, baseUrl: String, apiKey: String, defaultModel: String,
        models: List<String>, reasoningEffort: String, temperature: Double?, maxTokens: Int?, onSaved: () -> Unit = {})
    fun initialize(pendingProjectId: String? = null, pendingSessionId: String? = null)
    fun probeUsbQuick()
    fun handlePairDeepLink(url: String?, key: String?)
    fun pairAndConnect(url: String, accessKey: String, keyFromSavedConfig: Boolean = false)
    fun loadBookshelf(
        refreshModels: Boolean = false,
        autoOpenProjectId: String? = null,
        autoOpenSessionId: String? = null,
    )
    fun openNovel(projectId: String, sessionId: String? = null, source: String? = null)
    fun continueLastReading()
    fun refreshTheater(silent: Boolean = false)
    fun loadOlderMessages()
    fun goBackToBookshelf()
    fun openPairingScreen()
    fun closePairingScreen()
    fun resolveImageUrl(pathOrUrl: String): String

    fun switchSession(session: UnifiedSession)
    fun openNewSessionDialog()
    fun dismissNewSessionDialog()
    fun saveArchiveAndStartNewSession(archiveOld: Boolean = true)
    fun createNewBlankSession(
        title: String? = null,
        archiveOld: Boolean = false,
        recapOverride: String? = null,
    )
    fun renameSession(session: UnifiedSession, newTitle: String)
    fun toggleArchiveSession(session: UnifiedSession)

    fun openSheet(sheet: SheetState)
    fun openTreasurySheet(initialTab: TreasuryTab = TreasuryTab.HIGHLIGHTS)
    fun closeSheet()
    fun showToast(msg: String)
}

interface ComposerDraftController {
    val composerTextFlow: StateFlow<String>
    val composerSyncFlow: StateFlow<ComposerSyncSignal>
    fun onUserTypingComposer(text: String)
    fun appendQuoteToComposer(snippet: String)
    fun updateComposerText(text: String)
    fun insertDirectorNote()
}

interface TurnSendController {
    val visibleSessionReceiptsFlow: StateFlow<List<SendReceipt>>
    /** Only the active streaming bubble collects this high-frequency flow. */
    val streamingLiveState: StateFlow<StreamingLiveState>

    fun sendMessage(overrideText: String? = null)
    fun retryPendingSend(requestId: String)
    fun verifyPendingSend(requestId: String)
    fun dismissPendingSend(requestId: String)
    fun cancelStreaming()
    fun sendQuickSave()
    fun rewriteLastTurn()
    fun swipeRegenerateLastTurn(modelOverride: String? = null)
    fun selectMessageVariant(msg: TheaterMessage, variantId: String)
    fun startEditLastUserMessage(msg: TheaterMessage)
    fun cancelEditLastUserMessage()
    fun openRetryWithChannel(requestId: String)
    fun cancelRetryWithChannel()
    fun retryPendingSendWithModel(requestId: String, modelId: String)
}

interface ReaderMediaController {
    fun saveReadingAnchor(firstVisibleIndex: Int, firstVisibleOffset: Int, anchorMsgId: String = "")
    fun toggleActionDock()
    fun closeActionDock()
    fun dismissWaterlineHint()
    fun dismissReturnRecap()
    fun addCustomActionPhrase(phrase: String)
    fun removeCustomActionPhrase(phrase: String)
    fun toggleFocusMode(enable: Boolean? = null)
    fun togglePeekMode(enable: Boolean? = null)
    fun toggleDisguise(enable: Boolean? = null)

    fun openSearch()
    fun closeSearch()
    fun updateSearchQuery(query: String)
    fun nextSearchMatch()
    fun prevSearchMatch()
    fun jumpToMessage(msgId: String)
    fun consumeJumpTarget()

    fun setLongPressedMessage(msg: TheaterMessage?)
    fun openTextSelector(msg: TheaterMessage)
    fun closeTextSelector()
    fun toggleHighlight(msg: TheaterMessage)
    fun removeHighlight(highlightId: String)
    fun reuseMessageToComposer(msg: TheaterMessage)
    fun deleteVolumeColophon(colophonId: String)
    fun exportQuotePostcardToAlbum(highlight: HighlightItem, sceneImageUrl: String? = null)
    fun exportColophonToAlbum(colophon: VolumeColophonCard)
    fun exportCurrentSessionManuscript(format: String = "md", shareAfter: Boolean = false)

    fun applyTheaterPref(change: TheaterPrefChange)
    fun updateLocalTypography(lineHeightMultiplier: Float? = null, paragraphSpacingDp: Float? = null)
    fun updateLocalTypographyStyle(transform: (LocalTypographyStyle) -> LocalTypographyStyle)
    fun applyTypographyPreset(preset: TypographyStylePreset)
    fun resetLocalTypography()
    fun cycleEyecare()
    fun toggleWakeLock()
    fun toggleVibrateDone()
    fun setAtmosphere(atmosphere: TheaterAtmosphere)
    fun toggleStoryTimeTint(enabled: Boolean)
    fun toggleTypingToolbar(enabled: Boolean)
    fun toggleActionMotion(enabled: Boolean)

    fun setBackdropImage(filename: String)
    fun setRoleAvatar(filename: String, isHeroine: Boolean)
    fun openLightbox(imageUrl: String, title: String, sceneId: String? = null, galleryFile: String? = null)
    fun openLightboxList(items: List<LightboxItem>, initialIndex: Int)
    fun onLightboxPageChanged(index: Int)
    fun closeLightbox()
    fun saveLightboxToAlbum(targetItem: LightboxItem? = null)
    fun fillFromMacClipboard()
    fun toggleMacCaffeinate()
}

interface DirectorLoreController {
    fun updateOneShotDirectorNote(text: String)
    fun addMemoryPin(text: String)
    fun toggleMemoryPin(pinId: String)
    fun deleteMemoryPin(pinId: String)
    fun clearAllDirectorNotes()
    fun pinTextAsMemory(text: String)

    fun openLorebook()
    fun updateLoreSearchQuery(query: String)
    fun setLoreFilter(filter: String)
    fun openLoreEntryDetail(card: LoreCardItem)
    fun closeLoreEntryDetail()
    fun togglePinNativeLoreForNextTurn(card: LoreCardItem)
    fun addLocalLoreEntry(title: String, keywordsRaw: String, content: String, alwaysActive: Boolean)
    fun updateLocalLoreEntry(id: String, title: String, keywordsRaw: String, content: String, alwaysActive: Boolean)
    fun toggleLocalLoreEntry(id: String)
    fun deleteLocalLoreEntry(id: String)

    fun triggerAiDirectContinue()
    fun openSuggestSheet(refresh: Boolean = false)
    fun openRehearseSheet()
    fun runRehearse(draft: String)
    fun openSceneStudio(targetMsgId: String = "")
    fun updateSceneCustomNote(note: String)
    fun generateScene(regenerateOfSceneId: String = "", shot: SceneShot? = null)
    fun saveImageRelay(baseUrl: String, apiKey: String, model: String, onSaved: () -> Unit = {})
    fun deleteScene(sceneId: String)
    fun deleteGalleryFile(filename: String)
}

interface RelayChannelController {
    fun refreshQuota(force: Boolean = false)
    fun refreshRelays()
    fun saveRelayProfile(
        id: String?,
        name: String,
        protocol: String,
        baseUrl: String,
        apiKey: String?,
        defaultModel: String,
        models: List<String>,
        reasoningEffort: String,
        temperature: Double?,
        maxTokens: Int?,
        enabled: Boolean,
        systemPromptMode: String = "system",
        onSaved: () -> Unit = {},
    )
    fun updateRelayEffort(profile: RelayProfile, effort: String)
    fun updateRelayProtocol(profile: RelayProfile, protocol: String)
    fun deleteRelayProfile(id: String)
    fun testRelayProfile(id: String?, protocol: String, baseUrl: String, apiKey: String?)
    fun clearRelayTestState()
    fun selectRelayModel(profile: RelayProfile, upstreamModelId: String)
    fun refreshCcsChannels()
    fun importCcsChannels(ccsRefs: List<String>)
    fun deepTestRelayProfile(profile: RelayProfile, modelOverride: String? = null)
    fun refreshUsageLedger()
    fun selectModel(model: ModelOption)
    fun openModelsSheet(relayTab: Boolean = false)
}

interface VaultSyncController {
    fun setStandaloneMode(enabled: Boolean)
    fun exportDivergedArchive(bookId: String)
    fun adoptMacArchiveHead(bookId: String)
    fun syncLocalVault()
    fun exportRelayKeysToVault()
}

/** Compatibility surface for hosts that still span multiple domains. */
interface TheaterController :
    SessionNavigationController,
    ComposerDraftController,
    TurnSendController,
    ReaderMediaController,
    DirectorLoreController,
    RelayChannelController,
    VaultSyncController
