package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.ColophonBuilder
import com.ye.zhijiantheater.data.model.SessionHealth
import com.ye.zhijiantheater.data.model.StoryMoment
import com.ye.zhijiantheater.data.model.StoryRecap
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TurnMessageKind
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.ui.BookInteractionLogic
import com.ye.zhijiantheater.ui.DirectorNoteComposer
import com.ye.zhijiantheater.ui.M2ExperienceLogic
import com.ye.zhijiantheater.ui.TurnEditEligibility
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TurnMessageClassificationConsistencyTest {
    private val user = TheaterMessage("user", "user", "你还等我吗？")
    private val story = TheaterMessage("story", text = "她说：“我等你一起回家。”")
    private val receipts = listOf(
        TheaterMessage("raw", text = "已存档至 **`v36`**（Stage 7）\n- 最新停点：她站在门口。"),
        TheaterMessage("summary", text = "她停在门口。", saveSummary = "在门口等候"),
        TheaterMessage("updated", text = "已更新存档"),
        TheaterMessage("synced", text = "已同步存档，记忆已更新。"),
        TheaterMessage("save", text = "操作成功", kind = "save", isOoc = true),
    )
    private val notes = listOf(
        TheaterMessage("full", text = "（（存档））"),
        TheaterMessage("half", text = "((导演：\n等一下))"),
        TheaterMessage("prefix", text = "【OOC 支招】先问候她。"),
        TheaterMessage("flag", text = "场外备注", isOoc = true),
    )
    private val nonStory = receipts + notes

    private fun returnLine(book: TheaterResponse) = M2ExperienceLogic.buildReturnRecap(
        book, lastExitMs = 1L, nowMs = 1L + M2ExperienceLogic.RETURN_RECAP_THRESHOLD_MS,
    )?.lastLine

    @Test fun receiptsStayVisibleAndPlayerCommandsNeverClaimSuccess() {
        for (receipt in receipts) {
            assertEquals(receipt.id, TurnMessageKind.ARCHIVE, TurnMessageKindLogic.classify(receipt))
            assertTrue(receipt.id, TurnMessageKindLogic.visible(receipt, showOoc = false))
            val command = receipt.copy(role = "user")
            assertEquals(receipt.id, TurnMessageKind.OOC, TurnMessageKindLogic.classify(command))
            assertFalse(receipt.id, TurnMessageKindLogic.visible(command, showOoc = false))
        }
        for (note in notes) {
            assertEquals(note.id, TurnMessageKind.OOC, TurnMessageKindLogic.classify(note))
            assertFalse(note.id, TurnMessageKindLogic.visible(note, showOoc = false))
            assertTrue(note.id, TurnMessageKindLogic.visible(note, showOoc = true))
        }
    }

    @Test fun sealedVolumeAndNextChapterUseTheLastStory() {
        for (tail in nonStory) {
            val book = TheaterResponse(messages = listOf(user, story, tail))
            assertEquals(tail.id, story.text, ColophonBuilder.lastStoryTurn(book))
            assertEquals(tail.id, "我等你一起回家。", ColophonBuilder.highlightQuote(book))
        }
    }

    @Test fun onlyAssistantStoryTurnsCountWithoutHealth() {
        for (tail in nonStory) {
            val book = TheaterResponse(messages = listOf(user, story, tail))
            assertEquals(tail.id, 1, TurnMessageKindLogic.countStoryTurns(book.messages))
            assertEquals(tail.id, 1, ColophonBuilder.build(book, "", null).turns)
        }
        val book = TheaterResponse(messages = listOf(user, story) + nonStory, health = SessionHealth(turns = 37))
        assertEquals(37, ColophonBuilder.build(book, "", null).turns)
    }

    @Test fun returnRecapSkipsEveryKindOfNonStoryTail() {
        for (tail in nonStory) {
            assertEquals(tail.id, story.text, returnLine(TheaterResponse(messages = listOf(user, story, tail))))
        }
    }

    @Test fun localBranchesRequireWritableStoryMessages() {
        for (message in nonStory) {
            assertFalse(message.id, BookInteractionLogic.canLocalBranch(true, "local", message))
        }
        assertTrue(BookInteractionLogic.canLocalBranch(true, "local", user))
        assertFalse(BookInteractionLogic.canLocalBranch(false, "local", story))
        assertFalse(BookInteractionLogic.canLocalBranch(true, "app", story))
        assertFalse(BookInteractionLogic.canLocalBranch(true, "local", story.copy(kind = BookInteractionLogic.RECAP_MSG_KIND)))
    }

    @Test fun automaticSceneAndPreviousContextBothSkipNonStoryMessages() {
        for (message in nonStory) {
            val messages = listOf(user, message.copy(id = "before"), story, message)
            val scene = ScenePromptLogic.resolveTargetMessage(messages, emptyList(), null)
            assertEquals(message.id, story.id, scene.effectiveMsgId)
            assertEquals(message.id, story.text, scene.targetText)
            assertEquals(message.id, user.text, scene.prevText)
        }
    }

    @Test fun emptyStoryHistoryFallsBackToSavedRecapAndSceneMoment() {
        val book = TheaterResponse(messages = nonStory, recap = StoryRecap(text = "上回结尾"))
        assertEquals("", ColophonBuilder.lastStoryTurn(book))
        assertEquals("", ColophonBuilder.highlightQuote(book))
        assertEquals(0, TurnMessageKindLogic.countStoryTurns(book.messages))
        assertEquals(0, ColophonBuilder.build(book, "", null).turns)
        assertEquals("上回结尾", returnLine(book))
        val scene = ScenePromptLogic.resolveTargetMessage(book.messages, emptyList(), StoryMoment(stopPoint = "雨夜"))
        assertEquals("__recap__", scene.effectiveMsgId)
        assertEquals("雨夜", scene.targetText)
        assertEquals("", scene.prevText)
    }

    @Test fun archiveReferencesAndQuestionsRemainStoryAcrossConsumers() {
        for (text in listOf("“已存档至 v36。”", "她说存档已更新。", "存档完成了吗？", "已存档至 v5 吗？", "存档失败")) {
            val line = story.copy(text = text)
            val book = TheaterResponse(messages = listOf(user, line))
            assertEquals(text, TurnMessageKind.STORY, TurnMessageKindLogic.classify(line))
            assertEquals(text, 1, TurnMessageKindLogic.countStoryTurns(book.messages))
            assertEquals(text, 1, ColophonBuilder.build(book, "", null).turns)
            assertEquals(text, ColophonBuilder.lastStoryTurn(book))
            assertEquals(text.removeSurrounding("“", "”"), ColophonBuilder.highlightQuote(book))
            assertEquals(text, returnLine(book))
            assertTrue(text, BookInteractionLogic.canLocalBranch(true, "local", line))
            val scene = ScenePromptLogic.resolveTargetMessage(book.messages, emptyList(), null)
            assertEquals(text, scene.targetText)
            assertEquals(user.text, scene.prevText)
        }
    }

    @Test fun firstLineDeterminesWhetherAnArchivePrefixIsAQuestion() {
        assertEquals(TurnMessageKind.STORY, TurnMessageKindLogic.classifyText("已存档至 v5 吗?  \n她点头。"))
        assertEquals(TurnMessageKind.STORY, TurnMessageKindLogic.classifyText("已更新存档 吗？\r她摇头。"))
        assertEquals(TurnMessageKind.STORY, TurnMessageKindLogic.classifyText("她点头。\n已更新存档"))
        assertEquals(TurnMessageKind.ARCHIVE, TurnMessageKindLogic.classifyText("已同步存档。\n她怎么说？"))
    }

    @Test fun receiptDecorationMustBeOnTheSameLineAsThePrefix() {
        assertEquals(TurnMessageKind.STORY, TurnMessageKindLogic.classifyText("***\n已更新存档"))
        assertEquals(TurnMessageKind.ARCHIVE, TurnMessageKindLogic.classifyText("✓ **已更新存档**\r\n她在哪里？"))
    }

    @Test fun twoStoryRepliesSurviveAnInterleavedReceiptAndATrailingCommand() {
        val earlier = TheaterMessage("earlier", text = "雨还没停。")
        val command = TheaterMessage("command", "user", "（（存档））")
        val messages = listOf(earlier, receipts.first(), user, command, story, command.copy(id = "tail"))
        assertEquals(2, TurnMessageKindLogic.countStoryTurns(messages))
        val book = TheaterResponse(messages = messages + TheaterMessage("empty", text = " \n "))
        assertEquals(story.text, ColophonBuilder.lastStoryTurn(book))
        assertEquals(story.text, returnLine(book))
        val scene = ScenePromptLogic.resolveTargetMessage(book.messages, emptyList(), null)
        assertEquals(story.text, scene.targetText)
        assertEquals(user.text, scene.prevText)
    }

    @Test fun onlyMatchedOuterDoubleParenthesesSuppressDirectorNotes() {
        for (text in listOf("  ((导演：\n等一下)) ", "\n（（导演：\n等一下））\t")) {
            assertTrue(text, TurnMessageKindLogic.isDoubleParenOoc(text))
            assertTrue(text, DirectorNoteComposer.isOoc(text))
            assertTrue(text, DirectorNoteComposer.compose(text, emptyList(), "下雨").isEmpty())
            assertEquals("导演：\n等一下", TurnMessageKindLogic.oocBody(text))
            assertEquals(TurnMessageKind.OOC, TurnMessageKindLogic.classifyText(text))
        }
        for (text in listOf("正文（提醒）", "（提醒）", "（（存档))", "（（未闭合", "（（提醒））正文")) {
            assertFalse(text, TurnMessageKindLogic.isDoubleParenOoc(text))
            assertFalse(text, DirectorNoteComposer.isOoc(text))
            assertEquals(text, TurnMessageKindLogic.oocBody(text))
            assertEquals(TurnMessageKind.STORY, TurnMessageKindLogic.classifyText(text))
        }
    }

    @Test fun gatewayEditTargetSkipsTrailingReceiptsAndNotes() {
        for (tail in nonStory) {
            val book = TheaterResponse(activeSessionId = "s", messages = listOf(user, story, tail))
            assertEquals(tail.id, story, TurnEditEligibility.lastAssistant(book))
        }
    }
}
