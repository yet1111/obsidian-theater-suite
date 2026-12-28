package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.model.SceneProgress
import com.ye.zhijiantheater.data.model.SceneProgressFeed
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.network.UnconfirmedSceneException
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.data.workspace.Workspace
import java.util.Locale

internal enum class SceneSuccess { LIGHTBOX, ALBUM, SILENT }
internal data class SceneFailure(val director: DirectorState, val toast: String?)

internal data class SceneOrigin(val workspace: Workspace, val projectId: String, val sessionId: String, val nav: Long) {
    fun matches(state: TheaterUiState): Boolean {
        val theater = state.session.theater ?: return false
        return state.connection.workspace == workspace && theater.project.id == projectId && theater.activeSessionId == sessionId
    }
}

class PendingSceneWarning internal constructor(
    internal val origin: SceneOrigin,
    internal val target: SheetState.SceneStudio,
    internal val message: String,
)

/** Request identity is separate from the editable shot, including redraws from an older chapter. */
class SceneGeneration internal constructor(
    workspace: Workspace,
    projectId: String,
    sessionId: String,
    private val studio: SheetState.SceneStudio?,
    navigationId: Long,
    theater: TheaterResponse? = null,
) {
    private val origin = SceneOrigin(workspace, projectId, sessionId, navigationId)
    private val target = studio?.let { SceneProgressLogic.target(it, theater) }
    internal val feed = SceneProgressFeed()

    internal fun begin(state: DirectorState): DirectorState {
        if (state.sceneState.isLoading) return state
        return state.copy(
            sceneGeneration = this,
            pendingSceneWarning = null,
            sceneState = state.sceneState.toLoading(),
            imageRelayState = if (state.imageRelayState is Async.Error<*>) Async.Idle else state.imageRelayState,
        )
    }

    internal fun finish(state: DirectorState, result: Async<Unit>): DirectorState =
        if (state.sceneGeneration === this) state.copy(sceneGeneration = null, sceneState = result) else state

    private fun matches(state: TheaterUiState) = state.director.sceneGeneration === this && origin.matches(state)

    internal fun sameContext(state: TheaterUiState, nav: Long) = matches(state) && origin.nav == nav

    internal fun visibleProgress(state: TheaterUiState, sheet: SheetState.SceneStudio) =
        feed.updates.takeIf { matches(state) && sheet === studio }

    internal fun attached(state: TheaterUiState, currentNav: Long): Boolean {
        val current = state.reader.sheet as? SheetState.SceneStudio
        return sameContext(state, currentNav) && current === studio
    }

    internal fun success(state: TheaterUiState, nav: Long): SceneSuccess = when {
        attached(state, nav) -> SceneSuccess.LIGHTBOX
        sameContext(state, nav) -> SceneSuccess.ALBUM
        else -> SceneSuccess.SILENT
    }

    internal fun failure(state: TheaterUiState, nav: Long, error: Exception): SceneFailure {
        if (!sameContext(state, nav)) return SceneFailure(finish(state.director, Async.Idle), null)
        val message = error.message ?: "剧照生成失败"
        val current = state.reader.sheet as? SheetState.SceneStudio
        val activeTarget = current?.let { SceneProgressLogic.target(it, state.session.theater) }
        val reopened = target != null && activeTarget == target && current !== studio
        val pending = if (error is UnconfirmedSceneException && target != null && !reopened) {
            PendingSceneWarning(origin, target, message)
        } else null
        val inline = if (attached(state, nav) || reopened) state.director.sceneState.toError(message) else Async.Idle
        val toast = if (current != null && activeTarget != target) "上一张剧照生成异常。$message" else message
        return SceneFailure(finish(state.director, inline).copy(pendingSceneWarning = pending), toast)
    }
}

internal object SceneProgressLogic {
    // Snapshot only the effective ID. The default "latest" action can move while a request is in flight.
    fun target(sheet: SheetState.SceneStudio, theater: TheaterResponse?): SheetState.SceneStudio {
        if (sheet.targetMsgId.isNotBlank() || sheet.regenerateOfSceneId.isNotBlank() || theater == null) return sheet
        val resolved = ScenePromptLogic.resolveTargetMessage(theater.messages, theater.scenes, theater.moment)
        return sheet.copy(targetMsgId = resolved.effectiveMsgId)
    }

    fun opened(director: DirectorState, state: TheaterUiState, nav: Long, sheet: SheetState.SceneStudio): DirectorState {
        if (director.sceneState.isLoading) return director
        val pending = director.pendingSceneWarning?.takeIf { it.origin.nav == nav && it.origin.matches(state) }
        val notice = pending?.takeIf { it.target == target(sheet, state.session.theater) }
        val next = when {
            notice != null -> director.sceneState.toError(notice.message)
            director.sceneState is Async.Error<*> || sheet.regenerateOfSceneId.isNotBlank() -> Async.Idle
            else -> director.sceneState
        }
        return director.copy(sceneState = next, pendingSceneWarning = pending?.takeUnless { it === notice })
    }

    fun label(progress: SceneProgress?): String = when (progress) {
        null -> "正在完成上一张剧照…"
        SceneProgress.Starting -> "正在生成剧照…"
        SceneProgress.Preparing -> "正在准备画面…"
        SceneProgress.Drawing -> "正在绘制剧照…"
        is SceneProgress.Receiving -> "正在接收剧照" + amount(progress.bytes)
        is SceneProgress.Downloading -> "正在下载图片" + amount(progress.bytes)
        SceneProgress.Saving -> "正在保存剧照…"
    }

    private fun amount(bytes: Long): String = when {
        bytes <= 0 -> "…"
        bytes < 1000 -> " · $bytes B"
        bytes < 1_000_000 -> " · ${bytes / 1000} KB"
        else -> String.format(Locale.ROOT, " · %.1f MB", bytes / 1_000_000.0)
    }
}
