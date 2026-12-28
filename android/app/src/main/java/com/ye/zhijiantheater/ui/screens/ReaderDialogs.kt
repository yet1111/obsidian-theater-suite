package com.ye.zhijiantheater.ui.screens

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AddCircleOutline
import androidx.compose.material.icons.rounded.Save
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.ye.zhijiantheater.data.model.HighlightItem
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.LAYERED_ARCHIVE_READ_ONLY
import com.ye.zhijiantheater.data.vault.LocalStoryBranchLogic
import com.ye.zhijiantheater.data.vault.OpeningGreetingChoices
import com.ye.zhijiantheater.data.vault.VaultImageTarget
import com.ye.zhijiantheater.ui.BookInteractionLogic
import com.ye.zhijiantheater.ui.TurnEditEligibility
import com.ye.zhijiantheater.ui.GalleryManageController
import com.ye.zhijiantheater.ui.LocalStoryBranchController
import com.ye.zhijiantheater.ui.ReaderState
import com.ye.zhijiantheater.ui.SessionState
import com.ye.zhijiantheater.ui.TheaterController
import com.ye.zhijiantheater.ui.designsystem.glass.GlassToggleRow
import com.ye.zhijiantheater.ui.designsystem.glass.SheetActionTone
import com.ye.zhijiantheater.ui.designsystem.glass.TheaterActionSheet
import com.ye.zhijiantheater.ui.designsystem.glass.TheaterSheetAction
import com.ye.zhijiantheater.ui.designsystem.glass.TheaterSheetActionGroup
import com.ye.zhijiantheater.ui.designsystem.glass.glassCardSurface
import com.ye.zhijiantheater.ui.screens.sheets.HdLightboxOverlay
import com.ye.zhijiantheater.ui.screens.sheets.LightboxAction
import com.ye.zhijiantheater.ui.screens.sheets.LightboxOverlayState
import com.ye.zhijiantheater.ui.screens.treasury.QuotePostcardDialog

@Composable
private fun StandaloneSessionDialog(
    theater: TheaterResponse,
    onDismiss: () -> Unit,
    onSeal: (Boolean) -> Unit,
    onCreate: (Boolean) -> Unit,
) {
    val local = theater.activeSource == "local"
    val hasStory = local && theater.messages.any(TurnMessageKindLogic::isStory)
    val canSeal = hasStory && theater.offlineArchiveLayout == ArchiveLayout.LEGACY
    var archiveOld by rememberSaveable(theater.activeSessionId, canSeal) { mutableStateOf(canSeal) }

    TheaterActionSheet(
        visible = true,
        title = if (canSeal) "存完档再开本机新局" else "开本机新局",
        subtitle = "新卷将承接本机存档与上回末段",
        onDismiss = onDismiss,
    ) {
        NewSessionDescriptionCard(
            if (theater.offlineArchiveLayout == ArchiveLayout.LAYERED) LAYERED_ARCHIVE_READ_ONLY
            else if (hasStory) "先保存本卷的最新剧情再开局。已经存过档时，可以直接开空白新局。"
            else "新局从空白章节开始，等你先开口续写。",
        )
        if (hasStory) {
            GlassToggleRow(
                title = "归档当前旧卷",
                subtitle = "归档后仍可在章节列表查看",
                checked = archiveOld,
                onCheckedChange = { archiveOld = it },
                modifier = Modifier.fillMaxWidth().glassCardSurface().padding(horizontal = 14.dp, vertical = 4.dp),
            )
        }
        TheaterSheetActionGroup(
            actions = buildList {
                if (canSeal) {
                    add(
                        TheaterSheetAction(
                            icon = Icons.Rounded.Save,
                            label = "存完档再开新局",
                            tone = SheetActionTone.Accent,
                            onClick = { onSeal(archiveOld) },
                        ),
                    )
                }
                add(
                    TheaterSheetAction(
                        icon = Icons.Rounded.AddCircleOutline,
                        label = if (hasStory) "直接开空白新局" else "立即开空白新局",
                        tone = if (canSeal) SheetActionTone.Default else SheetActionTone.Accent,
                        onClick = { onCreate(local && archiveOld) },
                    ),
                )
            },
        )
    }
}

