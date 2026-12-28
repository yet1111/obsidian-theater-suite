package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.savecore.*
import com.ye.zhijiantheater.data.vault.LocalSavePromptBuilder
import java.io.File
import org.junit.Assert.*
import org.junit.Test

/** 由 Mac save-core.cjs 的 canonicalRevForLayout 计算，故意反序、混用换行与多字节字符。 */
internal object LayeredArchiveFixture {
    val files = linkedMapOf(
        "chronicle_index.md" to "# 目录\r条目🔖\n",
        "cast_memory.json" to "{\"a\":\"知情\"}\n",
        "state.json" to """{"archive_layout":"layered_v2","state_version":7}""",
        "near.md" to "状态版本：v7\r\n## 场一\n雨🌧️\n",
        "record.md" to "# 记录\r\n停点\n",
    )
    const val rev = "sha256:ec81399b8ceaebb1813c4fce353bb6024e9122ceb7acbf485910fa872bfdeb4a"
    val hashes = files.mapValues { "sha256:" + SaveCore.sha256Hex(SaveCore.normalizeLineEndings(it.value)) }
}

class ArchiveLayoutContractTest {
    private val files = LayeredArchiveFixture.files

    @Test fun canonicalRevisionMatchesGatewayWithAndWithoutOptionalFiles() {
        val rev = LayeredArchiveFixture.rev
        assertEquals(rev, SaveCore.canonicalRev(files + ("AGENTS.md" to "排除")))
        assertEquals(rev, SaveCore.canonicalRev(files.mapValues { SaveCore.normalizeLineEndings(it.value) }))
        for (name in files.keys) assertNotEquals(rev, SaveCore.canonicalRev(files + (name to files.getValue(name) + " ")))
        val minimal = files - "cast_memory.json" - "chronicle_index.md"
        assertEquals("sha256:b4a2a91b311cde7914a43e8e84572b5ee3b4b1850907fa9f7235e291618c7efc", SaveCore.canonicalRev(minimal))

        // 可选只读实档对照。小说正文与目录均不写入测试资产或断言消息。
        val root = System.getenv("ZJ_ARCHIVE_SAMPLE_DIR")?.let(::File) ?: return
        val paths = mapOf("record.md" to "剧情记录.md", "near.md" to "存档/近场.md", "state.json" to "关系状态.json",
            "cast_memory.json" to "角色智能体/配角记忆.json", "chronicle_index.md" to "存档/编年史/INDEX.md")
        val sample = paths.mapValues { root.resolve(it.value) }.filterValues { it.isFile }.mapValues { it.value.readText() }
        assertEquals(ArchiveLayout.LAYERED, ArchiveLayout.detect(sample))
        assertEquals(requireNotNull(System.getenv("ZJ_ARCHIVE_SAMPLE_REV")), SaveCore.canonicalRev(sample))
    }

    @Test fun presenceOverridesLegacyAndOnlyMissingOrNullDeclarationsCanDefault() {
        val legacy = mapOf("state.json" to """{"archive_layout":"legacy_v1"}""")
        assertEquals(ArchiveLayout.LEGACY, ArchiveLayout.detect(legacy))
        assertEquals(ArchiveLayout.LEGACY, ArchiveLayout.detect(mapOf("state.json" to """{"archive_layout":null}""")))
        assertEquals(ArchiveLayout.LEGACY, ArchiveLayout.detect(mapOf("state.json" to "{unfinished")))
        assertEquals(ArchiveLayout.LAYERED, ArchiveLayout.detect(files.filterKeys { it == "state.json" }))
        for (name in listOf("near.md", "chronicle_index.md")) {
            assertEquals(ArchiveLayout.LAYERED, ArchiveLayout.detect(legacy + (name to "")))
            assertThrows(IllegalArgumentException::class.java) { SaveCore.canonicalRev(legacy + (name to ""), ArchiveLayout.LEGACY) }
        }
    }

    @Test fun unknownOrDamagedLayoutCannotDowngradeEvenWithNearPresent() {
        for (declaration in listOf("\"future\"", "\"\"", "7", "true", "{}", "[]", "\"truncated")) {
            val state = mapOf("state.json" to """{"archive_layout":$declaration}""")
            for (base in listOf(files, emptyMap())) {
                val error = assertThrows(IllegalArgumentException::class.java) { SaveCore.canonicalRev(base + state) }
                assertTrue(error.message.orEmpty().contains("布局"))
            }
        }
    }

    @Test fun layeredInputNeverEntersLegacyProposalGenerationOrApplication() {
        val rev = SaveCore.canonicalRev(files)
        val turns = listOf(SaveTurnRef("u", "user", "进门"), SaveTurnRef("a", "assistant", "看见窗外的雨"))
        for (kind in BookArchetype.entries) {
            assertThrows(IllegalArgumentException::class.java) {
                LocalSavePromptBuilder.buildSaveProposalPrompt(kind, "op", rev, files, turns, "甲", "乙")
            }
            val request = SaveApplyRequest("book", kind, files, turns, "{}", "甲", "乙")
            val failure = SaveCore.applySaveProposal(request) as SaveApplyResult.Failure
            assertEquals(SaveCoreErrorCode.UNSUPPORTED_ARCHIVE_LAYOUT, failure.errorCode)
            assertTrue(failure.message.contains("分舱"))
        }
    }
}
