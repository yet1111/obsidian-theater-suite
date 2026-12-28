package com.ye.zhijiantheater

import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TurnMessageKind
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.ui.*
import com.ye.zhijiantheater.ui.screens.reader.*
import com.ye.zhijiantheater.ui.theme.BubbleStyle
import com.ye.zhijiantheater.ui.theme.TheaterAtmosphere
import com.ye.zhijiantheater.ui.theme.buildTheaterPalette
import org.junit.Assert.*
import org.junit.Test

class ReaderArchivePresentationTest {
    private val raw = "已存档至 **`v36`**（Stage 7 · 落地），已更新并回读核验 " +
        "[剧情记录.md](file:///Users/test/有 空格/剧情记录.md) 与 [关系.json](file:///Users/test/关系.json)\n" +
        "- **最新停点**：她停在门外。\n- 更新摘要：约好明天再来。"
    private val receipt = TheaterMessage("r", text = raw, time = "01:33")

    @Test fun receiptBeatsOocAndLegacyMetadataStillClassifies() {
        for (msg in listOf(receipt, TheaterMessage(kind = "save", isOoc = true), TheaterMessage(saveSummary = "停点"),
            TheaterMessage(text = "已存档 · v7"), TheaterMessage(text = "✓ 存档已更新，文件已同步"),
            TheaterMessage(text = "存档完成。"), TheaterMessage(text = "  **已存档至 v2**"))) {
            assertEquals(msg.text, TurnMessageKind.ARCHIVE, TurnMessageKindLogic.classify(msg))
        }
    }

    @Test fun oocIsCompactAndNeverBecomesASuccessNotice() {
        for (text in listOf("((存档))", "((存档完成))", "【OOC 支招】看这里", "OOC：继续")) {
            assertEquals(TurnMessageKind.OOC, TurnMessageKindLogic.classify(TheaterMessage(text = text)))
        }
        assertEquals(TurnMessageKind.OOC, TurnMessageKindLogic.classify(TheaterMessage(text = "备注", isOoc = true)))
        assertEquals("存档", TurnMessageKindLogic.oocBody(" ((存档)) "))
        assertEquals("第一行\n第二行", TurnMessageKindLogic.oocBody("((第一行\n第二行))"))
        assertEquals("正文（提醒）", TurnMessageKindLogic.oocBody("正文（提醒）"))
    }

    @Test fun ordinaryNarrativeAndQuestionsNeverClaimSuccess() {
        for (text in listOf("“已存档至 v36。”", "存档完成了吗？", "已存档至 v5 吗？", "存档失败", "她说存档已更新。")) {
            assertEquals(text, TurnMessageKind.STORY, TurnMessageKindLogic.classify(TheaterMessage(text = text)))
        }
    }

    @Test fun misdirectedRegenerateCannotRewriteAnythingElse() {
        val story = TheaterMessage("a", text = "小说")
        val th = TheaterResponse(activeSessionId = "s", canSend = true, messages = listOf(story, receipt))
        assertFalse(TurnEditEligibility.canRegenerate(th, receipt))
        assertFalse(TurnEditEligibility.canRegenerate(th, receipt.copy(id = story.id)))
        assertFalse(TurnEditEligibility.canRegenerate(th, story.copy(id = "old")))
        assertTrue(TurnEditEligibility.canRegenerate(th, story))
    }

    @Test fun compactHeaderExtractsVersionStageAndTimeWithSafeFallbacks() {
        assertEquals("✓ 已存档至 v36 · S7   01:33", archiveNotice(receipt).label)
        assertEquals("✓ 已存档", archiveNotice(TheaterMessage(kind = "save")).label)
        assertEquals("✓ 已存档至 v8 · S3", archiveNotice(TheaterMessage(text = "已存档 · v8（S3）")).label)
        assertEquals("✓ 已存档至 v9 · S12", archiveNotice(TheaterMessage(text = "存档完成 V9（第12阶段）")).label)
    }

    @Test fun storyStopAndUpdateComeFirstWithoutFileOrProtocolNoise() {
        val summary = archiveNotice(receipt).summary
        assertTrue(summary, "她停在门外。" in summary && "约好明天再来。" in summary)
        assertFalse(summary, listOf("file:", "Users", "剧情记录.md", ".json", "**", "回读核验").any { it in summary })
        assertEquals(raw, receipt.text)
    }

    @Test fun stripsLocalPathsEvenInStructuredStopAndPlainTextFallback() {
        for (line in listOf(
            "剧情停点：雨停了。 file:///Users/name/Book A/doc.md",
            "雨停了。 /Users/name/Book A/doc.md",
            "雨停了。 /storage/emulated/0/book.json",
            "雨停了。 [日志](file:///private/tmp/(旧版)/doc.md)",
            "雨停了。 C:\\Users\\name\\doc.md",
        )) {
            for (m in listOf(TheaterMessage(kind = "save", text = line), receipt.copy(saveSummary = line))) {
                val summary = archiveNotice(m).summary
                assertTrue(summary, "雨停了" in summary)
                assertFalse(summary, listOf("file:", "/", "\\", ".md", ".json", "name").any { it in summary })
            }
        }
    }