@Composable
internal fun ReaderDialogs(
    reader: ReaderState,
    session: SessionState,
    standaloneMode: Boolean,
    local: Boolean,
    vm: TheaterController,
    gallery: GalleryManageController,
    storyBranch: LocalStoryBranchController,
    readOnly: Boolean = false,
) {
    val theater = session.theater
    val branchBusy by storyBranch.busy.collectAsStateWithLifecycle()
    var editingHistoryMsg by remember(theater?.project?.id, theater?.activeSessionId) { mutableStateOf<TheaterMessage?>(null) }
    var deletingFromMsg by remember(theater?.project?.id, theater?.activeSessionId) { mutableStateOf<TheaterMessage?>(null) }
    var forkingMsg by remember(theater?.project?.id, theater?.activeSessionId) { mutableStateOf<TheaterMessage?>(null) }
    var openingChoices by remember(theater?.project?.id, theater?.activeSessionId) { mutableStateOf<OpeningGreetingChoices?>(null) }
    var showOpeningPicker by remember(theater?.project?.id, theater?.activeSessionId) { mutableStateOf(false) }
    val hasNoUserStory = theater != null && theater.activeSource == "local" && theater.messages.none {
        it.role == "user" && TurnMessageKindLogic.isStory(it)
    }
    LaunchedEffect(theater?.project?.id, theater?.activeSessionId, theater?.messages?.size, hasNoUserStory) {
        openingChoices = if (hasNoUserStory) {
            theater?.let { storyBranch.loadOpeningGreetings(it.project.id, it.activeSessionId) }
        } else null
    }
    LaunchedEffect(reader.isDisguised) {
        if (reader.isDisguised) {
            editingHistoryMsg = null
            deletingFromMsg = null
            forkingMsg = null
            showOpeningPicker = false
        }
    }
    if (session.showNewSessionDialog && theater != null) {
        if (standaloneMode) StandaloneSessionDialog(theater, vm::dismissNewSessionDialog, vm::saveArchiveAndStartNewSession,
            { vm.createNewBlankSession(archiveOld = it) })
        else NewSessionComboDialog(
            theater = theater,
            onDismiss = vm::dismissNewSessionDialog,
            onSaveArchiveAndNew = { archiveOld -> vm.saveArchiveAndStartNewSession(archiveOld) },
            onDirectBlankNew = { archiveOld -> vm.createNewBlankSession(archiveOld = archiveOld) },
        )
    }

    // 新局操作单会在伪装时回调关闭，其他阅读浮层在这里一并隐藏。
    if (reader.isDisguised) return

    ReaderLongPressMenu(
        reader, session, vm, readOnly, openingChoices,
        ReaderBranchActions(
            edit = { editingHistoryMsg = it },
            fork = { forkingMsg = it },
            delete = { deletingFromMsg = it },
            switchOpening = { showOpeningPicker = true },
        ),
    )
    val book = session.theater
    if (book != null) {
        if (showOpeningPicker) {
            openingChoices?.takeIf { it.canSwitch }?.let { choices ->
                SwitchOpeningGreetingSheet(
                    choices = choices,
                    busy = branchBusy,
                    onDismiss = { showOpeningPicker = false },
                    onSelect = { nextGreeting ->
                        storyBranch.switchOpeningGreeting(book.project.id, book.activeSessionId, nextGreeting) {
                            showOpeningPicker = false
                        }
                    },
                )
            }
        }
        editingHistoryMsg?.let { target ->
            EditHistoryMessageSheet(
                msg = target,
                busy = branchBusy,
                onDismiss = { editingHistoryMsg = null },
                onSave = { updated ->
                    storyBranch.editMessage(book.project.id, book.activeSessionId, target.id, updated) {
                        editingHistoryMsg = null
                    }
                },
            )
        }
        deletingFromMsg?.let { target ->
            val idx = book.messages.indexOfFirst { it.id == target.id }
            val affected = if (idx >= 0) book.messages.size - idx else 1
            DeleteFromMessageSheet(
                affectedCount = affected,
                busy = branchBusy,
                onDismiss = { deletingFromMsg = null },
                onConfirm = {
                    storyBranch.deleteFromMessage(book.project.id, book.activeSessionId, target.id) {
                        deletingFromMsg = null
                    }
                },
            )
        }
        forkingMsg?.let { target ->
            val idx = book.messages.indexOfFirst { it.id == target.id }
            val turnNum = if (idx >= 0) {
                book.messages.subList(0, idx + 1).count {
                    it.role == "user" && TurnMessageKindLogic.isStory(it)
                }
            } else 0
            val activeTitle = book.sessions.firstOrNull { it.id == book.activeSessionId }?.title.orEmpty()
            ForkFromMessageSheet(
                defaultTitle = LocalStoryBranchLogic.defaultForkTitle(activeTitle, turnNum),
                busy = branchBusy,
                onDismiss = { forkingMsg = null },
                onConfirm = { title ->
                    storyBranch.forkFromMessage(book.project.id, book.activeSessionId, target.id, title) {
                        forkingMsg = null
                    }
                },
            )
        }
    }

    // Free Text Selection Dialog (drag-select partial phrases cleanly)
    val selectorMsg = reader.textSelectorMessage
    if (selectorMsg != null) {
        FreeTextSelectionDialog(
            msg = selectorMsg,
            onDismiss = vm::closeTextSelector,
            onPinAsMemory = { snippet ->
                vm.pinTextAsMemory(snippet)
                vm.closeTextSelector()
            },
            onCopiedAll = { vm.showToast("已复制全文") },
        )
    }

    if (reader.lightboxItems.isNotEmpty()) {
        ReaderLightboxHost(reader, theater, local, readOnly, vm, gallery)
    }
}

