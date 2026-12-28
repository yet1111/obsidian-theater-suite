package com.ye.zhijiantheater

import com.ye.zhijiantheater.ui.screens.reader.ReaderDockCompensation
import com.ye.zhijiantheater.ui.screens.reader.ReaderImeLiftLogic
import org.junit.Assert.assertEquals
import org.junit.Test

class ReaderImeLiftCompensationTest {
    private val dock = ReaderDockCompensation()
    private var position = 3000f

    private fun change(from: Int, to: Int, follow: Boolean, gap: Float = 0f, available: Float = Float.MAX_VALUE) {
        dock.enqueue(ReaderImeLiftLogic.dockHeightScrollDeltaPx(from, to, gap, false, false, follow), to)
        dock.drain { request ->
            request.coerceAtMost(available).also { position += it }
        }
    }

    @Test fun fiveSettingsCyclesInDetachedHistoryStayAtTheSamePixel() {
        repeat(5) {
            change(248, 453, false)
            change(453, 248, false)
            assertEquals(3000f, position, 0f)
        }
    }

    @Test fun fiveNestedTypographyCyclesAt340DpAnd600DpiNeverMoveHistory() {
        val panel = 340 * 600 / 160
        repeat(5) {
            change(248, 453, false)
            change(453, 453 + panel, false)
            change(453 + panel, 453, false)
            assertEquals(3000f, position, 0f)
            change(453, 248, false)
            assertEquals(3000f, position, 0f)
        }
    }

    @Test fun attachedCloseOnlyReturnsConsumedPixelsEvenWithSlackAndClamping() {
        repeat(5) {
            change(248, 453, true, gap = 24f, available = 165f)
            assertEquals(3165f, position, 0f)
            change(453, 248, true)
            assertEquals(3000f, position, 0f)
        }
    }

    @Test fun dragOrNewSessionDiscardsTheReturnAndUnflushedWork() {
        change(248, 453, true)
        dock.enqueue(60f, 513)
        dock.clear()
        change(513, 248, false)
        assertEquals(3205f, position, 0f)
        val other = ReaderDockCompensation()
        other.enqueue(-205f, 248)
        other.drain { error("A new session cannot inherit the old panel offset") }
    }

    @Test fun rapidReversalConsumesPendingBeforeReturningAnything() {
        dock.enqueue(205f, 453)
        dock.enqueue(-205f, 248)
        dock.drain { error("No movement after cancelling an unflushed expansion") }
        change(248, 453, true, available = 127.5f)
        change(453, 413, false)
        assertEquals(3087.5f, position, 0f)
        change(413, 248, false)
        assertEquals(3000f, position, 0f)
    }

    @Test fun toolbarAndDirectorPanelReturnTheirActualLiftsWhenFollowEnds() {
        change(248, 1133, true)
        assertEquals(3885f, position, 0f)
        change(1133, 248, false)
        change(248, 402, true)
        change(402, 248, false)
        assertEquals(3000f, position, 0f)
    }

    @Test fun layoutAlreadyAtBottomDoesNotRetractTwiceOrLeaveCredit() {
        change(248, 453, true)
        position -= 205f
        dock.enqueue(-205f, 248)
        dock.drain(alreadyClamped = true) { error("Layout already removed the padding") }
        change(248, 453, false)
        change(453, 248, false)
        assertEquals(3000f, position, 0f)
    }

    @Test fun attachedNestedSettingsReturnExactlyAfterConsumingTheInitialGap() {
        repeat(5) {
            change(248, 453, true, gap = 24f)
            assertEquals(3181f, position, 0f)
            change(453, 1728, true)
            change(1728, 453, true)
            assertEquals(3181f, position, 0f)
            change(453, 248, true)
            assertEquals(3000f, position, 0f)
        }
    }
}
