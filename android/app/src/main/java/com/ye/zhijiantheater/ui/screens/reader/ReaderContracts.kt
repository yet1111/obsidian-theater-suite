package com.ye.zhijiantheater.ui.screens.reader

import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.ui.components.ProseCastMember
import com.ye.zhijiantheater.ui.components.ProseCastRoster
import com.ye.zhijiantheater.ui.components.resolveMemberPortraitPath
import com.ye.zhijiantheater.ui.components.ProseSpeakerSnapshot
import com.ye.zhijiantheater.ui.components.ProseStyle
import com.ye.zhijiantheater.ui.components.composer.ComposerAction
import com.ye.zhijiantheater.ui.components.topbar.TopBarAction
import com.ye.zhijiantheater.data.model.SceneItem
import com.ye.zhijiantheater.data.model.SendReceipt
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse

data class ReaderStyle(val prose: ProseStyle, val highlightQuery: String)

data class ReaderMessageState(
    val msg: TheaterMessage,
    val name: String,
    val avatarUrl: String = "",
    val style: ReaderStyle,
    val isHighlighted: Boolean,
    val isSearchTarget: Boolean,
    val linkedScenes: List<SceneItem> = emptyList(),
    val receipt: SendReceipt? = null,
    val castRoster: ProseCastRoster = ProseCastRoster.Empty,
    val speakerSeed: ProseSpeakerSnapshot? = null,
    val portraitAction: TheaterAction? = null,
)

internal fun speakerPortraitAction(
    member: ProseCastMember,
    roster: ProseCastRoster,
    theater: TheaterResponse,
): TheaterAction? {
    if (member.avatarUrl.isBlank()) return null
    if (member == roster.heroine) {
        val file = theater.heroineAvatarFile
        if (AppEdition.allowMacGateway && file.startsWith("scene:")) {
            return theater.scenes.firstOrNull { it.id == file.removePrefix("scene:") }?.let(TheaterAction::OpenScene)
        }
        return TheaterAction.OpenHeroinePortrait.takeIf { !AppEdition.allowMacGateway || file.isNotBlank() }
    }
    val image = resolveMemberPortraitPath(member, theater.gallery)
    if (image != null) return TheaterAction.OpenPortrait(image.fullUrl, member.name, image.filename)
    return TheaterAction.OpenHeroinePortrait.takeUnless { AppEdition.allowMacGateway }
}

data class ReaderTimelineState(
    val theater: TheaterResponse,
    val style: ReaderStyle,
    val heroineAvatarUrl: String,
    val playerAvatarUrl: String,
    val items: List<TimelineItem>,
    val highlightedIds: Set<String>,
    val receiptsByMsgId: Map<String, SendReceipt>,
    val pendingReceipts: Map<String, SendReceipt>,
    val isSearchActive: Boolean,
    val searchMatchId: String?,
    val isFocusMode: Boolean,
    val isLoadingOlder: Boolean,
    val isStreamingVisibleHere: Boolean,
    val swipeBusyMsgId: String?,
    val lastStoryAsstMsgId: String?,
    val isOfflineCache: Boolean = false,
    val standaloneMode: Boolean = false,
    val canEnterStandalone: Boolean = false,
)

data class ReaderStreamState(
    val projectId: String,
    val sessionId: String,
    val heroineName: String,
    val avatarUrl: String,
    val style: ReaderStyle,
    val castRoster: ProseCastRoster = ProseCastRoster.Empty,
    val speakerSeed: ProseSpeakerSnapshot? = null,
)

sealed interface TheaterAction {
    data object DismissInputs : TheaterAction
    data object OpenHeroinePortrait : TheaterAction
    data object OpenPlayerPortrait : TheaterAction
    data class OpenPortrait(val path: String, val title: String, val galleryFile: String = "") : TheaterAction
    data object LoadOlder : TheaterAction
    data class SetStandaloneMode(val enabled: Boolean) : TheaterAction
    data object OpenNewSession : TheaterAction
    data object CancelEdit : TheaterAction
    data object ShowTopBar : TheaterAction
    data class RecoverDraft(val action: com.ye.zhijiantheater.ui.DraftAction,
        val draft: com.ye.zhijiantheater.data.local.VaultTurnDraftEntity) : TheaterAction
    data class Regenerate(val message: TheaterMessage) : TheaterAction
    data object ConsumeJump : TheaterAction
    data class LongPress(val msg: TheaterMessage) : TheaterAction
    data class OpenScene(val scene: SceneItem) : TheaterAction
    data class RetryReceipt(val requestId: String) : TheaterAction
    data class VerifyReceipt(val requestId: String) : TheaterAction
    data class RetryWithChannel(val requestId: String) : TheaterAction
    data class DismissReceipt(val requestId: String) : TheaterAction
    data class SelectVariant(val msg: TheaterMessage, val variantId: String) : TheaterAction
    data class SaveAnchor(val index: Int, val offset: Int, val messageId: String) : TheaterAction
    data class TopBar(val action: TopBarAction) : TheaterAction
    data class Composer(val action: ComposerAction) : TheaterAction
}
