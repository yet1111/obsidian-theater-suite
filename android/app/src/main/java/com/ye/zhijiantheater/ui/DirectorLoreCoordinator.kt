package com.ye.zhijiantheater.ui
import com.ye.zhijiantheater.data.*
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.*
import com.ye.zhijiantheater.util.TheaterLog
import kotlinx.coroutines.*
import java.io.IOException
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

internal class DirectorLoreCoordinator(
    private val host: TheaterCoordinatorHost,
    private val repo: TheaterRepository,
    private val receipts: ReceiptSyncCoordinator,
    private val verifyMessageContext: (TheaterResponse) -> Boolean,
) : DirectorLoreController {
    private val directorWriter = host.directorWriter
    private val state = directorWriter.state
    private val loreDetailSeq = AtomicLong(0)
    private var loreDetailProjectId = ""
    private val noteJobs = mutableMapOf<String, Job>()
    private val noteVersions = mutableMapOf<String, Long>()
    private val noteValues = mutableMapOf<String, String>()
    override fun triggerAiDirectContinue() {
        if (!state.value.connection.capabilities.supportsDirectorAssist) return host.showToast("此功能需要连接桌面剧场")
        val th = state.value.session.theater ?: return
        val targetProjectId = th.project.id
        val targetSessionId = th.activeSessionId
        val navAtStart = host.navigationId
        val draftVerAtStart = host.draftVersion
        val draftBefore = host.composerText.value
        host.scope.launch {
            directorWriter.openDirectorOverlay(closeActionDock = true) {
                it.copy(suggestState = it.suggestState.toLoading())
            }
            host.showToast("正在结合当下剧情生成直续草稿…")
            try {
                val activeModel = state.value.connection.config.selectedModel.ifBlank { th.activeModel }
                val res = repo.suggest(
                    projectId = targetProjectId,
                    sessionId = targetSessionId,
                    mode = "single",
                    format = th.prefs.suggestFormat,
                    modelTier = th.prefs.suggestModel,
                    draftHint = draftBefore.trim(),
                    model = activeModel,
                )
                val first = res.resolvedItems.firstOrNull()?.text.orEmpty()
                if (!res.ok || first.isBlank()) {
                    throw IllegalStateException(res.error ?: "未能生成直续草稿")
                }
                val cur = state.value
                val stillExactSame = navAtStart == host.navigationId &&
                    cur.session.theater?.project?.id == targetProjectId &&
                    cur.session.theater.activeSessionId == targetSessionId
                if (stillExactSame && host.draftVersion == draftVerAtStart && host.composerText.value == draftBefore) {
                    host.updateComposerText(first)
                    directorWriter.updateDirector { it.copy(suggestState = Async.Success(res.resolvedItems)) }
                    host.persistVisibleProject()
                    host.showToast("已填入输入框，可修改后发送")
                } else if (stillExactSame) {
                    directorWriter.updateDirector { it.copy(suggestState = Async.Success(res.resolvedItems)) }
                    host.showToast("检测到你已修改草稿，直续结果已放入灵感建议面板")
                } else {
                    directorWriter.updateDirector {
                        it.copy(suggestState = it.suggestState.dataOrNull?.let { items -> Async.Success(items) } ?: Async.Idle)
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                directorWriter.updateDirector { it.copy(suggestState = it.suggestState.toError(err.message ?: "直续生成失败")) }
                host.showToast(err.message ?: "直续生成失败")
            }
        }
    }
    override fun openSuggestSheet(refresh: Boolean) {
        if (!state.value.connection.capabilities.supportsDirectorAssist) return host.showToast("此功能需要连接桌面剧场")
        val th = state.value.session.theater ?: return
        val targetProjectId = th.project.id
        val avoid = if (refresh) state.value.director.suggestState.dataOrNull.orEmpty().map { it.text.take(80) } else emptyList()
        directorWriter.openDirectorOverlay(SheetState.Suggest, closeActionDock = true) {
            it.copy(suggestState = it.suggestState.toLoading())
        }
        host.scope.launch {
            try {
                val activeModel = state.value.connection.config.selectedModel.ifBlank { th.activeModel }
                val res = repo.suggest(
                    projectId = targetProjectId,
                    sessionId = th.activeSessionId,
                    mode = "options",
                    format = th.prefs.suggestFormat,
                    modelTier = th.prefs.suggestModel,
                    draftHint = host.composerText.value.trim(),
                    avoidTexts = avoid,
                    model = activeModel,
                )
                if (state.value.session.theater?.project?.id != targetProjectId) return@launch
                if (!res.ok || res.resolvedItems.isEmpty()) {
                    throw IllegalStateException(res.error ?: "未能生成建议选项")
                }
                directorWriter.updateDirector { it.copy(suggestState = Async.Success(res.resolvedItems)) }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                directorWriter.updateDirector { it.copy(suggestState = it.suggestState.toError(err.message ?: "生成建议失败")) }
            }
        }
    }
    override fun openRehearseSheet() {
        if (!state.value.connection.capabilities.supportsDirectorAssist) return host.showToast("此功能需要连接桌面剧场")
        val draft = host.composerText.value.trim()
        directorWriter.openDirectorOverlay(SheetState.Rehearse, closeActionDock = true) {
            it.copy(rehearseState = it.rehearseState.dataOrNull?.let { result -> Async.Success(result) } ?: Async.Idle)
        }
        if (draft.isNotBlank()) {
            runRehearse(draft)
        }
    }
    override fun runRehearse(draft: String) {
        if (!state.value.connection.capabilities.supportsDirectorAssist) return host.showToast("此功能需要连接桌面剧场")
        val th = state.value.session.theater ?: return
        val targetProjectId = th.project.id
        val clean = draft.trim()
        if (clean.isBlank()) {
            directorWriter.updateDirector { it.copy(rehearseState = it.rehearseState.toError("请先写一句你想试探的话或动作")) }
            return
        }
        directorWriter.updateDirector { it.copy(rehearseState = Async.Loading()) }
        host.scope.launch {
            try {
                val activeModel = state.value.connection.config.selectedModel.ifBlank { th.activeModel }
                val res = repo.rehearse(targetProjectId, th.activeSessionId, clean, th.prefs.suggestModel, model = activeModel)
                if (state.value.session.theater?.project?.id != targetProjectId) return@launch
                if (!res.ok) throw IllegalStateException(res.error ?: "演前试走失败")
                directorWriter.updateDirector { it.copy(rehearseState = Async.Success(res)) }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                directorWriter.updateDirector { it.copy(rehearseState = it.rehearseState.toError(err.message ?: "演前试走失败")) }
            }
        }
    }
    override fun openSceneStudio(targetMsgId: String) {
        if (state.value.isOfflineReadOnly) return host.showToast("离线只读模式暂不支持生成剧照")
        val sheet = SheetState.SceneStudio(targetMsgId)
        directorWriter.openDirectorOverlay(sheet, closeActionDock = true) {
            SceneProgressLogic.opened(it, state.value, host.navigationId, sheet).copy(
                imageRelayState = if (it.imageRelayState is Async.Error<*>) Async.Idle else it.imageRelayState,
            )
        }
    }
    override fun updateSceneCustomNote(note: String) {
        directorWriter.updateDirector { it.copy(sceneCustomNote = note) }
    }
    override fun generateScene(regenerateOfSceneId: String, shot: SceneShot?) {
        if (state.value.isOfflineReadOnly) return host.showToast("离线只读模式暂不支持生成剧照")
        val st = state.value
        val th = st.session.theater ?: return
        val origin = st.connection.workspace
        val targetProjectId = th.project.id
        val targetSessionId = th.activeSessionId
        val currentStudio = st.reader.sheet as? SheetState.SceneStudio
        val source = th.scenes.find { it.id == regenerateOfSceneId && regenerateOfSceneId.isNotEmpty() }
        val canCast = SceneStudioDraftHelper.enabled(th, st.connection.capabilities.isLocalWorkspace)
        if (regenerateOfSceneId.isNotBlank() && canCast) {
            if (source == null) return host.showToast("原剧照已不存在")
            if (shot == null) {
                val sheet = SheetState.SceneStudio(source.msgId, source.id)
                directorWriter.openDirectorOverlay(sheet, closeActionDock = true) {
                    SceneProgressLogic.opened(it, state.value, host.navigationId, sheet).copy(sceneCustomNote = "")
                }
                return
            }
        }
        val targetMsgId = currentStudio?.targetMsgId.orEmpty()
        val generation = SceneGeneration(origin, targetProjectId, targetSessionId, currentStudio, host.navigationId, th)
        directorWriter.updateDirector(generation::begin)
        if (state.value.director.sceneGeneration !== generation) return
        host.scope.launch(generation.feed) {
            try {
                val request = shot ?: SceneStudioDraftHelper.shot(th.prefs, st.director.sceneCustomNote)
                val res = repo.generateScene(
                    projectId = targetProjectId,
                    sessionId = if (canCast) source?.sessionId?.ifBlank { null } ?: targetSessionId else targetSessionId,
                    msgId = targetMsgId,
                    regenerateOfSceneId = regenerateOfSceneId,
                    shot = request,
                )
                if (!res.ok || res.scene == null) {
                    throw IllegalStateException(res.error ?: "剧照生成失败")
                }
                val newScene = res.scene
                val evictedSet = res.evictedSceneIds.toSet()
                var success = SceneSuccess.SILENT
                directorWriter.applySceneMutation { cur ->
                    success = generation.success(cur, host.navigationId)
                    if (cur.director.sceneGeneration !== generation) return@applySceneMutation null
                    val theater = cur.session.theater?.takeIf { cur.connection.workspace == origin && it.project.id == targetProjectId }
                    val studio = currentStudio?.takeIf { success == SceneSuccess.LIGHTBOX }
                    DirectorSceneMutation(
                        theater = theater?.copy(
                            scenes = listOf(newScene) + theater.scenes.filterNot { it.id == newScene.id || it.id in evictedSet },
                        ),
                        director = generation.finish(cur.director, Async.Success(Unit)).copy(
                            sceneCustomNote = if (studio != null) "" else cur.director.sceneCustomNote,
                        ),
                        removeFromLightbox = if (theater != null && evictedSet.isNotEmpty()) {
                            { item -> item.sceneId != null && item.sceneId in evictedSet }
                        } else null,
                        dismissIfMatching = studio,
                    )
                }
                when (success) {
                    SceneSuccess.LIGHTBOX -> {
                        host.openLightbox(newScene.fullUrl, newScene.caption.ifBlank { "剧照" }, sceneId = newScene.id)
                        host.showToast(newScene.warnings.firstOrNull() ?: "剧照已生成")
                    }
                    SceneSuccess.ALBUM -> host.showToast("剧照已生成，可在「珍藏 → 剧照」查看")
                    SceneSuccess.SILENT -> Unit
                }
            } catch (ce: CancellationException) {
                directorWriter.updateDirector { generation.finish(it, Async.Idle) }
                throw ce
            } catch (err: Exception) {
                TheaterLog.w("SceneStudio", "generate_failed", err)
                var toast: String? = null
                directorWriter.updateDirectorWithState { cur ->
                    val failure = generation.failure(cur, host.navigationId, err)
                    toast = failure.toast
                    failure.director
                }
                toast?.let(host::showToast)
            }
        }
    }
    override fun saveImageRelay(baseUrl: String, apiKey: String, model: String, onSaved: () -> Unit) {
        if (state.value.isOfflineReadOnly) return host.showToast("离线只读模式暂不支持修改生图配置")
        if (state.value.director.imageRelayState.isLoading) return
        val origin = state.value.connection.workspace
        directorWriter.updateDirector {
            it.copy(
                sceneState = if (it.sceneState is Async.Error<*>) Async.Idle else it.sceneState,
                imageRelayState = it.imageRelayState.toLoading(),
            )
        }
        host.scope.launch {
            try {
                val res = repo.saveImageRelay(baseUrl, apiKey, model)
                if (!res.ok || res.imageRelay == null) {
                    throw IllegalStateException(res.error ?: "保存生图渠道失败")
                }
                val updated = res.imageRelay
                directorWriter.applySceneMutation { cur ->
                    if (cur.connection.workspace != origin) null else DirectorSceneMutation(
                        theater = cur.session.theater?.copy(imageRelay = updated),
                        director = cur.director.copy(imageRelayState = Async.Success(Unit)),
                    )
                }
                host.showToast("生图渠道已保存：${updated.model}")
                onSaved()
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                directorWriter.updateDirector {
                    it.copy(imageRelayState = it.imageRelayState.toError(err.message ?: "保存生图渠道失败"))
                }
            }
        }
    }
    override fun deleteScene(sceneId: String) {
        val th = state.value.session.theater ?: return
        val targetProjectId = th.project.id
        host.scope.launch {
            try {
                val res = repo.deleteScene(targetProjectId, sceneId)
                if (!res.ok) throw IllegalStateException(res.error ?: "删除剧照失败")
                directorWriter.applySceneMutation { cur ->
                    val current = cur.session.theater?.takeIf { it.project.id == targetProjectId } ?: return@applySceneMutation null
                    val scenes = current.scenes.filterNot { it.id == sceneId }
                    DirectorSceneMutation(
                        theater = current.withoutImageReference("scene:$sceneId").copy(scenes = scenes),
                        removeFromLightbox = { it.sceneId == sceneId },
                    )
                }
                host.showToast("已删除剧照")
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                host.showToast(err.message ?: "删除失败")
            }
        }
    }
    override fun deleteGalleryFile(filename: String) {
        val th = state.value.session.theater ?: return
        val targetProjectId = th.project.id
        host.scope.launch {
            try {
                val res = repo.deleteGallery(targetProjectId, filename)
                if (!res.ok) throw IllegalStateException(res.error ?: "删除图库图片失败")
                directorWriter.applySceneMutation { cur ->
                    val current = cur.session.theater?.takeIf { it.project.id == targetProjectId } ?: return@applySceneMutation null
                    val gallery = current.gallery.filterNot { it.filename == filename }
                    DirectorSceneMutation(
                        theater = current.withoutImageReference(filename).copy(gallery = gallery),
                        removeFromLightbox = { it.galleryFile == filename },
                    )
                }
                host.showToast("已删除图库图片")
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Exception) {
                host.showToast(err.message ?: "删除失败")
            }
        }
    }
    private fun TheaterResponse.withoutImageReference(ref: String) = copy(
        bgEnabled = bgEnabled && bgImageFile != ref,
        bgImageFile = if (bgImageFile == ref) "" else bgImageFile,
        bgImageUrl = if (bgImageFile == ref) "" else bgImageUrl,
        heroineAvatarFile = if (heroineAvatarFile == ref) "" else heroineAvatarFile,
        heroineAvatarUrl = if (heroineAvatarFile == ref) "" else heroineAvatarUrl,
        playerAvatarFile = if (playerAvatarFile == ref) "" else playerAvatarFile,
        playerAvatarUrl = if (playerAvatarFile == ref) "" else playerAvatarUrl,
    )

    override fun openLorebook() {
        if (state.value.director.selectedLoreCardId != null && loreDetailProjectId != host.activeProjectId) {
            closeLoreEntryDetail()
        }
        directorWriter.openDirectorOverlay(SheetState.BookDossier(DossierTab.LORE))
    }
    override fun updateLoreSearchQuery(query: String) {
        directorWriter.updateDirector { it.copy(loreSearchQuery = query) }
    }
    override fun setLoreFilter(filter: String) {
        directorWriter.updateDirector { it.copy(loreFilter = filter) }
    }
    override fun openLoreEntryDetail(card: LoreCardItem) {
        val pid = host.activeProjectId.takeIf { it.isNotBlank() && state.value.session.theater?.project?.id == it } ?: return
        val seq = loreDetailSeq.incrementAndGet()
        val nav = host.navigationId
        loreDetailProjectId = pid
        directorWriter.updateDirector { it.copy(selectedLoreCardId = card.id, loreDetailState = Async.Loading()) }
        fun isCurrent(): Boolean = seq == loreDetailSeq.get() && nav == host.navigationId &&
            host.activeProjectId == pid && state.value.director.selectedLoreCardId == card.id
        host.scope.launch {
            try {
                val result = repo.loadLoreEntryDetail(pid, card.id)
                if (!isCurrent()) return@launch
                val detail = result.data
                if (!detail.ok) throw IOException(detail.error ?: "世界书详情载入失败")
                if (detail.projectId != pid || detail.id != card.id) throw IOException("世界书详情与当前条目不匹配")
                directorWriter.updateDirector { it.copy(loreDetailState = Async.Success(detail)) }
            } catch (ce: CancellationException) {
                throw ce
            } catch (auth: GatewayAuthException) {
                if (isCurrent()) directorWriter.requireReauthWithDirector(auth.message) {
                    it.copy(loreDetailState = it.loreDetailState.toError(auth.message ?: "连接验证失败"))
                }
            } catch (t: Exception) {
                if (isCurrent()) directorWriter.updateDirector {
                    it.copy(loreDetailState = it.loreDetailState.toError(t.message ?: "世界书详情载入失败"))
                }
            }
        }
    }
    override fun closeLoreEntryDetail() {
        loreDetailSeq.incrementAndGet()
        loreDetailProjectId = ""
        directorWriter.updateDirector { it.copy(selectedLoreCardId = null, loreDetailState = Async.Idle) }
    }
    override fun togglePinNativeLoreForNextTurn(card: LoreCardItem) {
        val st = state.value
        if (host.activeProjectId.isBlank() || st.session.theater?.project?.id != host.activeProjectId ||
            st.session.theater.lore?.cards.orEmpty().none { it.id == card.id }) return
        val removing = card.id in st.director.pinnedLoreCardIds
        if (!removing && st.director.pinnedLoreCardIds.size >= 3) {
            host.showToast("每轮最多点名 3 张世界书卡，可先取消一张")
            return
        }
        directorWriter.updateDirector {
            it.copy(pinnedLoreCardIds = if (removing) it.pinnedLoreCardIds - card.id else it.pinnedLoreCardIds + card.id)
        }
        host.showToast(if (removing) "已取消下轮点名" else "已加入下轮点名参考")
    }
    override fun addLocalLoreEntry(title: String, keywordsRaw: String, content: String, alwaysActive: Boolean) {
        val pid = host.activeProjectId.takeIf { it.isNotBlank() && it == host.loadedLocalProject } ?: return
        val clean = content.trim().take(800)
        if (clean.isBlank()) return host.showToast("请先填写世界书内容")
        val entries = state.value.director.localLoreEntries
        if (entries.size >= 40) return host.showToast("每本小说最多保存 40 条自定义世界书，请先删减旧条目")
        val entry = LocalLoreEntry(
            id = UUID.randomUUID().toString(),
            title = title.trim().take(40),
            keywords = LorebookLogic.parseKeywords(keywordsRaw),
            content = clean,
            alwaysActive = alwaysActive,
            updatedAt = System.currentTimeMillis(),
        )
        saveLocalLoreEntries(pid, entries + entry)
        host.showToast("已添加自定义世界书")
    }
    override fun updateLocalLoreEntry(id: String, title: String, keywordsRaw: String, content: String, alwaysActive: Boolean) {
        val pid = host.activeProjectId.takeIf { it.isNotBlank() && it == host.loadedLocalProject } ?: return
        val clean = content.trim().take(800)
        if (clean.isBlank()) return host.showToast("请先填写世界书内容")
        val entries = state.value.director.localLoreEntries
        if (entries.none { it.id == id }) return
        saveLocalLoreEntries(pid, entries.map { entry ->
            if (entry.id != id) entry else entry.copy(
                title = title.trim().take(40),
                keywords = LorebookLogic.parseKeywords(keywordsRaw),
                content = clean,
                alwaysActive = alwaysActive,
                updatedAt = System.currentTimeMillis(),
            )
        })
        host.showToast("已更新自定义世界书")
    }
    override fun toggleLocalLoreEntry(id: String) {
        val pid = host.activeProjectId.takeIf { it.isNotBlank() && it == host.loadedLocalProject } ?: return
        val entries = state.value.director.localLoreEntries
        if (entries.none { it.id == id }) return
        saveLocalLoreEntries(pid, entries.map { entry ->
            if (entry.id == id) entry.copy(enabled = !entry.enabled, updatedAt = System.currentTimeMillis()) else entry
        })
    }
    override fun deleteLocalLoreEntry(id: String) {
        val pid = host.activeProjectId.takeIf { it.isNotBlank() && it == host.loadedLocalProject } ?: return
        val entries = state.value.director.localLoreEntries
        if (entries.none { it.id == id }) return
        saveLocalLoreEntries(pid, entries.filterNot { it.id == id })
        host.showToast("已删除自定义世界书")
    }
    fun saveLocalLoreEntries(pid: String, entries: List<LocalLoreEntry>) {
        directorWriter.updateDirector { it.copy(localLoreEntries = entries) }
        host.scope.launch {
            try { host.localWrite { repo.saveLocalLoreEntries(pid, entries) } }
            catch (ce: CancellationException) { throw ce }
            catch (t: Exception) { host.showToast("自定义世界书保存失败：${t.message}") }
        }
    }
    override fun updateOneShotDirectorNote(text: String) {
        if (host.activeProjectId.isBlank() || host.activeProjectId != host.loadedLocalProject) return
        noteVersions[host.activeProjectId] = (noteVersions[host.activeProjectId] ?: 0L) + 1L
        noteValues[host.activeProjectId] = text
        directorWriter.updateDirector { it.copy(oneShotDirectorNote = text) }
        persistNotes()
    }
    override fun addMemoryPin(text: String) {
        if (host.activeProjectId.isBlank() || host.activeProjectId != host.loadedLocalProject) return
        val clean = text.trim().take(200)
        if (clean.isBlank()) return
        val pins = state.value.director.memoryPins
        if (pins.any { it.text == clean }) return
        if (pins.size >= DirectorNoteComposer.MAX_PINS) {
            host.showToast("每本小说最多保存 ${DirectorNoteComposer.MAX_PINS} 条记忆钉，请先删减旧条目")
            return
        }
        val pin = MemoryPinItem("pin_${UUID.randomUUID()}", clean, true, System.currentTimeMillis())
        directorWriter.updateDirector { it.copy(memoryPins = pins + pin) }
        persistNotes()
    }
    override fun toggleMemoryPin(pinId: String) {
        directorWriter.updateDirector {
            it.copy(memoryPins = it.memoryPins.map { pin -> if (pin.id == pinId) pin.copy(enabled = !pin.enabled) else pin })
        }
        persistNotes()
    }
    override fun deleteMemoryPin(pinId: String) {
        directorWriter.updateDirector { it.copy(memoryPins = it.memoryPins.filterNot { pin -> pin.id == pinId }) }
        persistNotes()
    }
    override fun pinTextAsMemory(text: String) {
        val th = state.value.session.theater ?: return
        if (!verifyMessageContext(th)) return
        addMemoryPin(text)
        host.longPressProjectId = ""
        host.longPressSessionId = ""
        directorWriter.openDirectorOverlay(clearLongPress = true)
    }
    override fun clearAllDirectorNotes() {
        if (host.activeProjectId.isBlank() || host.activeProjectId != host.loadedLocalProject) return
        noteVersions[host.activeProjectId] = (noteVersions[host.activeProjectId] ?: 0L) + 1L
        noteValues[host.activeProjectId] = ""
        directorWriter.updateDirector { it.copy(memoryPins = emptyList(), oneShotDirectorNote = "") }
        persistNotes()
    }
    fun persistNotes() {
        val pid = host.activeProjectId.takeIf { it.isNotBlank() && it == host.loadedLocalProject } ?: return
        val snapshot = state.value
        noteJobs.remove(pid)?.cancel()
        noteJobs[pid] = host.scope.launch {
            delay(200)
            try {
                host.localWrite {
                    repo.saveOneShotNote(pid, snapshot.director.oneShotDirectorNote)
                    repo.saveMemoryPins(pid, snapshot.director.memoryPins)
                }
            } catch (ce: CancellationException) { throw ce }
            catch (t: Exception) { host.showToast("导演便笺保存失败：${t.message}") }
        }
    }
    suspend fun consumeOneShot(receipt: SendReceipt): SendReceipt {
        var result = receipt
        host.localWrite {
            val latest = state.value.session.pendingReceipts[receipt.requestId] ?: return@localWrite
            result = latest.copy(attachedOneShotNote = "")
            if (latest.attachedOneShotNote.isBlank()) return@localWrite
            val sameRevision = receipts.receiptNoteVersions[latest.requestId]?.let { it == (noteVersions[latest.projectId] ?: 0L) } ?: true
            if (host.activeProjectId == latest.projectId && host.loadedLocalProject == latest.projectId) {
                if (sameRevision && state.value.director.oneShotDirectorNote == latest.attachedOneShotNote) {
                    noteJobs.remove(latest.projectId)?.cancel()
                    val pins = state.value.director.memoryPins
                    noteVersions[latest.projectId] = (noteVersions[latest.projectId] ?: 0L) + 1L
                    noteValues[latest.projectId] = ""
                    directorWriter.updateDirector { it.copy(oneShotDirectorNote = "") }
                    repo.saveOneShotNote(latest.projectId, "")
                    repo.saveMemoryPins(latest.projectId, pins)
                }
            } else if (sameRevision && repo.getOneShotNote(latest.projectId) == latest.attachedOneShotNote) {
                noteVersions[latest.projectId] = (noteVersions[latest.projectId] ?: 0L) + 1L
                noteValues[latest.projectId] = ""
                repo.saveOneShotNote(latest.projectId, "")
            }
            directorWriter.putPendingReceipt(result)
            val pending = state.value.session.pendingReceipts.values.filter { it.projectId == result.projectId }
            repo.savePendingReceipts(result.projectId, pending)
        }
        return result
    }
    fun noteVersionFor(projectId: String): Long = noteVersions[projectId] ?: 0L
    fun cancelNoteJob(projectId: String) { noteJobs.remove(projectId)?.cancel() }
    fun clearGatewayNotes() {
        noteJobs.clear()
        noteVersions.clear()
        noteValues.clear()
        onProjectLocalLoaded()
    }
    fun onProjectLocalLoaded() { loreDetailSeq.incrementAndGet(); loreDetailProjectId = "" }
    fun onProjectNotesLoaded(projectId: String, note: String, version: Long): String {
        if (noteVersionFor(projectId) != version) return noteValues[projectId].orEmpty()
        noteValues[projectId] = note
        return note
    }
    fun snapshotNoteForPersist(projectId: String, version: Long, current: String): String =
        if (noteVersionFor(projectId) == version) current else noteValues[projectId].orEmpty()
    suspend fun persistNotesForProject(projectId: String, version: Long, current: TheaterUiState) {
        repo.saveOneShotNote(projectId, snapshotNoteForPersist(projectId, version, current.director.oneShotDirectorNote))
        repo.saveMemoryPins(projectId, current.director.memoryPins)
    }
    fun persistVisibleSnapshot(pid: String, snapshot: TheaterUiState, draftSnapshot: ComposerDraftSnapshot?, noteVersion: Long) {
        host.scope.launch {
            try { host.localWrite {
                val visible = host.activeProjectId == pid && host.loadedLocalProject == pid
                val current = if (visible) state.value else snapshot
                host.saveDirtyDraft(pid, repo::saveDraft, if (visible) host.dirtyDraftSnapshot() else draftSnapshot)
                repo.saveLocalTypography(pid, current.reader.localTypography)
                persistNotesForProject(pid, noteVersion, current)
            } } catch (ce: CancellationException) { throw ce }
            catch (t: Exception) { host.showToast("本地阅读状态保存失败：${t.message}") }
        }
    }
}
