package com.ye.zhijiantheater.ui.components

import androidx.compose.ui.unit.dp

internal object ProseNarrationStyleLogic {
    fun insetCardAlpha(bubble: Boolean): Float = if (bubble) 0.08f else 0.46f

    fun barWidth(book: Boolean) = if (book) 1.5.dp else 1.8.dp

    fun barAlpha(book: Boolean, motion: Boolean, focus: Float, boost: Float): Float {
        val base = ProseMotionLogic.quoteBarAlpha(book, motion, focus, boost)
        return base * 0.74f
    }

    fun washAlpha(motion: Boolean, focus: Float, boost: Float): Float =
        ProseMotionLogic.quoteWashAlpha(motion, focus, boost) * 0.20f

    fun glowAlpha(motion: Boolean, focus: Float, boost: Float): Float =
        ProseMotionLogic.quoteSideGlowAlpha(motion, focus, boost) * 0.30f

    fun dialogueHeight(fontSize: Float, lineHeight: Float): Float = (fontSize + 0.5f) * (lineHeight / fontSize)

    fun gap(style: ProseStyle, before: RenderedProseBlock, after: RenderedProseBlock): Float {
        val prev = before.isDialogueRail || before.para.isDialogue
        val next = after.isDialogueRail || after.para.isDialogue
        if (!prev && !next) return style.narrationGap
        val divider = before.para.kind == ProseParagraphKind.DIVIDER || after.para.kind == ProseParagraphKind.DIVIDER
        return if (prev != next && !style.isBookMode && !divider) style.dialogueGap + 2f else style.dialogueGap
    }
}
