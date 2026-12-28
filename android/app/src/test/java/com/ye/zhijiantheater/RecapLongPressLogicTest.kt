package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.ProjectMeta
import com.ye.zhijiantheater.data.model.StoryRecap
import com.ye.zhijiantheater.data.model.StoryMoment
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.ui.BookInteractionLogic
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RecapLongPressLogicTest {
    @Test
    fun recapMessageUsesRecapTextOrStopPointAndMapsSceneTargetToRecapId() {
        val withRecap = TheaterResponse(
            activeSessionId = "app_new",
            recap = StoryRecap(text = "她端着热茶敲开 302 的门。", version = 2, storyDate = "12月10日"),
            moment = StoryMoment(stopPoint = "备用停点"),
        )
        val msg = BookInteractionLogic.recapMessage(withRecap)
        assertNotNull(msg)
        assertEquals(BookInteractionLogic.RECAP_MSG_ID, msg!!.id)
        assertEquals(BookInteractionLogic.RECAP_MSG_KIND, msg.kind)
        assertEquals("她端着热茶敲开 302 的门。", msg.text)
        assertEquals("12月10日", msg.time)
        assertEquals(BookInteractionLogic.RECAP_MSG_ID, BookInteractionLogic.sceneTargetMsgId(msg))

        val stopPointOnly = TheaterResponse(
            activeSessionId = "app_empty",
            recap = null,
            moment = StoryMoment(stopPoint = "客厅餐桌旁"),
        )
        assertEquals("客厅餐桌旁", BookInteractionLogic.recapMessage(stopPointOnly)?.text)
        assertNull(BookInteractionLogic.recapMessage(TheaterResponse(activeSessionId = "app_blank")))
    }

    @Test
    fun recapMessageBlocksLocalBranchMutationsAndResolvesLocalSceneTarget() {
        val recapMsg = TheaterMessage(
            id = BookInteractionLogic.RECAP_MSG_ID,
            role = "assistant",
            text = "砂锅粥冒着热气",
            kind = BookInteractionLogic.RECAP_MSG_KIND,
        )
        assertFalse(BookInteractionLogic.canLocalBranch(true, "local", recapMsg))

        val normalMsg = TheaterMessage(id = "a_1", role = "assistant", text = "正文")
        assertTrue(BookInteractionLogic.canLocalBranch(true, "local", normalMsg))
        assertEquals("a_1", BookInteractionLogic.sceneTargetMsgId(normalMsg))

        val resolved = ScenePromptLogic.resolveTargetMessage(
            messages = emptyList(),
            scenes = emptyList(),
            moment = StoryMoment(lastTurnRaw = "带着伞进 302 吃晚饭"),
            requestedMsgId = BookInteractionLogic.sceneTargetMsgId(recapMsg),
        )
        assertNull(resolved.error)
        assertEquals(BookInteractionLogic.RECAP_MSG_ID, resolved.effectiveMsgId)
        assertEquals("带着伞进 302 吃晚饭", resolved.targetText)
    }

    @Test
    fun recapMessageHidesFreshVersionZeroButKeepsUnknownLegacyVersion() {
        val fresh = TheaterResponse(
            project = ProjectMeta(version = 0),
            moment = StoryMoment(stopPoint = "旧停点"),
        )
        assertNull(BookInteractionLogic.recapMessage(fresh))

        val legacy = TheaterResponse(moment = StoryMoment(stopPoint = "旧停点"))
        assertEquals("旧停点", BookInteractionLogic.recapMessage(legacy)?.text)
        assertNull(BookInteractionLogic.recapMessage(legacy.copy(recap = StoryRecap(version = 0))))
    }
}