private data class ReaderBranchActions(
    val edit: (TheaterMessage) -> Unit,
    val fork: (TheaterMessage) -> Unit,
    val delete: (TheaterMessage) -> Unit,
    val switchOpening: () -> Unit,
)

@Composable
private fun ReaderLongPressMenu(
    reader: ReaderState,
    session: SessionState,
    vm: TheaterController,
    readOnly: Boolean,
    openingChoices: OpeningGreetingChoices?,
    actions: ReaderBranchActions,
) {
    val book = session.theater
    var postcard by remember(book?.project?.id, book?.activeSessionId) { mutableStateOf<HighlightItem?>(null) }
    postcard?.let { excerpt ->
        if (book != null) QuotePostcardDialog(excerpt, book, reader.renderingKeepsake, vm::resolveImageUrl,
            { postcard = null }, { url -> vm.exportQuotePostcardToAlbum(excerpt, url) })
    }
    val longMsg = reader.longPressedMessage
    if (longMsg != null) {
        val isBookmarked = book?.let { BookInteractionLogic.savedExcerpt(it, longMsg) } != null
        // Swipe / edit-last targets: only the final story turn of a phone-writable session is eligible.
        val canSend = book?.canSend == true && session.prologueStatus?.handedOff != false && !session.isStreaming
        val canRegenerate = canSend && TurnEditEligibility.canRegenerate(book, longMsg)
        val canLocalBranch = TurnMessageKindLogic.isStory(longMsg) && BookInteractionLogic.canLocalBranch(
            canSend = canSend,
            activeSource = book?.activeSource.orEmpty(),
            message = longMsg,
        )
        MessageLongPressSheet(
            msg = longMsg,
            isBookmarked = isBookmarked,
            actions = MessageLongPressAction(
                onDismiss = { vm.setLongPressedMessage(null) },
                onFreeSelect = {
                    vm.setLongPressedMessage(null)
                    vm.openTextSelector(longMsg)
                },
                onToggleHighlight = {
                    vm.setLongPressedMessage(null)
                    vm.toggleHighlight(longMsg)
                },
                onPinMemory = {
                    vm.setLongPressedMessage(null)
                    vm.pinTextAsMemory(longMsg.text.trim().take(180))
                },
                onReuseUserMsg = {
                    vm.setLongPressedMessage(null)
                    vm.reuseMessageToComposer(longMsg)
                },
                onPostcard = {
                    vm.setLongPressedMessage(null)
                    if (book != null) postcard = BookInteractionLogic.postcard(longMsg, book)
                },
                onDrawScene = if (readOnly) null else ({
                    vm.setLongPressedMessage(null)
                    vm.openSceneStudio(BookInteractionLogic.sceneTargetMsgId(longMsg))
                }),
                onQuoteDraft = {
                    val snippet = longMsg.text.trim().take(120)
                    vm.appendQuoteToComposer(snippet)
                    vm.setLongPressedMessage(null)
                    vm.showToast("已引用到输入框")
                },
                onCopied = {
                    vm.setLongPressedMessage(null)
                    vm.showToast("已复制正文")
                },
                isLastStoryUserMsg = canSend && TurnEditEligibility.canEditLastUser(book, longMsg),
                isLastStoryAsstMsg = canRegenerate,
                onEditLastUserMsg = {
                    vm.setLongPressedMessage(null)
                    book?.messages?.firstOrNull { it.id == longMsg.id }?.let(vm::startEditLastUserMessage)
                },
                onSwipeRegenerate = {
                    vm.setLongPressedMessage(null)
                    if (canRegenerate) vm.swipeRegenerateLastTurn()
                },
                onEditHistoryMsg = if (canLocalBranch) ({
                    vm.setLongPressedMessage(null)
                    actions.edit(longMsg)
                }) else null,
                onForkFromMsg = if (canLocalBranch) ({
                    vm.setLongPressedMessage(null)
                    actions.fork(longMsg)
                }) else null,
                onDeleteFromMsg = if (canLocalBranch) ({
                    vm.setLongPressedMessage(null)
                    actions.delete(longMsg)
                }) else null,
                onSwitchOpening = if (canLocalBranch && longMsg.role == "assistant" && openingChoices?.canSwitch == true) ({
                    vm.setLongPressedMessage(null)
                    actions.switchOpening()
                }) else null,
            ),
        )
    }
}

