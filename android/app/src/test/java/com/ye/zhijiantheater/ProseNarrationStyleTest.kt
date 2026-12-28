package com.ye.zhijiantheater

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.ui.components.*
import org.junit.Assert.*
import org.junit.Test

class ProseNarrationStyleTest {
    private val logic = ProseNarrationStyleLogic
    private val style = ProseStyle(16f, FontFamily.Serif, true, true, 1.78f, 11f, false, bubbleNarrationBar = true)
    private fun block(dialogue: Boolean = false, rail: Boolean = false, kind: ProseParagraphKind = ProseParagraphKind.PROSE) =
        RenderedProseBlock(ProseParagraph("文", !dialogue, dialogue, kind), AnnotatedString("文"), rail)

    @Test fun washAndGlowStayLightEvenDuringStreamingAndFocus() {
        for (motion in listOf(false, true)) for (focus in listOf(0f, 0.5f, 1f)) for (boost in listOf(0f, 1f)) {
            assertTrue(logic.washAlpha(motion, focus, boost) in 0f..0.08f)
            assertTrue(logic.glowAlpha(motion, focus, boost) in 0f..0.12f)
        }
    }

    @Test fun guideIsSlimAndHasNoPermanentGlowWhenMotionIsOff() {
        assertTrue(logic.barWidth(false) in 1.dp..2.dp)
        assertEquals(0f, logic.glowAlpha(false, 1f, 1f), 0f)
        for (book in listOf(false, true)) {
            val low = logic.barAlpha(book, true, 0f, 0f)
            val high = logic.barAlpha(book, true, 1f, 1f)
            assertTrue(low > 0.2f && low < high && high <= 0.7f)
        }
    }

    @Test fun alternatingDialogueAndActionsHaveTheSameExtraSpaceInBothDirections() {
        val dialogue = listOf(block(dialogue = true), block(rail = true))
        val narration = listOf(block(), block(kind = ProseParagraphKind.QUOTE_CARD), block(kind = ProseParagraphKind.THOUGHT))
        for (d in dialogue) for (n in narration) {
            assertTrue(logic.gap(style, d, n) > style.dialogueGap)
            assertEquals(logic.gap(style, d, n), logic.gap(style, n, d), 0f)
            assertEquals(style.dialogueGap, logic.gap(style, d, d), 0f)
            assertEquals(style.narrationGap, logic.gap(style, n, n), 0f)
        }
    }

    @Test fun dialogueRespectsReaderLineHeightInsteadOfResettingIt() {
        for (factor in listOf(1.5f, 1.78f, 2.15f)) {
            val p = style.copy(lineHeightMultiplier = factor)
            assertEquals((p.fontSizeSp + 0.5f) * factor, logic.dialogueHeight(p.fontSizeSp, p.lineHeight), 0.001f)
        }
    }

    @Test fun bookModeAndSceneDividersKeepExistingRhythm() {
        val book = style.copy(isBookMode = true)
        assertEquals(book.dialogueGap, logic.gap(book, block(), block(dialogue = true)), 0f)
        assertEquals(style.dialogueGap, logic.gap(style, block(dialogue = true), block(kind = ProseParagraphKind.DIVIDER)), 0f)
    }

    @Test fun isolatedBlockquoteDoesNotRestoreAnOpaqueNestedCardInABubble() {
        val quote = block(kind = ProseParagraphKind.QUOTE_CARD)
        val dominant = isQuoteNarrationDominant(listOf(quote.para, block(dialogue = true).para, block(dialogue = true).para))
        assertFalse(dominant)
        assertFalse(shouldUseNarrationBar(quote.para, dominant, style.bubbleNarrationBar))
        assertTrue(logic.insetCardAlpha(style.bubbleNarrationBar) in 0f..0.10f)
        assertEquals(0.46f, logic.insetCardAlpha(false), 0f)
    }
}
