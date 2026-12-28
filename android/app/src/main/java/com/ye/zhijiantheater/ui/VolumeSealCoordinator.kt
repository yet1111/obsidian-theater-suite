package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.util.TheaterLog
import com.ye.zhijiantheater.data.ColophonBuilder
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.LAYERED_ARCHIVE_READ_ONLY
import kotlinx.coroutines.CancellationException

internal class VolumeSealCoordinator(
    private val host: TheaterCoordinatorHost,
    private val repo: SendGatewayPort,
    private val streaming: StreamingCoordinator,
    private val createBlankSession: (Boolean, String) -> Unit,
    private val launchTurn: (StreamTurnSpec, suspend (StreamTurnOutcome.Completed) -> Unit) -> Boolean,
    private val control: StreamTurnControl,
) {
    private val sessionWriter = host.sessionWriter
    private val state = sessionWriter.state

    fun extractLastStoryTurn(th: TheaterResponse): String =
        ColophonBuilder.lastStoryTurn(th).ifBlank {
            RecapGuardLogic.context(th)?.snapshot?.text?.trim().orEmpty()
        }.takeLast(2600)

    fun start(archiveOld: Boolean) {
        val session = state.value.session
        val th = session.theater ?: return
        if (session.isStreaming || th.isGenerating || control.currentStreamRequestId != null) {
            host.emitEffect(TheaterEffect.ShowToast("当前正在续写中，请等本轮完成后再切换新局"))
            return
        }
        val standalone = state.value.connection.standaloneMode
        if (standalone && th.offlineArchiveLayout == ArchiveLayout.LAYERED) {
            host.emitEffect(TheaterEffect.ShowToast(LAYERED_ARCHIVE_READ_ONLY))
            return
        }
        val recap = ColophonBuilder.lastStoryTurn(th).takeLast(2600)
        val source = SessionSource.fromWire(th.activeSource)
        val writable = if (standalone) {
            source == SessionSource.LOCAL && th.canSend
        } else source == SessionSource.APP
        if (!writable || th.messages.none { !it.isOoc }) {
            createBlankSession(archiveOld, extractLastStoryTurn(th))
            return
        }
        val model = host.effectiveModel()
        val nav = host.navigationId
        val id = newSendRequestId()
        val receipt = SendReceipt(id, th.project.id, th.activeSessionId, "local_$id", "((存档))", SendReceiptStatus.SENDING)
        val spec = StreamTurnSpec(
            receipt, modelOverride = model, initialStatus = "1/3 正在存档…", statusPrefix = "1/3 ",
            keepActiveOnDone = true, applyAnswerToTheater = false, showOptimisticBubble = false,
        )
        val started = launchTurn(spec) { completed ->
            val done = completed.done ?: return@launchTurn
            val alreadySaved = standalone && source == SessionSource.LOCAL &&
                done.archiveUpdated == false && completed.doneText == "没有新的剧情轮次"
            val confirmed = done.archiveUpdated == true && completed.doneText.isNotBlank()
            if (done.hasPendingArchive || !alreadySaved && !confirmed) {
                val detail = done.pendingArchiveNotice() ?: if (done.archiveUpdated == false) "存档未写入磁盘，已保留原章节未归档，请查看回复说明"
                    else "存档未收到有效确认，已保留原章节未归档，请重试"
                host.emitEffect(TheaterEffect.ShowToast(detail))
                if (host.isSessionVisible(th.project.id, th.activeSessionId)) {
                    host.loadTheaterInternal(th.project.id, th.activeSessionId, th.activeSource, silent = true)
                }
                return@launchTurn
            }
            val saved = saveColophon(th, recap, done.archiveVersion)
            streaming.updateStatus("2/3 正在开启空白新局…")
            val archived = host.createNextSession(repo, th, nav, null, model, recap, archiveOld, done.archiveVersion) {
                streaming.updateStatus("3/3 正在归档旧章节…")
            }
            if (host.isAppForeground() && state.value.connection.config.vibrateDone) host.emitEffect(TheaterEffect.TriggerLightHaptic)
            val version = done.archiveVersion?.let { "（v$it）" }.orEmpty()
            val keepsake = if (saved) " 并生成卷尾收藏页" else "（卷尾页本地写入跳过）"
            val detail = if (archiveOld && !archived) "（旧章节可手动归档）" else ""
            host.emitEffect(TheaterEffect.ShowToast("已封卷存档$version$keepsake · 新卷等你先开口$detail"))
        }
        if (started) {
            sessionWriter.updateSession { it.copy(showNewSessionDialog = false) }
            host.emitEffect(TheaterEffect.CloseOverlaysForSeal)
        }
    }

    private suspend fun saveColophon(th: TheaterResponse, recap: String, version: Int?): Boolean {
        return try {
            val card = ColophonBuilder.build(th, recap, version)
            host.localWrite {
                val cards = ColophonBuilder.newestFirst(listOf(card) + repo.getVolumeColophons(th.project.id))
                repo.saveVolumeColophons(th.project.id, cards)
                if (host.activeProjectId == th.project.id) sessionWriter.updateSession { it.copy(volumeColophons = cards) }
            }
            true
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("VolumeSealCoordinator", "seal_failed", err)
            false
        }
    }
}
