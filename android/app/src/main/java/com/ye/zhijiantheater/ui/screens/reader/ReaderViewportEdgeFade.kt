package com.ye.zhijiantheater.ui.screens.reader

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette

/** 固定在正文视口，位于 IME 平移层之外。DstIn 只读取源的透明度，不向背景或控件绘制颜色。 */
@Composable
internal fun Modifier.readerViewportEdgeFade(
    topEdge: ReaderEdgeFadeLogic.TopEdge,
    clippedTopOffset: Dp,
    hasBg: Boolean,
    baseBottomPx: Int,
    maxDockLiftPx: Int,
): Modifier {
    val ime = WindowInsets.ime
    val nav = WindowInsets.navigationBars
    val ink = LocalTheaterPalette.current.ink.copy(alpha = 1f)
    val clear = ink.copy(alpha = 0f)
    return graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
        .drawWithCache {
            val lift = ReaderImeLiftLogic.netImeLiftPx(ime.getBottom(this), nav.getBottom(this))
            val bottom = ReaderEdgeFadeLogic.bottomClearPx(baseBottomPx, lift, maxDockLiftPx)
            val stops = ReaderEdgeFadeLogic.stops(
                viewportHeightPx = size.height,
                topClearPx = (topEdge.clear - clippedTopOffset).coerceAtLeast(0.dp).toPx(),
                topFadeBandPx = topEdge.fadeBand.toPx(),
                bottomClearPx = bottom,
                bottomFadeBandPx = ReaderEdgeFadeLogic.bottomBand(hasBg).toPx(),
            )
            val mask = stops?.let {
                Brush.verticalGradient(
                    it.topFadeStart to clear,
                    it.topFadeEnd to ink,
                    it.bottomFadeStart to ink,
                    it.bottomFadeEnd to clear,
                    endY = size.height,
                )
            }
            onDrawWithContent {
                // 上下控件已经完全覆盖视口时，不能退化为无遮罩正文。
                if (mask != null) {
                    drawContent()
                    drawRect(brush = mask, blendMode = BlendMode.DstIn)
                }
            }
        }
}
