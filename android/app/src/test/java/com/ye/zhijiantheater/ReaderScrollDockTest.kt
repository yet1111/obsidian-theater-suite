package com.ye.zhijiantheater

import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.ui.screens.reader.ReaderBottomMode
import com.ye.zhijiantheater.ui.screens.reader.ReaderEdgeFadeLogic
import com.ye.zhijiantheater.ui.screens.reader.ReaderScrollLogic
import com.ye.zhijiantheater.ui.screens.reader.ReaderStreamArrival
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class ReaderScrollDockTest {
    @Test fun imeSettingsAndDirectorPanelSuppressJumpWhileNormalReadingStillAllowsIt() {
        for (mode in ReaderBottomMode.entries) {
            assertFalse(ReaderScrollLogic.allowBottomButton(mode, false, imeVisible = true))
            assertFalse(ReaderScrollLogic.allowBottomButton(mode, true))
            assertEquals(mode != ReaderBottomMode.SETTINGS, ReaderScrollLogic.allowBottomButton(mode, false))
        }
    }

    @Test fun floatingScrollBottomReservesZeroExtraViewportHeight() {
        for (height in listOf(64, 94, 180)) {
            val clear = ReaderEdgeFadeLogic.bottomClearPx(height, 0, 500)
            assertEquals(height.toFloat(), clear, 0f)
            val s = requireNotNull(ReaderEdgeFadeLogic.stops(800f, 54f, 10f, clear, ReaderEdgeFadeLogic.bottomBand(true).value))
            assertEquals((800 - height).toFloat(), s.bottomFadeEnd * 800f, 0.01f)
            assertEquals(10f, (s.bottomFadeEnd - s.bottomFadeStart) * 800f, 0.01f)
        }
    }

    @Test fun tinyWindowDropsTheButtonInsteadOfTakingTheLastReadableLine() {
        assertNull(ReaderScrollLogic.jumpDock(88.dp))
        assertNull(ReaderScrollLogic.jumpDock(0.dp))
        assertNull(ReaderScrollLogic.jumpDock(147.dp))
        assertNotNull(ReaderScrollLogic.jumpDock(148.dp))
    }

    @Test fun overlayKeepsTheTouchTargetAboveTheMeasuredDock() {
        val dock = requireNotNull(ReaderScrollLogic.jumpDock(600.dp))
        assertEquals(44.dp, dock.touchHeight)
        assertEquals(8.dp, dock.gap)
    }

    @Test fun pendingStreamStatusAndOldTextAreNotNewMessages() {
        val start = StreamingLiveState(active = true, projectId = "p", sessionId = "s", taskId = "t")
        val waiting = start.copy(status = "正在生成", lastSeq = 4)
        val first = waiting.copy(text = "来了")
        val before = ReaderStreamArrival("p", "s", start)
        assertFalse(before.hasNewContent(waiting))
        assertTrue(before.hasNewContent(first))
        val detachedAgain = ReaderStreamArrival("p", "s", first)
        assertFalse(detachedAgain.hasNewContent(first.copy(status = "正在保存", lastSeq = 8)))
        assertTrue(detachedAgain.hasNewContent(first.copy(text = "来了。")))
        assertTrue(detachedAgain.hasNewContent(first.copy(text = "到啦", replaceVersion = 1)))
    }

    @Test fun detachedStreamHintRequiresAnActiveTurnInTheSameBookAndSession() {
        val arrival = ReaderStreamArrival("p", "s", StreamingLiveState())
        val live = StreamingLiveState(active = true, projectId = "p", sessionId = "s", taskId = "t", text = "新台词")
        assertFalse(arrival.hasNewContent(live.copy(active = false)))
        assertFalse(arrival.hasNewContent(live.copy(projectId = "other")))
        assertFalse(arrival.hasNewContent(live.copy(sessionId = "other")))
        assertTrue(arrival.hasNewContent(live))
    }

    @Test fun closingPanelsNeverShowTheJumpAtAnIntermediateHeight() = runTest {
        val placements = flow {
            emit(ReaderScrollLogic.jumpDock(800.dp, 88.dp))
            delay(100)
            repeat(5) {
                emit(null)
                delay(20)
                // 模式先变，收起动画和底槽测量随后逐帧追上。
                for (height in listOf(428, 410, 340, 220, 130, 94, 88)) {
                    emit(ReaderScrollLogic.jumpDock(800.dp, height.dp))
                    delay(16)
                }
                delay(100)
            }
        }
        val bottoms = ReaderScrollLogic.settledJumpDocks(placements).toList().map { it?.bottomPadding }
        assertEquals(listOf(96.dp) + List(5) { listOf(null, 96.dp) }.flatten(), bottoms)
    }
}
