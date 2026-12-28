package com.ye.zhijiantheater.ui.components.topbar

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ye.zhijiantheater.ui.components.ReaderChromeTouchSize
import com.ye.zhijiantheater.ui.designsystem.glass.pressScale
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette
import com.ye.zhijiantheater.ui.theme.TheaterFonts

@Composable
internal fun TbIdentityCluster(state: TheaterTopBarState, onAction: (TopBarAction) -> Unit, modifier: Modifier = Modifier) {
    val palette = LocalTheaterPalette.current
    val copy = TopBarPresentationLogic.copy(state)
    val shadow = if (state.hasBg) palette.textShadow ?: Shadow(palette.bgAlpha(0.85f), blurRadius = 6f) else null
    val base = TextStyle(fontStyle = FontStyle.Normal, shadow = shadow)
    Box(
        modifier
            .heightIn(min = ReaderChromeTouchSize)
            .pressScale(onClick = { onAction(TopBarAction.OpenDossier) }, pressedScale = 0.975f, pressedAlpha = 0.76f)
            .semantics {
                contentDescription = "本书档案"
                stateDescription = listOf(copy.title, copy.turnLabel, copy.subtitle).filter(String::isNotBlank).joinToString(" ")
            },
        contentAlignment = Alignment.Center,
    ) {
        Column(
            Modifier.fillMaxWidth().padding(vertical = 4.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = copy.title,
                    modifier = Modifier.weight(1f, fill = false).alignByBaseline(),
                    style = base.copy(
                        color = palette.ink,
                        fontFamily = TheaterFonts.serif,
                        fontSize = 15.5.sp,
                        lineHeight = 19.sp,
                        fontWeight = FontWeight.SemiBold,
                    ),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (copy.turnLabel.isNotEmpty()) {
                    Text(
                        text = copy.turnLabel,
                        modifier = Modifier.padding(start = 5.dp).alignByBaseline(),
                        style = base.copy(color = palette.muted, fontSize = 10.5.sp, lineHeight = 14.sp),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (copy.subtitle.isNotEmpty()) {
                Text(
                    text = copy.subtitle,
                    modifier = Modifier.fillMaxWidth(),
                    style = base.copy(
                        color = palette.inkSecondary,
                        fontSize = 11.sp,
                        lineHeight = 14.sp,
                        fontWeight = FontWeight.Medium,
                        textAlign = TextAlign.Center,
                    ),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        TbWaterlineHairline(
            state.waterlineRatio, state.waterlineLevel,
            Modifier.align(Alignment.BottomCenter).padding(bottom = 1.dp),
        )
    }
}

internal data class TbStage(val badge: String?, val title: String)

private val TbStageNumRegex =
    Regex("""(?i)(?:stage|阶段|第)\s*[-_#:：]?\s*(\d{1,2})\s*(?:阶段|期)?""")
private val TbStageShortRegex = Regex("""(?i)^S(\d{1,2})\b""")
private val TbFullDateRegex =
    Regex("""^\s*\d{4}\s*[-./年]\s*(\d{1,2})\s*[-./月]\s*(\d{1,2})\s*日?\s*$""")
private val TbMonthDayRegex = Regex("""(\d{1,2}\.\d{1,2})""")

internal fun tbParseStage(raw: String): TbStage {
    val s = raw.replace(Regex("""[（(][^）)]*[）)]"""), "").trim()
    if (s.isEmpty()) return TbStage(badge = null, title = "")
    val match = TbStageNumRegex.find(s) ?: TbStageShortRegex.find(s)
    val badge = match?.groupValues?.getOrNull(1)?.let { "S$it" }
    val rest = (if (match != null) s.removeRange(match.range) else s)
        .trim()
        .trim('·', '•', '|', '-', ':', '：', '/', ' ', '　', '｜')
        .trim()
    return TbStage(
        badge = badge,
        title = if (rest.isNotBlank()) rest else if (badge == null) s else "",
    )
}

internal fun tbCompactDate(raw: String): String {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return ""
    val m = TbFullDateRegex.find(trimmed)
    if (m != null) {
        val month = m.groupValues[1].toIntOrNull()
        val day = m.groupValues[2].toIntOrNull()
        if (month != null && day != null) return "%02d.%02d".format(month, day)
    }
    val md = TbMonthDayRegex.find(trimmed)
    if (md != null) return md.groupValues[1]
    return trimmed.take(8)
}
