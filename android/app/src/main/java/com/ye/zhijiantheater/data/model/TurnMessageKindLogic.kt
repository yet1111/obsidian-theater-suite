package com.ye.zhijiantheater.data.model

enum class TurnMessageKind { STORY, OOC, ARCHIVE }

object TurnMessageKindLogic {
    private val oocPrefix = Regex("""^(?:【\s*OOC[^】\n]*】|\[\s*OOC[^\]\n]*]|OOC[：:，,\s])""", RegexOption.IGNORE_CASE)
    private val receiptPrefix = Regex(
        """^[✓✔✅\t\p{Zs}*#\x60]*(?:已存档(?:至|到)?|存档已更新|存档完成|已更新存档|已同步存档)""" +
            """(?:[\s*·:：\x60]*v\s*\d+)?[*\x60]*(?=$|[\s（(，,。.!！·:：；;])""",
        RegexOption.IGNORE_CASE,
    )

    fun isDoubleParenOoc(text: String): Boolean {
        val raw = text.trim()
        return (raw.startsWith("((") && raw.endsWith("))")) || (raw.startsWith("（（") && raw.endsWith("））"))
    }

    fun classify(msg: TheaterMessage): TurnMessageKind {
        // 单机模式会把指令和回执都标为 save + isOoc。指令本身不代表存档成功。
        val kind = when {
            msg.kind == "save" || msg.saveSummary.isNotBlank() -> TurnMessageKind.ARCHIVE
            else -> classifyText(msg.text)
        }
        return when {
            kind == TurnMessageKind.ARCHIVE && msg.role == "user" -> TurnMessageKind.OOC
            kind == TurnMessageKind.ARCHIVE -> kind
            msg.isOoc -> TurnMessageKind.OOC
            else -> kind
        }
    }

    fun classifyText(text: String): TurnMessageKind {
        val raw = text.trimStart()
        if (isDoubleParenOoc(raw) || oocPrefix.containsMatchIn(raw)) return TurnMessageKind.OOC
        if (!receiptPrefix.containsMatchIn(raw)) return TurnMessageKind.STORY
        val header = raw.lineSequence().first().trimEnd()
        return if (header.endsWith('?') || header.endsWith('？')) TurnMessageKind.STORY else TurnMessageKind.ARCHIVE
    }

    fun isStory(msg: TheaterMessage) = classify(msg) == TurnMessageKind.STORY

    fun countStoryTurns(messages: List<TheaterMessage>): Int = messages.count { it.role == "assistant" && isStory(it) }

    fun visible(msg: TheaterMessage, showOoc: Boolean) = showOoc || classify(msg) != TurnMessageKind.OOC

    fun oocBody(text: String): String {
        val raw = text.trim()
        return if (isDoubleParenOoc(raw)) raw.substring(2, raw.length - 2).trim() else raw
    }
}
