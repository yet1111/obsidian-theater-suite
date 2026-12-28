package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.model.VaultArchiveForkSummary
import com.ye.zhijiantheater.data.savecore.ArchiveLayout

data class VaultArchiveDocument(val fileName: String, val content: String)

object VaultArchiveForkExporter {
    private val labels = mapOf(
        "record.md" to "剧情记录.md", "near.md" to "近场.md", "state.json" to "关系状态.json",
        "cast_memory.json" to "配角记忆.json", "chronicle_index.md" to "编年史/INDEX.md",
    )

    fun document(novel: VaultNovelEntity, fork: VaultArchiveForkSummary, files: Map<String, String>): VaultArchiveDocument {
        val title = novel.title.ifBlank { novel.name }.ifBlank { novel.bookId }
        val safeTitle = title.replace(Regex("""[^\p{L}\p{N}._-]"""), "_").take(60)
        val content = buildString {
            appendLine("# $title · 手机分支存档")
            appendLine()
            appendLine("- baseRev: ${fork.baseRev}")
            appendLine("- phoneHeadRev: ${fork.phoneHeadRev} (v${fork.phoneVersion})")
            appendLine("- macHeadRev: ${fork.macHeadRev} (v${fork.macVersion})")
            require("record.md" in files)
            for (key in ArchiveLayout.detect(files).fileOrder) {
                val body = files[key] ?: continue
                appendLine()
                appendLine("## ${labels.getValue(key)}")
                appendLine()
                if (key.endsWith(".md")) {
                    appendLine(body)
                    continue
                }
                val fence = "`".repeat(maxOf(3, 1 + (Regex("`+").findAll(body).maxOfOrNull { it.value.length } ?: 0)))
                appendLine("${fence}json")
                appendLine(body)
                appendLine(fence)
            }
        }
        return VaultArchiveDocument("$safeTitle-手机分支-${fork.phoneHeadRev.takeLast(12)}.md", content)
    }
}
