package com.ye.zhijiantheater.ui.screens.sheets

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import com.ye.zhijiantheater.data.model.SceneCast
import com.ye.zhijiantheater.data.model.SceneCastMode
import com.ye.zhijiantheater.data.model.SceneProgress
import com.ye.zhijiantheater.data.model.SceneShot
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.ui.SceneStudioDraftHelper
import com.ye.zhijiantheater.ui.SceneProgressLogic
import com.ye.zhijiantheater.ui.SceneStudioInput
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ye.zhijiantheater.data.model.ImageRelayStatus
import com.ye.zhijiantheater.data.model.RelayProfile
import com.ye.zhijiantheater.data.model.TheaterPrefChange
import com.ye.zhijiantheater.data.model.TheaterPrefs
import com.ye.zhijiantheater.data.relay.DirectRelayTestResult
import com.ye.zhijiantheater.ui.Async
import com.ye.zhijiantheater.ui.components.ImageRelayDraft
import com.ye.zhijiantheater.ui.components.ImageRelayEditorActions
import com.ye.zhijiantheater.ui.components.ImageRelayEditorCard
import com.ye.zhijiantheater.ui.components.ImageRelayEditorState
import com.ye.zhijiantheater.ui.designsystem.glass.GlassPill
import com.ye.zhijiantheater.ui.designsystem.glass.GlassSectionHeader
import com.ye.zhijiantheater.ui.designsystem.glass.GlassSheetScaffold
import com.ye.zhijiantheater.ui.designsystem.glass.theaterOutlinedTextFieldColors
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.flow.StateFlow

data class SceneStudioState(
    val projectId: String,
    val prefs: TheaterPrefs?,
    val imageRelay: ImageRelayStatus?,
    val imageRelayState: Async<Unit>,
    val sceneState: Async<Unit>,
    val sceneError: String?,
    val sceneCustomNote: String,
    val isLocalWorkspace: Boolean = false,
    val testState: Async<DirectRelayTestResult> = Async.Idle,
    val textRelays: List<RelayProfile> = emptyList(),
    val castInput: SceneStudioInput? = null,
    val sceneProgress: StateFlow<SceneProgress>? = null,
)

data class SceneStudioAction(
    val saveImageRelay: (ImageRelayDraft, () -> Unit) -> Unit,
    val testImageRelay: ((ImageRelayDraft) -> Unit)? = null,
    val clearImageRelay: (() -> Unit)? = null,
    val clearImageRelayTest: () -> Unit = {},
    val applyTheaterPref: (TheaterPrefChange) -> Unit,
    val updateSceneCustomNote: (String) -> Unit,
    val generateScene: (SceneShot?) -> Unit,
    val resolveImage: (String) -> String,
)

@Composable
internal fun SceneStudioSheetContent(state: SceneStudioState, actions: SceneStudioAction) {
    val palette = LocalTheaterPalette.current
    val prefs = state.prefs ?: return
    val imgRelay = state.imageRelay ?: ImageRelayStatus()

    val title = if (state.castInput?.original != null) "剧照工坊 · 重画这一幕" else "剧照工坊 · 画这一幕"
    GlassSheetScaffold(title = title, modifier = Modifier.imePadding()) {
        Spacer(Modifier.height(4.dp))
        Text(
            text = if (state.castInput?.original != null) {
                "已载入原剧照设置。确认人物与画面后再重画，原图会保留。"
            } else if (state.castInput != null) {
                "点人物可调整出镜名单。选立绘锁脸，选「仅文字」则不发该人物的参考图。"
            } else if (AppEdition.allowMacGateway && !state.isLocalWorkspace) {
                "当前 Mac 网关尚不支持选人锁脸。更新并重启网关后，可为出镜人物逐个选立绘。"
            } else if (state.isLocalWorkspace) {
                "自动结合当前剧情、角色头像参考图直连生图接口绘制剧照，密钥仅存于本机加密区。"
            } else {
                "自动结合当前手机/中转剧情、穿搭光影与角色立绘参考生成电影感剧照。"
            },
            color = palette.muted,
            fontSize = 12.sp,
            fontStyle = FontStyle.Normal,
        )
        Spacer(Modifier.height(10.dp))

        ImageRelayEditorCard(
            state = ImageRelayEditorState(
                scopeKey = "${state.projectId}:${state.isLocalWorkspace}",
                status = imgRelay,
                isLocalWorkspace = state.isLocalWorkspace,
                saving = state.imageRelayState.isLoading,
                testState = state.testState,
                textRelays = state.textRelays,
                collapsible = true,
            ),
            actions = ImageRelayEditorActions(
                onSave = actions.saveImageRelay,
                onTest = actions.testImageRelay,
                onClear = actions.clearImageRelay,
                onClearTest = actions.clearImageRelayTest,
            ),
        )
        Spacer(Modifier.height(14.dp))

        SceneGenerationControls(state, actions, prefs)
    }
}

