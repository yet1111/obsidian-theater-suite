package com.ye.zhijiantheater.ui.screens.sheets

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ye.zhijiantheater.data.model.SceneCast
import com.ye.zhijiantheater.data.model.SceneCastMode
import com.ye.zhijiantheater.data.model.SceneSubject
import com.ye.zhijiantheater.ui.SceneStudioInput
import com.ye.zhijiantheater.ui.components.PortraitAvatar
import com.ye.zhijiantheater.ui.designsystem.glass.GlassPill
import com.ye.zhijiantheater.ui.designsystem.glass.GlassPillSize
import com.ye.zhijiantheater.ui.designsystem.glass.GlassSectionHeader
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SceneCastPickerSection(
    input: SceneStudioInput,
    framing: String,
    selection: SceneSelection,
    manual: SceneCast?,
    enabled: Boolean,
    resolveImage: (String) -> String,
    onChange: (SceneCast?) -> Unit,
) {
    val palette = LocalTheaterPalette.current
    val chosen = selection.subjects
    val maximum = SceneCastLogic.maximum(framing)
    if (maximum == 0) {
        Text("空镜只画环境，不传人物参考图。", color = palette.muted, fontSize = 12.sp)
        return
    }
    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(7.dp)) {
        GlassSectionHeader(
            title = "出镜与锁脸  ${chosen.size} / $maximum",
            trailingText = if (manual == null) "自动选人" else "恢复自动",
            onTrailingClick = if (enabled && manual != null) ({ onChange(null) }) else null,
        )
        if (input.actors.isNotEmpty()) {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                for (actor in input.actors) key(actor.name) {
                    val index = chosen.indexOfFirst { it.name == actor.name }
                    val selected = chosen.getOrNull(index)
                    val portrait = if (selected == null) actor.portraits.firstOrNull()
                        else actor.portraits.find { it.file == selected.refFile }
                    GlassPill(
                        label = if (index < 0 || maximum == 1) actor.name else "${index + 1} · ${actor.name}",
                        selected = selected != null,
                        enabled = enabled && (maximum == 1 || selected != null || chosen.size < maximum),
                        onClick = { onChange(SceneCastLogic.toggle(chosen, actor, framing)) },
                        leadingContent = portrait?.thumbnail?.takeIf { it.isNotBlank() }?.let { url ->
                            { PortraitAvatar(resolveImage(url), actor.name, 22.dp, accentRim = false) }
                        },
                    )
                }
            }
        }
        if (selection.needsChoice.isNotBlank()) {
            Text(selection.needsChoice, color = palette.warn, fontSize = 12.sp)
        } else {
            Text(selection.reason, color = palette.muted, fontSize = 12.sp)
        }
        val order = SceneCastLogic.references(input.actors, chosen, input.limit)
        for ((index, person) in chosen.withIndex()) key(person.name, index) {
            val actor = input.actors.firstOrNull { it.name == person.name && it.role == person.role }
            ScenePortraitOptions(
                person, actor?.portraits.orEmpty(), order.indexOf(person) + 1, enabled, resolveImage,
                action = {
                    if (actor == null) {
                        GlassPill("移除", { onChange(SceneCast(SceneCastMode.MANUAL, chosen - person)) },
                            enabled = enabled, size = GlassPillSize.Compact)
                    } else if (index > 0) {
                        GlassPill("置顶", { onChange(SceneCastLogic.promote(chosen, person)) },
                            enabled = enabled, size = GlassPillSize.Compact)
                    }
                },
            ) { file ->
                val next = chosen.map { if (it == person) it.copy(refFile = file) else it }
                onChange(SceneCast(SceneCastMode.MANUAL, next))
            }
        }
        if (chosen.count { it.refFile.isNotBlank() } > input.limit) {
            val warning = if (input.limit == 0) "此模型只接收文字，不会发送立绘。"
                else "此通道只接收第一张参考图。点「置顶」选择优先锁脸的人，其余人物按文字绘制。"
            Text(warning, color = palette.warn, fontSize = 12.sp, lineHeight = 17.sp)
        }
    }
}

@Composable
private fun ScenePortraitOptions(
    subject: SceneSubject,
    portraits: List<CastPortrait>,
    number: Int,
    enabled: Boolean,
    resolveImage: (String) -> String,
    action: @Composable () -> Unit,
    select: (String) -> Unit,
) {
    val palette = LocalTheaterPalette.current
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(Modifier.widthIn(max = 118.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                if (number > 0) Icon(Icons.Rounded.Lock, null, modifier = Modifier.size(13.dp), tint = palette.accent)
                Text(
                    subject.name, color = palette.ink, fontSize = 13.sp, fontWeight = FontWeight.Medium,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
            val missing = subject.refFile.isNotBlank() && portraits.none { it.file == subject.refFile }
            Text(
                text = when {
                    missing -> "原图不可用"
                    number > 0 -> "锁脸 · 参考图 #$number"
                    else -> "仅文字入镜"
                },
                color = if (number > 0) palette.accent else palette.muted,
                fontSize = 11.sp,
                fontStyle = FontStyle.Normal,
            )
        }
        action()
        if (portraits.isNotEmpty() || subject.refFile.isNotBlank()) {
            Row(
                modifier = Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                portraits.forEachIndexed { index, image ->
                    val label = if (portraits.size == 1) "立绘" else "立绘 ${index + 1}"
                    GlassPill(
                        label = label,
                        size = GlassPillSize.Compact,
                        selected = subject.refFile == image.file,
                        enabled = enabled,
                        leadingContent = {
                            PortraitAvatar(resolveImage(image.thumbnail), "${subject.name} $label", 24.dp, accentRim = false)
                        },
                        onClick = { select(image.file) },
                    )
                }
                GlassPill(
                    label = "仅文字", size = GlassPillSize.Compact, selected = subject.refFile.isBlank(),
                    enabled = enabled, onClick = { select("") },
                )
            }
        }
    }
}
