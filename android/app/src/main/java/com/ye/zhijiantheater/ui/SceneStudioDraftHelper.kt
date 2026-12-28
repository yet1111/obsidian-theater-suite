package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.data.model.SceneCast
import com.ye.zhijiantheater.data.model.SceneShot
import com.ye.zhijiantheater.data.model.TheaterPrefs
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.relay.DirectImageLogic
import com.ye.zhijiantheater.data.relay.LocalImageProtocol
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.ui.screens.sheets.SceneActor
import com.ye.zhijiantheater.ui.screens.sheets.SceneCastLogic

data class SceneStudioInput(
    val scope: String,
    val actors: List<SceneActor>,
    val passage: String,
    val original: SceneShot?,
    val limit: Int,
)

internal object SceneStudioDraftHelper {
    fun enabled(th: TheaterResponse, local: Boolean) = AppEdition.allowMacGateway && (local || th.supportsSceneCast)

    fun input(th: TheaterResponse, sheet: SheetState.SceneStudio, local: Boolean): SceneStudioInput? {
        if (!enabled(th, local)) return null
        val old = th.scenes.find { it.id == sheet.regenerateOfSceneId && it.id.isNotBlank() }
        val original = old?.let {
            SceneShot(it.style, it.framing, it.aspect, it.customNote, it.subjects?.let { people -> SceneCast(old.castMode, people) })
        }
        val target = if (!old?.sessionId.isNullOrBlank() && old?.sessionId != th.activeSessionId) "" else {
            val resolved = ScenePromptLogic.resolveTargetMessage(
                th.messages, th.scenes, th.moment, sheet.targetMsgId, sheet.regenerateOfSceneId,
            )
            if (resolved.effectiveMsgId == "__recap__") th.recap?.text.orEmpty().ifBlank { resolved.targetText }
            else resolved.targetText
        }
        val relay = th.imageRelay
        val limit = if (!local) 4 else DirectImageLogic.referenceLimit(
            LocalImageProtocol.fromWire(relay.protocol), relay.baseUrl, relay.model,
        )
        return SceneStudioInput(
            listOf(local, th.project.id, th.activeSessionId, sheet.targetMsgId, sheet.regenerateOfSceneId).joinToString("|"),
            SceneCastLogic.actors(th, local, original?.cast), target, original, limit,
        )
    }

    fun shot(prefs: TheaterPrefs, note: String, cast: SceneCast? = null) = SceneShot(
        style = ScenePromptLogic.normalizeStyle(prefs.sceneStyle),
        framing = ScenePromptLogic.normalizeFraming(prefs.sceneFraming),
        aspect = ScenePromptLogic.normalizeAspect(prefs.sceneAspect),
        customNote = note.trim().take(240),
        cast = cast,
    )
}
