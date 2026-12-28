package com.ye.zhijiantheater.ui.screens.reader

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.ui.components.topbar.TopBarPresentationLogic

internal object ReaderEdgeFadeLogic {
    data class TopEdge(val clear: Dp, val fadeBand: Dp, val listPadding: Dp)

    fun topEdge(topVisible: Boolean, statusBarTop: Dp, measuredTop: Dp): TopEdge {
        // 首帧使用正常顶栏高度，之后跟随真实测量值。2dp 外间距留给羽化，水位线仍在透明区内。
        val clear = when {
            !topVisible -> statusBarTop
            measuredTop > 0.dp -> (measuredTop - 2.dp).coerceAtLeast(statusBarTop)
            else -> statusBarTop + TopBarPresentationLogic.minHeight - 2.dp
        }
        return TopEdge(clear, 10.dp, clear + 12.dp)
    }

    // The gradient clamps beyond these stops. Their alphas are 0, 1, 1, 0 respectively.
    data class Stops(
        val topFadeStart: Float,
        val topFadeEnd: Float,
        val bottomFadeStart: Float,
        val bottomFadeEnd: Float,
    )

    fun stops(
        viewportHeightPx: Float,
        topClearPx: Float,
        topFadeBandPx: Float,
        bottomClearPx: Float,
        bottomFadeBandPx: Float,
    ): Stops? {
        if (!viewportHeightPx.isFinite() || !topClearPx.isFinite() || !bottomClearPx.isFinite()) return null
        if (topClearPx < 0f || bottomClearPx < 0f || topFadeBandPx <= 0f || bottomFadeBandPx <= 0f) return null
        val bottomEdge = viewportHeightPx - bottomClearPx
        val available = bottomEdge - topClearPx
        val bands = topFadeBandPx + bottomFadeBandPx
        if (available <= 0f || !bands.isFinite()) return null
        // 只压缩羽化带，永不放开被顶栏和底槽覆盖的区域。
        val scale = minOf(1f, available * 0.7f / bands)
        val stops = Stops(
            topClearPx / viewportHeightPx,
            (topClearPx + topFadeBandPx * scale) / viewportHeightPx,
            (bottomEdge - bottomFadeBandPx * scale) / viewportHeightPx,
            bottomEdge / viewportHeightPx,
        )
        return stops.takeIf {
            it.topFadeStart < it.topFadeEnd && it.topFadeEnd < it.bottomFadeStart && it.bottomFadeStart < it.bottomFadeEnd
        }
    }

    fun bottomBand(@Suppress("UNUSED_PARAMETER") hasBg: Boolean): Dp = 10.dp

    // basePx 已含导航栏。和底槽共用实时位移，不能再叠加列表的 settledImePx。
    fun bottomClearPx(basePx: Int, imeLiftPx: Int, maxDockLiftPx: Int): Float =
        basePx.toFloat() - ReaderImeLiftLogic.dockOffsetYPx(imeLiftPx, maxDockLiftPx)
}