@Composable
private fun ReaderLightboxHost(
    reader: ReaderState,
    theater: TheaterResponse?,
    local: Boolean,
    readOnly: Boolean,
    vm: TheaterController,
    gallery: GalleryManageController,
) {
    val pid = theater?.project?.id.orEmpty()
    HdLightboxOverlay(
        state = LightboxOverlayState(
            items = reader.lightboxItems,
            index = reader.lightboxIndex,
            savingImage = reader.savingImage,
            activeBgFile = if (theater?.bgEnabled == true) theater.bgImageFile else "",
            heroineAvatarFile = theater?.heroineAvatarFile.orEmpty(),
            playerAvatarFile = theater?.playerAvatarFile.orEmpty(),
            canMutate = !readOnly && pid.isNotBlank(),
            canRegenerate = !readOnly && pid.isNotBlank(),
        ),
        actions = LightboxAction(
            onPageChanged = vm::onLightboxPageChanged,
            onClose = vm::closeLightbox,
            onSaveAlbum = { vm.saveLightboxToAlbum(it) },
            onSetAsBackdrop = { item ->
                if (pid.isNotBlank()) gallery.setBackdrop(pid, item.galleryFile, item.sceneId)
            },
            onSetAsHeroineAvatar = { item ->
                if (pid.isNotBlank()) gallery.setRoleAvatar(pid, item.galleryFile, item.sceneId, true)
            },
            onSetAsPlayerAvatar = { item ->
                if (pid.isNotBlank()) gallery.setRoleAvatar(pid, item.galleryFile, item.sceneId, false)
            },
            onRename = { item, label ->
                if (pid.isNotBlank()) gallery.renameImage(pid, item.galleryFile, item.sceneId, label)
            },
            onRegenerateScene = { item ->
                item.sceneId?.takeIf { it.isNotBlank() }?.let {
                    vm.closeLightbox()
                    vm.generateScene(it)
                }
            },
            onDelete = { item ->
                if (pid.isNotBlank()) {
                    gallery.deleteImages(
                        pid,
                        listOf(VaultImageTarget(item.galleryFile.orEmpty(), item.sceneId.orEmpty())),
                    )
                }
            },
        ),
    )
}
