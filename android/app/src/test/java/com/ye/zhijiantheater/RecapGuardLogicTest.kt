package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.RecapGuardLogic
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RecapGuardLogicTest {
    @Test
    fun freshStartVersionAcceptsNumericAndStringZeroOnly() {
        assertTrue(RecapGuardLogic.isFreshStartVersion(0))
        assertTrue(RecapGuardLogic.isFreshStartVersion(" 0 "))
        assertFalse(RecapGuardLogic.isFreshStartVersion(null))
        assertFalse(RecapGuardLogic.isFreshStartVersion(1))
        assertFalse(RecapGuardLogic.isFreshStartVersion("v0"))
    }

    @Test
    fun openingCommandRequiresTheWholeTrimmedMessage() {
        assertTrue(RecapGuardLogic.isOpeningCommandText(" 开始！ "))
        assertTrue(RecapGuardLogic.isOpeningCommandText("开场五"))
        assertTrue(RecapGuardLogic.isOpeningCommandText("许曼青开场"))
        for (text in listOf("默认开场", "初见", "备用开场", "开场1", "开场5？", "开场二！?", "一二三四五六开场")) {
            assertTrue(text, RecapGuardLogic.isOpeningCommandText(text))
        }
        for (text in listOf("", "开场", "开场0", "开场6", "一二三四五六七开场", "开场一。接下去", "开始了。")) {
            assertFalse(text, RecapGuardLogic.isOpeningCommandText(text))
        }
        assertFalse(RecapGuardLogic.isOpeningCommandText("开始吧"))
        assertFalse(RecapGuardLogic.isOpeningCommandText("请开始"))
        assertFalse(RecapGuardLogic.isOpeningCommandText("开场六"))
        assertFalse(RecapGuardLogic.isOpeningCommandText("开场五，继续"))
    }

    @Test
    fun recapInjectionKeepsLegacyNullVersionsButBlocksFreshAndOpeningTurns() {
        fun allow(
            recapSnapshot: String? = "上回停点",
            recapVersion: Any? = null,
            projectVersion: Any? = null,
            stateVersion: Any? = null,
            firstStoryMessage: String? = "推开门",
        ) = RecapGuardLogic.shouldInjectRecap(
            recapSnapshot, recapVersion, projectVersion, stateVersion, firstStoryMessage,
        )
        assertTrue(allow())
        assertFalse(allow(projectVersion = 0))
        assertFalse(allow(recapVersion = "0"))
        assertFalse(allow(stateVersion = 0))
        assertFalse(allow(firstStoryMessage = "开始"))
        assertFalse(allow(recapSnapshot = "  "))
    }
}
