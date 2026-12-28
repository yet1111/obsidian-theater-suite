package com.ye.zhijiantheater

import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.ui.screens.reader.ReaderEdgeFadeLogic
import com.ye.zhijiantheater.ui.screens.reader.ReaderScrollLogic
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ReaderViewportEdgeAndNavTest {
    @Test
    fun visibleBarAndDockLeaveBothEndsOfTheListInTheOpaqueRegion() {
        val top = ReaderEdgeFadeLogic.topEdge(topVisible = true, statusBarTop = 24.dp, measuredTop = 80.dp)
        val dock = 72f
        val height = 512f
        val stops = requireNotNull(ReaderEdgeFadeLogic.stops(height, top.clear.value, top.fadeBand.value, dock, 10f))

        assertEquals(ReaderEdgeFadeLogic.Stops(78f / height, 88f / height, 430f / height, 440f / height), stops)
        val positions = listOf(0f, stops.topFadeStart, stops.topFadeEnd, stops.bottomFadeStart, stops.bottomFadeEnd, 1f)
        assertTrue(positions.zipWithNext().all { (left, right) -> left < right })
        assertEquals(90.dp, top.listPadding)
        assertTrue(top.listPadding.value / height >= stops.topFadeEnd)
        assertTrue((height - dock - 24f - 10f) / height < stops.bottomFadeStart)
    }

    @Test
    fun immersiveModeClearsOnlyTheStatusBarEvenWithAPreviousBarMeasurement() {
        val top = ReaderEdgeFadeLogic.topEdge(topVisible = false, statusBarTop = 24.dp, measuredTop = 80.dp)
        val stops = requireNotNull(ReaderEdgeFadeLogic.stops(256f, top.clear.value, top.fadeBand.value, 64f, 10f))
        assertEquals(24f / 256f, stops.topFadeStart, 0f)
        assertEquals(34f / 256f, stops.topFadeEnd, 0f)
        assertTrue(top.listPadding.value / 256f >= stops.topFadeEnd)
    }

    @Test
    fun keyboardLiftMovesOnlyTheBottomFadeByTheSameNumberOfPixels() {
        fun stops(lift: Float) = requireNotNull(ReaderEdgeFadeLogic.stops(512f, 24f, 12f, 64f + lift, 18f))
        val before = stops(0f)
        val during = stops(128f)
        assertEquals(before.topFadeStart, during.topFadeStart, 0f)
        assertEquals(before.topFadeEnd, during.topFadeEnd, 0f)
        assertEquals(128f / 512f, before.bottomFadeStart - during.bottomFadeStart, 0f)
        assertEquals(128f / 512f, before.bottomFadeEnd - during.bottomFadeEnd, 0f)
    }

    @Test
    fun onlyFullyCoveredViewportsLackAnOpaqueInterval() {
        for (height in listOf(0f, 1f, 87f, 88f)) {
            assertNull(ReaderEdgeFadeLogic.stops(height, 24f, 12f, 64f, 18f))
        }
        for (height in listOf(117f, 118f, 119f)) {
            val stops = requireNotNull(ReaderEdgeFadeLogic.stops(height, 24f, 12f, 64f, 18f))
            assertTrue(stops.topFadeEnd < stops.bottomFadeStart)
        }
    }

    private fun showButton(distance: Int, detachedStream: Boolean = false, canScrollForward: Boolean = true) =
        ReaderScrollLogic.shouldShowScrollBottomButton(canScrollForward, distance, 140, detachedStream, 48)

    @Test
    fun bottomOverridesDistanceAndIdleOrAttachedStreamingUsesTheHigherThreshold() {
        assertFalse(showButton(0, canScrollForward = false))
        assertFalse(showButton(Int.MAX_VALUE, detachedStream = true, canScrollForward = false))
        assertFalse(showButton(0))
        assertFalse(showButton(48))
        assertFalse(showButton(139))
        assertTrue(showButton(140))
        assertTrue(showButton(Int.MAX_VALUE))
    }

    @Test
    fun detachedStreamingUsesTheLowerThresholdInclusively() {
        assertFalse(showButton(47, detachedStream = true))
        assertTrue(showButton(48, detachedStream = true))
        assertTrue(showButton(Int.MAX_VALUE, detachedStream = true))
    }

    @Test fun navigationInsetMovesOnlyTheCornerButtonAndTheActualDockBoundary() {
        for (nav in listOf(0, 24, 48)) {
            val measured = 64 + nav
            val dock = requireNotNull(ReaderScrollLogic.jumpDock(800.dp, measured.dp))
            val clear = ReaderEdgeFadeLogic.bottomClearPx(measured, 0, 500)
            assertEquals(12.dp, dock.endPadding)
            assertEquals((72 + nav).dp, dock.bottomPadding)
            assertEquals(clear.dp + 8.dp, dock.bottomPadding)
            val stops = requireNotNull(ReaderEdgeFadeLogic.stops(800f, 46f, 10f, clear, 10f))
            assertEquals(800f - measured, stops.bottomFadeEnd * 800f, 0.001f)
            assertEquals(790f - measured, stops.bottomFadeStart * 800f, 0.001f)
        }
    }
}
