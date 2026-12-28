package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.cardimport.CardImageSanitizer
import com.ye.zhijiantheater.data.local.VaultAssetEntity
import com.ye.zhijiantheater.data.local.VaultGalleryDao
import com.ye.zhijiantheater.data.local.VaultMessageEntity
import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.local.VaultSessionEntity
import com.ye.zhijiantheater.data.model.SceneItem
import com.ye.zhijiantheater.data.model.SceneCast
import com.ye.zhijiantheater.data.model.SceneCastMode
import com.ye.zhijiantheater.data.model.SceneRole
import com.ye.zhijiantheater.data.model.SceneSubject
import com.ye.zhijiantheater.data.model.StoryMoment
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.relay.DirectImageRequest
import com.ye.zhijiantheater.data.relay.DirectImageResult
import com.ye.zhijiantheater.data.relay.SceneMetaCodec
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.data.vault.LocalSceneGenerateParams
import com.ye.zhijiantheater.data.vault.LocalSceneGenerator
import com.ye.zhijiantheater.data.vault.VaultAesGcmCodec
import com.ye.zhijiantheater.data.vault.VaultBlobMutationLock
import com.ye.zhijiantheater.data.vault.VaultBlobStore
import com.ye.zhijiantheater.data.vault.VaultImageRelayStore
import com.ye.zhijiantheater.data.vault.VaultReadModelMapper
import com.ye.zhijiantheater.data.vault.VaultSecretKeyProvider
import java.io.ByteArrayInputStream
import java.security.MessageDigest
import javax.crypto.KeyGenerator
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class LocalImageEngineTest {
    @get:Rule val temp = TemporaryFolder()
    private val json = Json { ignoreUnknownKeys = true }
    private fun testCodec(): VaultAesGcmCodec {
        val aes = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        return VaultAesGcmCodec(object : VaultSecretKeyProvider {
            override fun getOrCreateAesKey() = aes
            override fun deleteKey() = Unit
        })
    }

    @Test fun encryptedImageRelayStoreIsolatesOwnersGuardsOriginAndRecoversCorruption() = runBlocking {
        val file = temp.root.resolve("image_relay.enc.json")
        val store = VaultImageRelayStore(file, testCodec(), json, requireHttps = { true })

        assertFalse(store.getPublicStatus("local:a").configured)
        val httpAttempt = runCatching {
            store.save("local:a", "openai_images", "http://insecure.example.com", "dummy-token-1234567890", "gpt-image-2")
        }
        assertTrue(httpAttempt.isFailure)

        val saved = store.save(
            "local:a",
            "gemini_native",
            "https://generativelanguage.googleapis.com",
            "AIza1234567890abcdef",
            "gemini-2.5-flash-image",
        )
        assertTrue(saved.configured)
        assertEquals("gemini_native", saved.protocol)
        assertEquals("AIza…cdef", saved.keyMask)
        assertFalse(file.readText().contains("AIza1234567890abcdef"))
        assertFalse(store.getPublicStatus("local:b").configured)

        // Same-origin update with blank key keeps original key
        val updated = store.save(
            "local:a",
            "gemini_native",
            "https://generativelanguage.googleapis.com/v1beta",
            "",
            "gemini-3-pro-image-preview",
        )
        assertEquals("gemini-3-pro-image-preview", updated.model)
        assertEquals("AIza1234567890abcdef", store.resolve("local:a")?.apiKey)

        // Different origin with blank key MUST fail
        val diffOrigin = runCatching {
            store.save("local:a", "openai_images", "https://evil.example.com/v1", "", "gpt-image-2")
        }
        assertTrue(diffOrigin.isFailure)

        // Corrupted store must NOT crash status read, and allows self-recovery via save(newKey) or clear()
        file.writeText("{not valid json")
        assertFalse(store.getPublicStatus("local:a").configured)
        assertTrue(
            runCatching {
                store.save("local:a", "openai_images", "https://api.example.com/v1", "", "gpt-image-2")
            }.isFailure,
        )
        val recovered = store.save(
            "local:a",
            "openai_images",
            "https://api.example.com/v1",
            "dummy-recovered-12345678",
            "gpt-image-2",
        )
        assertTrue(recovered.configured)
        assertEquals("dummy-recovered-12345678", store.resolve("local:a")?.apiKey)

        file.writeText("{corrupted again")
        val cleared = store.clear("local:a")
        assertFalse(cleared.configured)
        assertFalse(file.exists())
    }

    @Test fun localSceneGeneratorSingleFlightCrossChapterRegenTruncatedRejectAndLruCap() = runBlocking {
        val blobsDir = temp.newFolder("blobs")
        val stagingDir = temp.newFolder("staging")
        val blobs = VaultBlobStore(blobsDir)
        val relayStore = VaultImageRelayStore(
            temp.root.resolve("img_relays.enc.json"),
            testCodec(),
            json,
            requireHttps = { true },
        )
        relayStore.save("local:default", "openai_images", "https://api.example.com/v1", "dummy-token-1234567890", "gpt-image-2")

        val heroineBytes = buildMinimalValidPng(seed = 11)
        val playerBytes = buildMinimalValidPng(seed = 22)
        val heroineSha = sha256(heroineBytes)
        val playerSha = sha256(playerBytes)
        blobs.writeVerifiedBlob(heroineSha, ByteArrayInputStream(heroineBytes), 1024 * 1024)
        blobs.writeVerifiedBlob(playerSha, ByteArrayInputStream(playerBytes), 1024 * 1024)

        val dao = InMemorySceneGalleryDao(
            owner = "local:default",
            novel = VaultNovelEntity(
                bookId = "book_1",
                legacyProjectId = "book_1",
                title = "晚风来信",
                heroineName = "林晚",
                playerName = "陈屿",
                heroineAvatarAssetKey = "avatar:heroine",
                playerAvatarAssetKey = "avatar:player",
            ),
            sessions = listOf(
                VaultSessionEntity("book_1", "s_1", source = "local", updatedAtMs = 1000L, headMsgId = "m_2"),
                VaultSessionEntity("book_1", "s_2", source = "local", updatedAtMs = 2000L, headMsgId = "m_3"),
            ),
            messages = listOf(
                VaultMessageEntity("book_1", "s_1", "m_1", 0, "", "user", "雨停了吗？"),
                VaultMessageEntity("book_1", "s_1", "m_2", 1, "m_1", "assistant", "她推开窗，湿润的晚风吹过发梢。"),
                VaultMessageEntity("book_1", "s_2", "m_3", 0, "", "assistant", "第二天清晨阳光落满桌面。"),
            ),
        )
        dao.upsertAsset(VaultAssetEntity("book_1", "avatar:heroine", "avatar", "h.png", sha256 = heroineSha, localReady = true))
        dao.upsertAsset(VaultAssetEntity("book_1", "avatar:player", "avatar", "p.png", sha256 = playerSha, localReady = true))

        val copySanitizer = CardImageSanitizer { src, dst, _, _ -> src.copyTo(dst, overwrite = true) }
        val gate = CompletableDeferred<Unit>()
        val started = CompletableDeferred<Unit>()
        val captured = mutableListOf<DirectImageRequest>()
        var returnTruncated = false
        var tick = 1_700_000_000_000L
        var tagSeq = 0
        val generator = LocalSceneGenerator(
            dao = dao,
            blobs = blobs,
            relayStore = relayStore,
            mutationLock = VaultBlobMutationLock(),
            json = json,
            refStagingDir = stagingDir,
            invalidateIndex = {},
            caller = { req ->
                captured += req
                if (!started.isCompleted) started.complete(Unit)
                gate.await()
                val outBytes = if (returnTruncated) truncatedPng else buildMinimalValidPng(seed = tagSeq + 50)
                DirectImageResult(outBytes, "image/png", ".png")
            },
            sanitizer = copySanitizer,
            clock = { tick += 1000L; tick },
            randomTag = { String.format("%06x", ++tagSeq) },
        )

        // Single-flight guard prevents concurrent double billing
        val firstJob = async {
            generator.generate(
                LocalSceneGenerateParams(
                    projectId = "book_1",
                    ownerKey = "local:default",
                    sessionId = "s_1",
                    framing = "duo",
                    style = "film",
                    aspect = "portrait",
                ),
            )
        }
        started.await()
        val busyRes = generator.generate(LocalSceneGenerateParams("book_1", "local:default", sessionId = "s_1"))
        assertFalse(busyRes.ok)
        assertTrue(busyRes.error.orEmpty().contains("正在绘制"))
        gate.complete(Unit)

        val firstRes = firstJob.await()
        assertTrue(firstRes.ok)
        val firstScene = requireNotNull(firstRes.scene)
        assertEquals("m_2", firstScene.msgId)
        assertEquals("film", firstScene.style)
        assertEquals("duo", firstScene.framing)
        assertEquals("portrait", firstScene.aspect)
        assertEquals(listOf("heroine", "player"), captured.first().refs.map { it.role })

        // Cross-chapter regenerate: even while viewing s_2, regenerating s_1's scene succeeds using recorded sourceSessionId
        val crossRegen = generator.generate(
            LocalSceneGenerateParams(
                projectId = "book_1",
                ownerKey = "local:default",
                sessionId = "s_2",
                regenerateOfSceneId = firstScene.id,
                framing = "heroine",
            ),
        )
        assertTrue(crossRegen.ok)
        assertEquals("m_2", crossRegen.scene?.msgId)
        assertEquals(listOf("heroine"), captured.last().refs.map { it.role })

        // Invalid explicit sessionId & missing msgId / sceneId fail fast WITHOUT calling upstream
        val beforeCalls = captured.size
        assertFalse(
            generator.generate(LocalSceneGenerateParams("book_1", "local:default", sessionId = "deleted_s")).ok,
        )
        assertFalse(
            generator.generate(LocalSceneGenerateParams("book_1", "local:default", sessionId = "s_1", msgId = "missing")).ok,
        )
        assertFalse(
            generator.generate(LocalSceneGenerateParams("book_1", "local:default", sessionId = "s_1", regenerateOfSceneId = "sc_bad")).ok,
        )
        assertEquals(beforeCalls, captured.size)

        // Truncated PNG returned by upstream is rejected BEFORE persistence or eviction
        returnTruncated = true
        val badImgRes = generator.generate(LocalSceneGenerateParams("book_1", "local:default", sessionId = "s_1", framing = "scenery"))
        assertFalse(badImgRes.ok)
        assertEquals(2, dao.listAssets("book_1").count { it.kind == "scene" })
        returnTruncated = false

        val sceneryRes = generator.generate(LocalSceneGenerateParams("book_1", "local:default", sessionId = "s_1", framing = "scenery"))
        assertTrue(sceneryRes.ok)
        assertTrue(captured.last().refs.isEmpty())

        val theater = VaultReadModelMapper.toOfflineTheater(
            novel = dao.novel,
            loreEntries = emptyList(),
            sessions = dao.sessions,
            requestedSessionId = "s_1",
            requestedSource = "local",
            messagesLoader = { sid -> dao.messages.filter { it.sessionId == sid } },
            assets = dao.listAssets("book_1"),
            json = json,
            limit = 50,
            standaloneMode = true,
        )
        assertEquals(3, theater.scenes.size)
        assertEquals(sceneryRes.scene?.id, theater.scenes.first().id)

        // Pin oldest scene as cover backdrop, then exceed 60-scene cap -> evictedSceneIds returned & pinned survives
        val pinnedKey = "scene:${firstScene.id}"
        dao.novel = dao.novel.copy(coverBgAssetKey = pinnedKey)
        var lastEvicted: List<String> = emptyList()
        repeat(59) {
            val res = generator.generate(LocalSceneGenerateParams("book_1", "local:default", sessionId = "s_1", framing = "scenery"))
            assertTrue(res.ok)
            if (res.evictedSceneIds.isNotEmpty()) lastEvicted = res.evictedSceneIds
        }
        val finalScenes = dao.listAssets("book_1").filter { it.kind == "scene" }
        assertEquals(60, finalScenes.size)
        assertNotNull(finalScenes.find { it.assetKey == pinnedKey })
        assertNull(finalScenes.find { it.sceneId == crossRegen.scene?.id })
        assertTrue(lastEvicted.isNotEmpty())
    }

    @Test fun selectedCastAndSceneDetailsSurviveReloadAndCrossChapterRedraw() = runBlocking {
        val f = PortraitFixture()
        val dao = f.dao
        val captured = f.captured
        val generator = f.generator
        val first = f.guest("陈小冬", "陈小冬_01.png", 1)
        val second = f.guest("宋飞燕", "file_2.png", 2)
        val third = f.guest("方晓", "方晓_01.png", 3)
        val text = SceneSubject("周晴", SceneRole.SUPPORTING)
        suspend fun draw(people: List<SceneSubject>, frame: String = "duo") = generator.generate(
            LocalSceneGenerateParams(
                "book", "local:default", sessionId = "s1", style = "film", aspect = "portrait", framing = frame,
                customNote = "雨夜 | 车站", cast = SceneCast(SceneCastMode.MANUAL, people),
            ),
        )
        f.relay("https://relay.example.com/v1", "gpt-image-2")
        val members = listOf(second, text, first, third)
        val response = draw(members)
        assertTrue(response.error, response.ok)
        val original = requireNotNull(response.scene)
        assertEquals(members, original.subjects)
        assertEquals(listOf("宋飞燕", "陈小冬", "方晓"), captured.last().refs.map { it.subjectName })
        assertTrue(captured.last().refs.first().bytes.contentEquals(buildMinimalValidPng(2)))
        val prompt = captured.last().promptWithRefs
        assertTrue(prompt.contains("Reference image 1 is 宋飞燕"))
        assertTrue(prompt.contains("Reference image 2 is 陈小冬"))
        assertTrue(prompt.contains("Reference image 3 is 方晓"))
        assertTrue(prompt.contains("ANTI-CLONING"))
        assertFalse(prompt.contains("许清") || prompt.contains("林舟"))
        val theater = VaultReadModelMapper.toOfflineTheater(
            novel = dao.novel, loreEntries = emptyList(), sessions = dao.sessions, requestedSessionId = "s2", requestedSource = null,
            messagesLoader = { emptyList() }, assets = dao.listAssets("book"), json = json, limit = 50, standaloneMode = true,
        )
        val reloaded = theater.scenes.single()
        assertEquals(members, reloaded.subjects)
        assertEquals("s1", reloaded.sessionId)
        assertEquals("雨夜 | 车站", reloaded.customNote)
        assertEquals(SceneCastMode.MANUAL, reloaded.castMode)
        val redraw = generator.generate(LocalSceneGenerateParams(
            "book", "local:default", sessionId = "s2", regenerateOfSceneId = original.id,
        ))
        assertTrue(redraw.error, redraw.ok)
        val again = requireNotNull(redraw.scene)
        assertEquals("m1", again.msgId)
        assertEquals("s1", again.sessionId)
        assertEquals("film", again.style)
        assertEquals("portrait", again.aspect)
        assertEquals(original.customNote, again.customNote)
        assertEquals(members, again.subjects)
        assertEquals(captured.first().refs.map { it.subjectName }, captured.last().refs.map { it.subjectName })
        assertTrue(draw(listOf(first), "heroine").ok)
        assertEquals("陈小冬", captured.last().refs.single().subjectName)
        assertTrue(draw(members, "scenery").ok)
        assertTrue(captured.last().refs.isEmpty())
        assertFalse(captured.last().promptWithRefs.contains("Reference image"))
        val bad = f.guest("坏图", "坏图.png", bytes = truncatedPng)
        val gif = f.guest("假图", "假图.png", bytes = "GIF89a-placeholder".toByteArray())
        val before = captured.size
        for (person in listOf(bad, gif, first.copy(refFile = "gone.png"), first.copy(refFile = second.refFile))) {
            assertFalse(draw(listOf(person), "heroine").ok)
        }
        assertFalse(draw(listOf(first, second), "heroine").ok)
        assertFalse(draw(listOf(first, first)).ok)
        assertEquals(before, captured.size)
        f.relay("https://api.siliconflow.cn/v1", "Kwai-Kolors/Kolors")
        val sf = draw(members)
        assertTrue(sf.error, sf.ok)
        assertTrue(requireNotNull(sf.scene).warnings.isNotEmpty())
        assertEquals("宋飞燕", captured.last().refs.single().subjectName)
        assertTrue(captured.last().promptWithRefs.contains("Reference image 1 is 宋飞燕"))
        assertFalse(captured.last().promptWithRefs.contains("Reference image 2"))
        f.relay("https://relay.example.com/v1", "dall-e-3")
        val noRefs = draw(members)
        assertTrue(noRefs.error, noRefs.ok)
        assertTrue(captured.last().refs.isEmpty())
        assertFalse(captured.last().promptWithRefs.contains("Reference image"))
        assertTrue(requireNotNull(noRefs.scene).warnings.isNotEmpty())
    }

    private inner class PortraitFixture {
        val sessions = mutableListOf(
            VaultSessionEntity("book", "s1", headMsgId = "m1", recapSnapshot = "雨夜的车站。", recapStoryDate = "初一"),
            VaultSessionEntity("book", "s2", headMsgId = "m2", recapSnapshot = "晴天的码头。", recapStoryDate = "初二"),
        )
        val dao = InMemorySceneGalleryDao(
            "local:default",
            VaultNovelEntity(
                bookId = "book", title = "车站", heroineName = "许清", playerName = "林舟",
                heroineAvatarAssetKey = "chosenLead", playerAvatarAssetKey = "chosenPlayer",
            ),
            sessions,
            listOf(
                VaultMessageEntity("book", "s1", "m1", 0, "", "assistant", "手里的车票被风吹起来。"),
                VaultMessageEntity("book", "s2", "m2", 0, "", "assistant", "次日放晴。"),
            ),
        )
        val captured = mutableListOf<DirectImageRequest>()
        private val store = VaultImageRelayStore(temp.root.resolve("portrait.enc"), testCodec(), json, requireHttps = { true })
        private val blobs = VaultBlobStore(temp.newFolder("images"))
        val generator = LocalSceneGenerator(
            dao, blobs, store, VaultBlobMutationLock(), json, temp.newFolder("portraits"), {},
            caller = {
                captured += it
                DirectImageResult(buildMinimalValidPng(50 + captured.size), "image/png", ".png")
            },
            sanitizer = CardImageSanitizer { src, dst, _, _ -> src.copyTo(dst, overwrite = true) },
        )

        suspend fun relay(base: String = "https://example.invalid/v1", model: String = "gpt-image-2") {
            store.save("local:default", "openai_images", base, java.util.UUID.randomUUID().toString(), model)
        }

        suspend fun guest(name: String, file: String, seed: Int = 1, bytes: ByteArray = buildMinimalValidPng(seed)): SceneSubject {
            asset(file, "gallery", file, bytes, label = name)
            return SceneSubject(name, SceneRole.SUPPORTING, file)
        }

        suspend fun asset(key: String, kind: String, file: String, bytes: ByteArray, group: String = "", label: String = ""): ByteArray {
            val hash = sha256(bytes)
            blobs.writeVerifiedBlob(hash, ByteArrayInputStream(bytes), 1024 * 1024)
            dao.upsertAsset(VaultAssetEntity(
                "book", key, kind, file, sha256 = hash, localReady = true, group = group, label = label, downloadPath = "/$file",
                sceneId = if (kind == "scene") file.removePrefix("scene:") else "",
            ))
            return bytes
        }

        suspend fun draw(vararg people: SceneSubject): Boolean {
            relay()
            return generator.generate(LocalSceneGenerateParams(
                "book", "local:default", sessionId = "s1", cast = SceneCast(SceneCastMode.MANUAL, people.toList()),
            )).ok
        }
    }

    @Test fun selectedAssetKeyWinsOnlyWhenTheRequestedFileAlsoMatches() = runBlocking {
        val f = PortraitFixture()
        f.asset("avatarA", "avatar", "a.png", buildMinimalValidPng(1))
        f.asset("avatarB", "avatar", "b.png", buildMinimalValidPng(2))
        val lead = f.asset("chosenLead", "gallery", "a.png", buildMinimalValidPng(3))
        val player = f.asset("chosenPlayer", "gallery", "b.png", buildMinimalValidPng(4))
        val alt = f.asset("other", "gallery", "许清_02.png", buildMinimalValidPng(5))
        val who = SceneSubject("许清", SceneRole.LEAD, "a.png")
        assertTrue(f.draw(who, SceneSubject("林舟", SceneRole.PLAYER, "b.png")))
        val refs = f.captured.single().refs
        assertTrue(lead.contentEquals(refs[0].bytes))
        assertTrue(player.contentEquals(refs[1].bytes))
        assertTrue(f.draw(who.copy(refFile = "许清_02.png")))
        assertTrue(alt.contentEquals(f.captured.last().refs.single().bytes))
    }

    @Test fun legacyStillAvatarMustBeSoloEvenIfSelected() = runBlocking {
        val f = PortraitFixture()
        val lead = SceneSubject("许清", SceneRole.LEAD, "scene:sc_old")
        for (frame in listOf("duo", "scenery", "heroine")) {
            val meta = SceneMetaCodec.encode("film", frame, "square", 1, "s1")
            f.asset("chosenLead", "scene", lead.refFile, buildMinimalValidPng(6), meta)
            assertEquals(frame, frame == "heroine", f.draw(lead))
        }
        assertEquals(1, f.captured.size)
    }

    @Test fun recapRedrawUsesOriginalChapterEvenAfterTheBookHasMovedOn() = runBlocking {
        if (BuildConfig.PUBLIC_EDITION) return@runBlocking
        val f = PortraitFixture()
        f.relay()
        val guest = f.guest("陈小冬", "陈小冬_01.png", 1)
        val cast = SceneCast(SceneCastMode.MANUAL, listOf(guest))
        val original = LocalSceneGenerateParams("book", "local:default", "s1", "__recap__", cast = cast)
        f.dao.novel = f.dao.novel.copy(momentJson = """{"lastTurnRaw":"雨夜的车站。"}""")
        val old = requireNotNull(f.generator.generate(original).scene)
        f.dao.novel = f.dao.novel.copy(momentJson = """{"lastTurnRaw":"晴天的码头。","stopPoint":"晴天","storyDate":"初二"}""")
        val redraw = original.copy(sessionId = "s2", msgId = "m2", regenerateOfSceneId = old.id)
        val scene = requireNotNull(f.generator.generate(redraw).scene)
        val request = f.captured.last()
        for (prompt in listOf(request.promptWithRefs, request.promptWithoutRefs)) {
            assertTrue("没有使用旧章回顾", prompt.contains("雨夜的车站"))
            assertTrue(prompt.contains("初一"))
            assertFalse(prompt.contains("晴天") || prompt.contains("初二"))
        }
        val asset = requireNotNull(f.dao.findAssetBySceneId("book", scene.id))
        val saved = VaultReadModelMapper.sceneFromAsset(asset)
        assertEquals("s1", saved.sessionId)
        assertEquals("__recap__", saved.msgId)
        assertEquals(listOf(guest), saved.subjects)
        f.sessions[0] = f.sessions.first().copy(recapSnapshot = "")
        assertFalse(f.generator.generate(redraw.copy(customNote = "近景")).ok)
        assertEquals(2, f.captured.size)
    }

    @Test fun promptTargetResolutionAndMetaCodecRoundtrip() {
        val meta = SceneMetaCodec.decode(SceneMetaCodec.encode("anime", "solo", "portrait", 123456L, "sess_9"))
        assertEquals("illustration", meta.style)
        assertEquals("heroine", meta.framing)
        assertEquals("portrait", meta.aspect)
        assertEquals(123456L, meta.createdAt)
        assertEquals("sess_9", meta.sessionId)

        val msgs = listOf(
            TheaterMessage(id = "u1", role = "user", text = "晚安"),
            TheaterMessage(id = "a1", role = "assistant", text = "灯光落下来。"),
            TheaterMessage(id = "o1", role = "assistant", text = "((存档))", isOoc = true),
        )
        val picked = ScenePromptLogic.resolveTargetMessage(msgs, emptyList(), StoryMoment(stopPoint = "走廊"), "", "")
        assertEquals("a1", picked.effectiveMsgId)
        assertEquals("灯光落下来。", picked.targetText)
        assertEquals("晚安", picked.prevText)

        val regen = ScenePromptLogic.resolveTargetMessage(
            msgs,
            listOf(SceneItem(id = "sc_1", msgId = "a1")),
            null,
            "",
            "sc_1",
        )
        assertEquals("a1", regen.effectiveMsgId)
        assertNull(regen.error)
    }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }


}

