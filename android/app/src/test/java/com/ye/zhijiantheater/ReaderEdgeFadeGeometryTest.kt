package com.ye.zhijiantheater

import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.ui.screens.reader.ReaderEdgeFadeLogic
import org.junit.Assert.*
import org.junit.Test

class ReaderEdgeFadeGeometryTest {
    private val logic = ReaderEdgeFadeLogic

    @Test fun bothBackgroundsKeepTheFirstAndLastRowsFullyOpaque() {
        for (hasBg in listOf(true, false)) {
            val top = logic.topEdge(true, 24.dp, 80.dp)
            val band = logic.bottomBand(hasBg).value
            val stops = requireNotNull(logic.stops(800f, top.clear.value - 24f, top.fadeBand.value, 72f, band))
            assertEquals(54f, stops.topFadeStart * 800f, 0.001f)
            assertTrue(stops.topFadeEnd * 800f <= top.listPadding.value - 24f + 0.001f)
            assertEquals(728f, stops.bottomFadeEnd * 800f, 0.001f)
            assertTrue(stops.bottomFadeStart * 800f >= 800f - 72f - 12f)
            assertEquals(10f, band, 0f)
        }
    }

    @Test fun measuredToolbarIncludingWaterlineIsFullyClearBeforeFeather() {
        for (actual in listOf(80.dp, 83.dp, 106.dp)) {
            val top = logic.topEdge(true, 24.dp, actual)
            assertEquals(actual - 2.dp, top.clear)
            assertEquals(top.clear + 12.dp, top.listPadding)
            assertEquals(10.dp, top.fadeBand)
        }
    }

    @Test fun hiddenBarIgnoresStaleMeasurementAndStatusIsCountedOnce() {
        val top = logic.topEdge(false, 29.dp, 97.dp)
        val stops = requireNotNull(logic.stops(500f, top.clear.value - 29f, top.fadeBand.value, 65f, logic.bottomBand(true).value))
        assertEquals(0f, stops.topFadeStart, 0f)
        assertEquals(10f / 500f, stops.topFadeEnd, 0f)
    }

    @Test fun maskTracksActualDockTranslationIncludingNavWithoutDoubleCountingSettledIme() {
        assertEquals(84f, logic.bottomClearPx(84, 0, 500), 0f)
        assertEquals(424f, logic.bottomClearPx(424, 0, 500), 0f)
        assertEquals(285f, logic.bottomClearPx(84, 201, 500), 0f)
        assertEquals(584f, logic.bottomClearPx(84, 650, 500), 0f)
        // 浮钮没有通向遮罩的额外高度参数。键盘收起时只剩底槽和导航栏。
        assertEquals(84f, logic.bottomClearPx(84, 0, 0), 0f)
    }

    @Test fun shortViewportCompressesBothBandsWithoutUnmaskingToolbarOrDock() {
        for (height in listOf(89f, 96f, 117f, 118f)) {
            val s = requireNotNull(logic.stops(height, 24f, 12f, 64f, 18f))
            assertEquals(24f / height, s.topFadeStart, 0f)
            assertEquals((height - 64f) / height, s.bottomFadeEnd, 0f)
            assertTrue(s.topFadeStart < s.topFadeEnd && s.topFadeEnd < s.bottomFadeStart && s.bottomFadeStart < s.bottomFadeEnd)
        }
    }

    @Test fun noDrawableIntervalOrNonFiniteGeometryCannotBuildABrush() {
        for (height in listOf(0f, 88f, -1f, Float.NaN, Float.POSITIVE_INFINITY)) {
            assertNull(logic.stops(height, 24f, 12f, 64f, 18f))
        }
        assertNull(logic.stops(600f, Float.NaN, 12f, 64f, 18f))
        assertNull(logic.stops(600f, 24f, 0f, 64f, 18f))
    }

    @Test fun dynamicDockAndStatusInsetsStillFitAtPhonePixelDensity() {
        val scale = 600f / 160f
        val viewport = 3200f - 29f * scale
        val top = logic.topEdge(true, 29.dp, 85.dp)
        val topInset = (top.clear.value - 29f) * scale
        for (hasBg in listOf(false, true)) for (bottom in listOf(248, 453, 1728)) {
            val band = logic.bottomBand(hasBg).value * scale
            val stops = requireNotNull(logic.stops(viewport, topInset, top.fadeBand.value * scale, bottom.toFloat(), band))
            assertEquals(83f * scale, 29f * scale + stops.topFadeStart * viewport, 0.01f)
            assertEquals(3200f - bottom, 29f * scale + stops.bottomFadeEnd * viewport, 0.01f)
            assertEquals(band, (stops.bottomFadeEnd - stops.bottomFadeStart) * viewport, 0.01f)
        }
    }

    @Test fun firstMeasureMatchesTheCompactBarWithAndWithoutArtwork() {
        val status = 29.dp
        val initial = logic.topEdge(true, status, 0.dp)
        assertEquals(logic.topEdge(true, status, status + 48.dp), initial)
        assertEquals(75.dp, initial.clear)
        assertEquals(87.dp, initial.listPadding)
        assertEquals(10.dp, initial.fadeBand)
        for (art in listOf(true, false)) assertEquals(initial.fadeBand, logic.bottomBand(art))
    }
}