    @Test fun fileOnlyReceiptKeepsTechnicalTextOutOfSummary() {
        val text = "已存档至 v9，已更新 [书.md](file:///Users/me/a.md)"
        val notice = archiveNotice(TheaterMessage(text = text))
        assertEquals("✓ 已存档至 v9", notice.label)
        assertFalse(notice.summary.contains("书.md") || notice.summary.contains("file:"))
    }

    @Test fun settingsAndSubpanelsSuppressJumpWithoutAffectingNormalReader() {
        for (mode in ReaderBottomMode.entries) {
            assertEquals(mode != ReaderBottomMode.SETTINGS, ReaderScrollLogic.allowBottomButton(mode, false))
            assertFalse(ReaderScrollLogic.allowBottomButton(mode, true))
        }
    }

    @Test fun metadataHasReadableContrastAndSeparatorsRemainFaint() {
        val p = buildTheaterPalette(BubbleStyle.CRYSTAL, true, false, atmosphere = TheaterAtmosphere.PURE_DARK)
        assertTrue(p.readerDivider.alpha <= p.hairline.alpha)
        for (ink in listOf(p.readerTimestamp, p.playerTimestamp)) {
            val contrast = (ink.compositeOver(p.surface).luminance() + 0.05f) / (p.surface.luminance() + 0.05f)
            assertTrue("contrast = $contrast", contrast >= 4.5f)
        }
    }

    @Test fun inlineSummaryKeepsStoryAfterLocalFileListAndFormatsClockTime() {
        val text = "已存档至 v36（Stage 7），已更新 [书.md](file:///Users/me/a.md)。剧情停点：下雨了。更新摘要：见面。"
        val notice = archiveNotice(receipt.copy(text = text, time = "2026-12-12 01:33:23"))
        assertEquals("✓ 已存档至 v36 · S7   01:33", notice.label)
        assertTrue("下雨了" in notice.summary && "见面" in notice.summary)
        assertFalse("file:" in notice.summary || "书.md" in notice.summary)
    }

    @Test fun structuredStopDoesNotDiscardNewUpdatesOrExposeTechnicalLists() {
        val notice = archiveNotice(receipt.copy(saveSummary = "她换了车。"))
        assertTrue(notice.summary, "她换了车" in notice.summary && "约好明天再来" in notice.summary)
        assertFalse(notice.summary, "她停在门外" in notice.summary || "file:" in notice.summary)
    }

    @Test fun rawFilenamesAndVerificationAreExcludedFromSameLineAsStop() {
        val text = "已存档至 v36（Stage 7）。剧情停点：关上门。已更新文件：书.md、关系.json，回读核验通过。"
        val summary = archiveNotice(receipt.copy(text = text)).summary
        assertTrue(summary, "关上门" in summary)
        assertFalse(summary, listOf("回读", "书.md", "文件", "关系.json").any { it in summary })
    }

    @Test fun actualDarkBubbleFillsKeepTimestampsReadable() {
        for (hasBg in listOf(false, true)) {
            val p = buildTheaterPalette(BubbleStyle.CRYSTAL, hasBg, false, atmosphere = TheaterAtmosphere.PURE_DARK)
            val layers = listOf(p.readerTimestamp to p.heroBubbleFill, p.playerTimestamp to p.playerBubbleFill)
            for ((ink, fill) in layers) {
                val bg = fill.compositeOver(p.surface)
                val contrast = (ink.compositeOver(bg).luminance() + 0.05f) / (bg.luminance() + 0.05f)
                assertTrue("contrast = $contrast", contrast >= 4.5f)
            }
        }
    }

    @Test fun chineseSlashInSummaryIsPreservedWhileUnixPathsAreStripped() {
        val text = "已存档至 v37（Stage 7）。剧情停点：周六上午/下午约在东门书店见面，顺手整理 /Users/demo/novel/state.json 后回家。"
        val summary = archiveNotice(receipt.copy(text = text)).summary
        assertTrue(summary, "周六上午/下午约在东门书店见面" in summary)
        assertFalse(summary, "/Users/" in summary || "state.json" in summary)
    }

    @Test fun detailsDeduplicateContainedSaveSummary() {
        val full = "已存档至 v36（Stage 7）。剧情停点：她停在门外。"
        assertEquals(full, archiveDetailsText(full, "剧情停点：她停在门外。"))
        assertEquals("$full\n补充记录", archiveDetailsText(full, "补充记录"))
    }
}