@Composable
private fun SceneGenerationControls(state: SceneStudioState, actions: SceneStudioAction, defaults: TheaterPrefs) {
    val palette = LocalTheaterPalette.current
    val input = state.castInput
    val original = input?.original
    var localPrefs by remember(input?.scope) {
        mutableStateOf(original?.let { defaults.copy(sceneStyle = it.style, sceneFraming = it.framing, sceneAspect = it.aspect) })
    }
    var draftNote by remember(input?.scope) { mutableStateOf(original?.customNote.orEmpty()) }
    var selectedCast by remember(input?.scope) { mutableStateOf(original?.cast) }
    val prefs = localPrefs ?: defaults
    val note = if (input != null) draftNote else state.sceneCustomNote
    fun update(change: TheaterPrefChange) {
        if (original != null) localPrefs = change.applyTo(prefs) else actions.applyTheaterPref(change)
    }
    val activeStyle = when (prefs.sceneStyle) {
        "anime", "illustration" -> "illustration"
        "soft", "film" -> "film"
        else -> "cinematic"
    }
    val activeFraming = when (prefs.sceneFraming) {
        "solo", "heroine" -> "heroine"
        "ambient", "scenery" -> "scenery"
        else -> "duo"
    }

    val selection = remember(input, activeFraming, selectedCast, note) {
        input?.let { SceneCastLogic.select(it.actors, activeFraming, it.passage, note, selectedCast) }
    }
    val editable = input == null || !state.sceneState.isLoading
    GlassSectionHeader("画风")
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf("cinematic" to "电影写实", "illustration" to "温暖插画", "film" to "胶片质感").forEach { (id, lbl) ->
            GlassPill(
                label = lbl,
                selected = activeStyle == id,
                enabled = editable,
                onClick = { update(TheaterPrefChange.SceneStyle(id)) },
                modifier = Modifier.weight(1f),
            )
        }
    }
    Spacer(Modifier.height(12.dp))

    GlassSectionHeader("镜头构图")
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        val choices = if (input == null) listOf("duo" to "双人同框", "heroine" to "女主特写", "scenery" to "场景空镜")
            else listOf("duo" to "同框场景", "heroine" to "单人特写", "scenery" to "场景空镜")
        choices.forEach { (id, lbl) ->
            GlassPill(
                label = lbl,
                selected = activeFraming == id,
                enabled = editable,
                onClick = {
                    if (id != activeFraming) selectedCast = SceneCastLogic.reframe(selectedCast, id)
                    update(TheaterPrefChange.SceneFraming(id))
                },
                modifier = Modifier.weight(1f),
            )
        }
    }
    Spacer(Modifier.height(12.dp))

    if (input != null && selection != null) {
        SceneCastPickerSection(input, activeFraming, selection, selectedCast, editable, actions.resolveImage) { selectedCast = it }
        Spacer(Modifier.height(12.dp))
    }

    GlassSectionHeader("画幅比例")
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        val ratios = if (input == null) listOf("landscape" to "横屏 3:2", "portrait" to "竖屏 2:3", "square" to "方图 1:1")
            else listOf("landscape" to "横屏", "portrait" to "竖屏", "square" to "方图")
        ratios.forEach { (id, lbl) ->
            GlassPill(
                label = lbl,
                selected = prefs.sceneAspect == id,
                enabled = editable,
                onClick = { update(TheaterPrefChange.SceneAspect(id)) },
                modifier = Modifier.weight(1f),
            )
        }
    }
    Spacer(Modifier.height(12.dp))

    OutlinedTextField(
        value = note,
        enabled = editable,
        onValueChange = { if (input != null) draftNote = it.take(240) else actions.updateSceneCustomNote(it) },
        label = { Text("补充画面细节（可选）") },
        placeholder = { Text("例如：窗外飘雪、暖黄台灯、侧脸微笑…", fontSize = 13.sp) },
        singleLine = true,
        shape = RoundedCornerShape(14.dp),
        colors = theaterOutlinedTextFieldColors(),
        modifier = Modifier.fillMaxWidth(),
    )

    if (!state.sceneError.isNullOrBlank()) {
        Spacer(Modifier.height(10.dp))
        Text(state.sceneError.orEmpty(), color = palette.danger, fontSize = 13.sp, fontStyle = FontStyle.Normal)
    }

    Spacer(Modifier.height(16.dp))
    Button(
        onClick = {
            val shot = selection?.let {
                val cast = SceneCast(selectedCast?.mode ?: SceneCastMode.AUTO, it.subjects)
                SceneStudioDraftHelper.shot(prefs, note, cast)
            }
            actions.generateScene(shot)
        },
        enabled = !state.sceneState.isLoading && selection?.canGenerate(activeFraming) != false,
        colors = ButtonDefaults.buttonColors(containerColor = palette.accent, contentColor = palette.inkOnAccent),
        shape = RoundedCornerShape(16.dp),
        modifier = Modifier.fillMaxWidth().height(48.dp),
    ) {
        if (state.sceneState.isLoading) {
            CircularProgressIndicator(color = palette.inkOnAccent, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(10.dp))
            SceneProgressLabel(state.sceneProgress)
        } else {
            Icon(Icons.Rounded.AutoAwesome, contentDescription = null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
            val label = if (original == null) "立即生成这一幕剧照" else "确认重画"
            Text(label, fontWeight = FontWeight.SemiBold, fontStyle = FontStyle.Normal)
        }
    }
    Spacer(Modifier.height(22.dp))
}

@Composable
private fun SceneProgressLabel(updates: StateFlow<SceneProgress>?) {
    key(updates) {
        val progress = updates?.collectAsStateWithLifecycle()?.value
        Text(SceneProgressLogic.label(progress), fontWeight = FontWeight.SemiBold, fontStyle = FontStyle.Normal)
    }
}
