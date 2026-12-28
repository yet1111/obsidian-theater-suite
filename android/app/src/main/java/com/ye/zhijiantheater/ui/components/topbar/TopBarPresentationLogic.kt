package com.ye.zhijiantheater.ui.components.topbar

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

internal data class TopBarCopy(val title: String, val subtitle: String, val turnLabel: String = "")
internal data class WaterlineStyle(val thickness: Dp, val opacity: Float)

internal object TopBarPresentationLogic {
    val minHeight = 48.dp

    fun copy(state: TheaterTopBarState): TopBarCopy {
        val raw = state.bookTitle.trim()
        val stem = if (raw.endsWith("剧情记录")) {
            raw.removeSuffix("剧情记录").trimEnd().trimEnd('·', '｜', '|', '-').trimEnd()
        } else raw
        val title = stem.ifBlank { state.heroineName.trim().ifBlank { raw.ifBlank { "载入中…" } } }
        val subtitle = state.stageShort.trim().ifBlank { state.storyDate.trim() }
        return TopBarCopy(title, subtitle, state.turns?.let { "· 第 $it 轮" }.orEmpty())
    }

    // 水位在 70% 至 100% 之间变化，保持在标题正中的窄带内。
    fun waterlineFraction(ratio: Float): Float {
        val progress = if (ratio.isFinite()) (ratio - 0.7f).coerceIn(0f, 0.3f) else 0f
        return 0.60f + progress * 0.40f
    }

    fun waterline(level: String): WaterlineStyle? = when (level) {
        "warm" -> WaterlineStyle(0.8.dp, 0.32f)
        "hot" -> WaterlineStyle(0.8.dp, 0.52f)
        else -> null
    }
}
