package com.ye.zhijiantheater

import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.ui.components.ReaderChromeTouchSize
import com.ye.zhijiantheater.ui.components.ReaderChromeVisualSize
import com.ye.zhijiantheater.ui.components.topbar.TheaterTopBarState
import com.ye.zhijiantheater.ui.components.topbar.TopBarPresentationLogic
import org.junit.Assert.*
import org.junit.Test

class ReaderTopBarPresentationTest {
    private val stage = "Stage 7 · 落地 · 四扇门三把钥匙"
    private val state = TheaterTopBarState("女主", "", "", stage, "12.12", true, bookTitle = "秋窗 · 苏明玥 剧情记录", turns = 36)

    @Test fun trimOnlyTheTrailingSuffixWithoutChangingTheModel() {
        assertEquals("秋窗 · 苏明玥", TopBarPresentationLogic.copy(state).title)
        assertEquals("秋窗 · 苏明玥 剧情记录", state.bookTitle)
        assertEquals("故事", TopBarPresentationLogic.copy(state.copy(bookTitle = "  故事 · 剧情记录  ")).title)
        assertEquals("剧情记录里的信", TopBarPresentationLogic.copy(state.copy(bookTitle = "剧情记录里的信")).title)
    }

    @Test fun suffixOnlyOrBlankTitleNeverHidesTheIdentity() {
        for (title in listOf("", "  ", "剧情记录")) {
            assertEquals("女主", TopBarPresentationLogic.copy(state.copy(bookTitle = title)).title)
        }
        assertTrue(TopBarPresentationLogic.copy(state.copy(bookTitle = "剧情记录", heroineName = "")).title.isNotBlank())
    }

    @Test fun stageGetsItsOwnLineAndTurnsStayVisibleWithDateFallback() {
        val copy = TopBarPresentationLogic.copy(state)
        assertEquals(stage, copy.subtitle)
        assertEquals("· 第 36 轮", copy.turnLabel)
        assertEquals("12.12", TopBarPresentationLogic.copy(state.copy(stageShort = "")).subtitle)
        assertEquals("", TopBarPresentationLogic.copy(state.copy(turns = null)).turnLabel)
    }

    @Test fun waterlinePreservesAlertHierarchyWithASoftSubPixelEdge() {
        val warm = requireNotNull(TopBarPresentationLogic.waterline("warm"))
        val hot = requireNotNull(TopBarPresentationLogic.waterline("hot"))
        assertEquals(0.8.dp, warm.thickness)
        assertEquals(warm.thickness, hot.thickness)
        assertTrue(warm.opacity in 0.2f..0.45f && hot.opacity > warm.opacity && hot.opacity <= 0.65f)
        assertNull(TopBarPresentationLogic.waterline("hidden"))
    }

    @Test fun centeredWaterlineStaysWithinTheMiddleOfTheTitleEvenAtFullCapacity() {
        for (ratio in listOf(-1f, 0.7f, 0.85f, 1f, 3f)) {
            val span = TopBarPresentationLogic.waterlineFraction(ratio)
            assertTrue(span in 0.60f..0.72f)
        }
        assertEquals(0.60f, TopBarPresentationLogic.waterlineFraction(0.7f), 0.001f)
        assertEquals(0.66f, TopBarPresentationLogic.waterlineFraction(0.85f), 0.001f)
        assertEquals(0.72f, TopBarPresentationLogic.waterlineFraction(1f), 0.001f)
    }

    @Test fun bothOuterCirclesFitTheCompactBarWithoutShrinkingTouchTargets() {
        assertEquals(44.dp, ReaderChromeTouchSize)
        assertEquals(36.dp, ReaderChromeVisualSize)
        assertEquals(48.dp, TopBarPresentationLogic.minHeight)
        assertEquals(4.dp, TopBarPresentationLogic.minHeight - ReaderChromeTouchSize)
    }
}
