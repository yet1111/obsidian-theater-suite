package com.ye.zhijiantheater.ui.screens.reader

import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TurnMessageKind
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.ui.components.extractPlainProsePreview
import com.ye.zhijiantheater.ui.components.topbar.tbParseStage

internal data class ArchiveNotice(val label: String, val summary: String)

private val versionNumber = Regex("""(?i)(?<![a-z0-9])v\s*(\d+)""")
private val clockTime = Regex("""(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)""")
private val summaryHeading = Regex("""(?:剧情停点|最新停点|当前停点|更新摘要|剧情摘要|停点)\s*[:：]""")
private val technicalHeading = Regex("""^(?:已更新|更新文件|涉及文件|文件列表|技术明细|回读|核验|写入|存档文件|版本号|阶段编号)""")
private val technicalTail = Regex("""(?:已更新文件|更新文件|文件列表|涉及文件|已更新并回读|回读核验|技术明细)""")
private val pathTail = """(?:[^\s。；，！？\n]| (?=[^\s。；，！？\n]*[/\\]))*"""
private val localResource = Regex(
    """(?i)(?:!?\[[^\]\n]*]\(\s*(?:file:|/|[a-z]:[\\/])[^。；，！？\n]*|""" +
        """(?:file:/+|[a-z]:[\\/]|(?<=^|[\s（(：:\x60"'\[])/[a-z0-9._-]+/|\\\\)$pathTail)""",
)
private val filename = Regex("""(?i)\.(?:md|jsonl?|txt|yaml|yml|toml|csv)(?![a-z])""")

internal fun archiveNotice(message: TheaterMessage): ArchiveNotice {
    val header = extractPlainProsePreview(message.text.trimStart().substringBefore('\n'))
        .substringBefore('，').substringBefore('。')
    val version = versionNumber.find(header)
    val stageText = header.substring(version?.range?.last?.plus(1) ?: 0).trimStart(' ', '·', '（', '(', '，', '|')
    val stage = tbParseStage(stageText).badge
    val clock = clockTime.find(message.time)?.groupValues
    val label = buildString {
        append("✓ 已存档")
        version?.let { append("至 v").append(it.groupValues[1]) }
        stage?.let { append(" · ").append(it) }
        clock?.let { append("   ").append(it[1].padStart(2, '0')).append(':').append(it[2]) }
    }
    val stop = readableSummary(message.saveSummary)
    val body = readableSummary(message.text)
    val summary = if (stop.isBlank()) body else {
        val updates = body.lines().filter { it.startsWith("更新摘要：") && it !in stop }
        (listOf(stop) + updates).joinToString("\n")
    }
    return ArchiveNotice(label, summary)
}

internal fun archiveDetailsText(text: String, saveSummary: String): String {
    val rawText = text.trim()
    val rawSummary = saveSummary.trim()
    return when {
        rawText.isEmpty() -> rawSummary
        rawSummary.isEmpty() || rawSummary in rawText -> rawText
        rawText in rawSummary -> rawSummary
        else -> "$rawText\n$rawSummary"
    }
}

private fun readableSummary(raw: String): String {
    if (raw.isBlank()) return ""
    // 先隔离本地资源，避免 Markdown 预览器把路径转成裸文件名。原文仅供二级明细使用。
    val lines = raw.lineSequence().map { line ->
        extractPlainProsePreview(line.replace(localResource, "")).trimStart(' ', '-', '•', '·', '。', '，')
    }.filter { it.isNotBlank() }.toList()
    val labeled = lines.flatMap { line ->
        val headings = summaryHeading.findAll(line).toList()
        headings.mapIndexedNotNull { index, heading ->
            val end = headings.getOrNull(index + 1)?.range?.first ?: line.length
            val content = line.substring(heading.range.last + 1, end)
            val body = content.take(technicalTail.find(content)?.range?.first ?: content.length).trim()
            val title = if ("停点" in heading.value) "剧情停点" else "更新摘要"
            if (body.isBlank() || filename.containsMatchIn(body)) null else title + "：" + body
        }
    }
    if (labeled.isNotEmpty()) return labeled.distinct().joinToString("\n")
    return lines.filterNot {
        TurnMessageKindLogic.classifyText(it) == TurnMessageKind.ARCHIVE ||
            technicalHeading.containsMatchIn(it) || filename.containsMatchIn(it) || summaryHeading.matches(it)
    }.joinToString("\n")
}