internal class InMemorySceneGalleryDao(
    private val owner: String,
    var novel: VaultNovelEntity,
    val sessions: List<VaultSessionEntity>,
    val messages: List<VaultMessageEntity>,
) : VaultGalleryDao {
    private val assets = linkedMapOf<String, VaultAssetEntity>()

    override suspend fun findOwnedNovel(projectId: String, owner: String): VaultNovelEntity? =
        if (owner == this.owner && (novel.bookId == projectId || novel.legacyProjectId == projectId)) novel else null

    override suspend fun listAssets(bookId: String): List<VaultAssetEntity> =
        assets.values.filter { it.bookId == bookId }.sortedBy { it.assetKey }

    override suspend fun findAssetByFileParam(bookId: String, fileParam: String): VaultAssetEntity? =
        assets.values.firstOrNull { it.bookId == bookId && it.fileParam == fileParam }

    override suspend fun findAssetBySceneId(bookId: String, sceneId: String): VaultAssetEntity? =
        assets.values.firstOrNull { it.bookId == bookId && it.sceneId == sceneId }

    override suspend fun upsertAsset(asset: VaultAssetEntity) {
        assets["${asset.bookId}::${asset.assetKey}"] = asset
    }

    override suspend fun updateAssetLabel(bookId: String, assetKey: String, label: String, caption: String): Int {
        val k = "$bookId::$assetKey"
        val cur = assets[k] ?: return 0
        assets[k] = cur.copy(label = label, caption = caption)
        return 1
    }

    override suspend fun deleteAssets(bookId: String, assetKeys: List<String>): Int {
        var n = 0
        assetKeys.forEach { if (assets.remove("$bookId::$it") != null) n++ }
        return n
    }

    override suspend fun updateNovelMedia(
        bookId: String,
        coverBgAssetKey: String,
        bgEnabled: Boolean,
        heroineAvatarAssetKey: String,
        playerAvatarAssetKey: String,
        prefsJson: String,
        updatedAtMs: Long,
    ) {
        if (novel.bookId == bookId) {
            novel = novel.copy(
                coverBgAssetKey = coverBgAssetKey,
                bgEnabled = bgEnabled,
                heroineAvatarAssetKey = heroineAvatarAssetKey,
                playerAvatarAssetKey = playerAvatarAssetKey,
                prefsJson = prefsJson,
                lastUpdatedMs = updatedAtMs,
            )
        }
    }

    override suspend fun referencedHashes(): List<String> = assets.values.map { it.sha256 }.distinct()

    override suspend fun listSessions(bookId: String): List<VaultSessionEntity> =
        sessions.filter { it.bookId == bookId }

    override suspend fun listMessages(bookId: String, sessionId: String): List<VaultMessageEntity> =
        messages.filter { it.bookId == bookId && it.sessionId == sessionId }
}
