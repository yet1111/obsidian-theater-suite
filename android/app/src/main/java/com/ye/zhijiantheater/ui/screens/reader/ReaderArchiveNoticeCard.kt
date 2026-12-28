package com.ye.zhijiantheater.ui.screens.reader

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ye.zhijiantheater.ui.components.applySearchHighlight
import com.ye.zhijiantheater.ui.designsystem.glass.GlassActionCapsule
import com.ye.zhijiantheater.ui.designsystem.glass.GlassPill
import com.ye.zhijiantheater.ui.designsystem.glass.GlassPillSize
import com.ye.zhijiantheater.ui.designsystem.glass.GlassPillTone
import com.ye.zhijiantheater.ui.designsystem.glass.glassPanelSurface
import com.ye.zhijiantheater.ui.designsystem.glass.pressScale
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette

private enum class ArchiveFold { CLOSED, SUMMARY, DETAILS }

@Composable
internal fun ReaderArchiveNoticeCard(state: ReaderMessageState, onAction: (TheaterAction) -> Unit) {
    val msg = state.msg
    val palette = LocalTheaterPalette.current
    val notice = remember(msg.text, msg.time, msg.saveSummary) { archiveNotice(msg) }
    var fold by rememberSaveable(msg.id) { mutableStateOf(ArchiveFold.CLOSED) }
    val expanded = fold != ArchiveFold.CLOSED
    val details = fold == ArchiveFold.DETAILS
    val label = buildString {
        if (state.isHighlighted) append("★ ")
        append(notice.label)
        append(if (expanded) "  ⌄" else "  ›")
    }
    Column(
        modifier = Modifier.fillMaxWidth().padding(vertical = if (state.style.prose.isBookMode) 6.dp else 0.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        GlassActionCapsule(
            modifier = Modifier.semantics { stateDescription = if (expanded) "已展开" else "已折叠" }
                .pressScale(
                    onClick = { fold = if (expanded) ArchiveFold.CLOSED else ArchiveFold.SUMMARY },
                    onLongClick = { onAction(TheaterAction.LongPress(msg)) },
                ),
            hasBg = state.style.prose.hasBg,
        ) {
            Text(
                text = applySearchHighlight(AnnotatedString(label), state.style.highlightQuery, palette),
                color = if (state.isSearchTarget) palette.accent else palette.readerTimestamp,
                fontStyle = FontStyle.Normal,
                fontSize = 12.sp,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            )
        }
        if (expanded) {
            Column(
                modifier = Modifier.fillMaxWidth().glassPanelSurface(
                    fill = palette.surfaceGlass, topGlint = palette.hairline, borderWidth = 0.5.dp,
                ).padding(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val summary = notice.summary.ifBlank { "本次存档未附剧情摘要。" }
                Text(
                    text = applySearchHighlight(AnnotatedString(summary), state.style.highlightQuery, palette),
                    color = palette.inkSecondary,
                    fontStyle = FontStyle.Normal,
                    fontSize = 14.sp,
                    lineHeight = 22.sp,
                )
                if (msg.text.isNotBlank() || msg.saveSummary.isNotBlank()) {
                    GlassPill(
                        label = if (details) "收起技术明细  ⌃" else "技术明细  ›",
                        onClick = { fold = if (details) ArchiveFold.SUMMARY else ArchiveFold.DETAILS },
                        tone = GlassPillTone.Subtle,
                        size = GlassPillSize.Compact,
                    )
                    if (details) {
                        val raw = archiveDetailsText(msg.text, msg.saveSummary)
                        SelectionContainer {
                            Text(
                                text = applySearchHighlight(AnnotatedString(raw), state.style.highlightQuery, palette),
                                color = palette.readerTimestamp,
                                fontStyle = FontStyle.Normal,
                                fontSize = 12.sp,
                                lineHeight = 19.sp,
                            )
                        }
                    }
                }
            }
        }
    }
}
