package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.VaultArchiveSnapshotEntity
import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.savecore.SaveCore
import com.ye.zhijiantheater.data.vault.LocalPromptAssembler
import com.ye.zhijiantheater.data.vault.LocalPromptCacheLogic
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

internal class LocalNearSceneTest : LocalPromptReplayFixture() {
    private val heading = "### 已发生的近场详记（按角色知情范围承接，勿重演）"
    private val warning = "【近场警告】"
    private val novel = VaultNovelEntity("book1", geminiMd = "设定\n@[剧情记录](剧情记录.md)\n尾部")
    private val base = mapOf("record.md" to "停点", "state.json" to """{"state_version":7}""",
        "chronicle_index.md" to "不可注入的索引")

    private fun blocks(files: Map<String, String>): List<String> = listOf(
        LocalPromptAssembler.systemPrefix(novel, files, json),
        LocalPromptAssembler.systemPrefix(novel.copy(geminiMd = "无宏"), files, json),
        LocalPromptCacheLogic.buildArchiveDeltaBlock(files, json),
    )

    @Test fun validNearImmediatelyFollowsRecordWithOrWithoutMacroAndInDelta() {
        val exact = "雨".repeat(3332) + "🌧"
        assertEquals(10_000, exact.toByteArray().size)
        for (body in listOf(exact, "无版本头，保留 $1 和反斜线\\", "状态版本：v7｜状态版本: v07。\r\n   ## 场一\n状态版本：坏",
            "## 场二\n状态版本：v8", "开场\u2028##\t二级\n状态版本：v6", "\uFEFF状态版本：v7\n场景")) {
            val prompts = blocks(base + ("near.md" to body))
            for (text in prompts) {
                assertTrue(text.contains("停点\n\n$heading\n" + body.removePrefix("\uFEFF")))
                assertFalse(text.contains("不可注入的索引"))
                assertFalse(text.contains(warning))
            }
            assertTrue(prompts.first().indexOf(heading) < prompts.first().indexOf("尾部"))
        }
        for (text in blocks(base - "chronicle_index.md")) {
            assertFalse(text.contains(warning))
            assertFalse(text.contains(heading))
        }
    }

    @Test fun malformedOversizeOrForkedNearOnlyMountsAWarning() {
        val dirty = "不能重放"
        val exact = "雨".repeat(3329) + dirty + "!!"
        assertEquals(10_001, exact.toByteArray().size)
        val cases = listOf("", " \n\t", exact, "\uD800$dirty", "状态版本：v8\n$dirty", "状态版本：v7x\n$dirty",
            "头".repeat(660) + "\n状态版本：v8\n## 场一\n$dirty",
            "状态版本：v7\n状态版本：v8\n$dirty", "状态版本：v7\n状态版本\n$dirty", "状态版本：v7.5\n$dirty",
            "状态版本：v9007199254740992\n$dirty", "状态版本：7\n$dirty", "状态版本：v7 ###\n状态版本：v?\n$dirty")
        for (body in cases) assertWarning(base + ("near.md" to body), dirty)
        val near = base + ("near.md" to dirty)
        assertWarning(near - "state.json", dirty)
        assertWarning(near - "record.md", dirty)
        for (value in listOf("null", "-1", "\"7\"", "7.5", "9007199254740992", "true", "bad")) {
            assertWarning(near + ("state.json" to """{"state_version":$value}"""), dirty)
        }
    }

    @Test fun invalidOrMismatchedVersionAtTheLastHeaderByteIsRejected() {
        for (label in listOf("状态版本：v8", "状态版本：vX", "状态版本")) {
            val head = " ".repeat(2048 - label.toByteArray().size) + label
            assertEquals(2048, head.toByteArray().size)
            assertWarning(base + ("near.md" to "$head\n不能重放"), "不能重放")
        }
    }

    @Test fun onlyCompleteCodePointsInTheFirst2048BytesAffectVersionChecks() {
        val bodies = buildList {
            add("雨".repeat(683) + "\n状态版本：v8\n无标题正文")
            add("头".repeat(700) + "\n状态版本：v8\n## 场一\n正文")
            val valid = "状态版本：v7"
            for (symbol in listOf("é", "界", "🌧")) {
                for (partial in 1 until symbol.toByteArray().size) {
                    // 截断后 v7 恰在可解码前缀末尾。若产生替代字符，版本标签将无法匹配。
                    val prefix = " ".repeat(2048 - partial - valid.toByteArray().size) + valid
                    add(prefix + symbol + "\n正文中的状态版本：v8")
                }
            }
            add("\uFEFF" + " ".repeat(2048 - valid.toByteArray().size) + valid + "x\n正文")
        }
        for (body in bodies) {
            for (text in blocks(base + ("near.md" to body))) {
                assertFalse(text.contains(warning))
                assertFalse(text.contains('\uFFFD'))
                assertTrue(text.contains("$heading\n" + body.removePrefix("\uFEFF")))
            }
        }
    }

    private fun assertWarning(files: Map<String, String>, dirty: String) {
        for (text in blocks(files)) {
            assertTrue(text.contains(warning))
            assertFalse(text.contains(dirty))
            assertFalse(text.contains(heading))
        }
    }

    @Test fun cacheFreezesCleanNearAndReplaysOnlyVerifiedDeltasOnce() = runBlocking {
        val dao = ChapterDao("book1", "local:test")
        seedBook(dao)
        val (http, captured) = httpClient { n, _ -> sseBody("回应$n") }
        val (engine, creds) = createEngine(dao, MemoryPromptReplayDao(), http)
        val model = relayModel(creds)
        val sid = requireNotNull(engine.createLocalSession("p1", "首章", model, "").session).id
        suspend fun turn(n: Int, near: String): List<String> {
            val files = base + ("near.md" to near)
            val rev = SaveCore.canonicalRev(files)
            dao.book = dao.book.copy(archiveRev = rev)
            dao.putArchiveSnapshotAsHead(VaultArchiveSnapshotEntity("book1", rev, true, 7, json.encodeToString(files)))
            assertTrue(engine.streamLocalTurn("p1", sid, "第$n 轮", model, "r$n").toList().last() is ChatStreamEvent.Done)
            return captured.last().getValue("messages").jsonArray.map { it.jsonObject.getValue("content").jsonPrimitive.content }
        }
        val first = turn(1, "初始近场")
        val second = turn(2, "更新近场")
        val bad = turn(3, "状态版本：v8\n分叉正文")
        val replay = turn(4, "状态版本：v8\n分叉正文")
        assertTrue(first.first().contains("$heading\n初始近场"))
        for (later in listOf(second, bad, replay)) {
            assertEquals(first.first(), later.first())
            assertFalse(later.any { "分叉正文" in it })
            assertEquals(1, later.count { "更新近场" in it })
        }
        assertTrue(second.last().contains("$heading\n更新近场"))
        assertTrue(bad.last().contains(warning))
        assertEquals(1, replay.count { warning in it })
        assertFalse(replay.last().contains(warning))
    }
}
