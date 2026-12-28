package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.VaultAssetEntity
import com.ye.zhijiantheater.data.model.ImageRelayStatus
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.prologue.prologueImagePath
import com.ye.zhijiantheater.data.relay.ByokRecoveryAction
import com.ye.zhijiantheater.data.relay.DirectImageClient
import com.ye.zhijiantheater.data.relay.DirectRelayClient
import com.ye.zhijiantheater.data.vault.*
import javax.crypto.KeyGenerator
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.Assert.*
import org.junit.Test

internal class VaultManagersDelegationTest : RelayCacheFixture() {
    private val owner = "local:test"
    private val endpoint = "https://relay.invalid/Case/v1"
    private val imageProtocol = "openai_images"
    private val books = ChapterDao("p", owner)
    private val replay = MemoryPromptReplayDao()
    private val drafts = MemoryCardDraftDao(books, owner)

    private fun relays(codec: VaultAesGcmCodec, client: () -> DirectRelayClient) =
        VaultRelayManager(VaultRelayCredentialStore(temp.root.resolve("text"), codec, json), { owner }, { owner }, client)

    private suspend fun VaultRelayManager.saveProfile() = upsertLocalRelay(
        null, "本机接口", "openai", endpoint, secretKey, profile.defaultModel, listOf(profile.defaultModel),
        "auto", null, null, true, "system",
    )

    private fun images(store: VaultImageRelayStore?, client: () -> DirectImageClient = { error("不应访问生图接口") }) =
        VaultImageRelayManager(store, { owner }, client) { error("不应初始化剧照生成器") }

    @Test fun lostDeviceKeyGivesTheSameRecoveryActionForTextAndImageWithoutDispatch() = runBlocking {
        val generator = KeyGenerator.getInstance("AES")
        var deviceKey = generator.generateKey()
        val codec = VaultAesGcmCodec(object : VaultSecretKeyProvider {
            override fun getOrCreateAesKey() = deviceKey
            override fun deleteKey() = Unit
        })
        val relay = relays(codec) { error("不应访问中转接口") }
        val saved = relay.saveProfile()
        val image = images(VaultImageRelayStore(temp.root.resolve("image"), codec, json))
        assertTrue(image.saveLocalImageRelayForOwner(owner, imageProtocol, endpoint, secretKey, "").ok)
        deviceKey = generator.generateKey()

        val textFailure = relay.testLocalRelay(saved.id)
        val imageFailure = image.testLocalImageRelayForOwner(owner, imageProtocol, endpoint, "")
        for (failure in listOf(textFailure, imageFailure)) {
            assertFalse(failure.ok)
            assertEquals("本机密钥库无法解密", failure.diagnostic?.title)
            assertEquals(ByokRecoveryAction.REPASTE_KEY, failure.diagnostic?.action)
            assertEquals(failure.diagnostic?.explanation, failure.errorMessage)
        }
    }

    @Test fun cacheProbeRequiresTheStoredEndpointAndAcceptsItsNormalizedEquivalent() = runBlocking {
        val requests = mutableListOf<String>()
        val client = DirectRelayClient(http { request, _ ->
            assertTrue(request.header("Authorization") == "Bearer $secretKey")
            requests += request.url.toString()
            httpResponse(request, 200, reply())
        }, json)
        val manager = relays(testCodec()) { client }
        val saved = manager.saveProfile()
        val mismatch = manager.probeLocalRelayCache(saved.copy(baseUrl = "https://relay.invalid/other/v1"))
        assertFalse(mismatch.ok)
        assertTrue(mismatch.errorMessage.contains("接口地址与本机已存密钥不一致"))
        assertTrue(requests.isEmpty())

        val equivalent = saved.copy(baseUrl = "https://RELAY.invalid:443/Case/v1/chat/completions/")
        assertTrue(manager.probeLocalRelayCache(equivalent).ok)
        assertEquals(setOf("$endpoint/chat/completions"), requests.toSet())
        assertNotNull(manager.readRelayCacheSnapshot(target(saved, owner)).lastProbe)
    }

    @Test fun blankImageKeyReusesOnlyTheSameOwnerAndOriginForProbingAndSaving() = runBlocking {
        val requests = mutableListOf<String>()
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            requests += request.url.toString()
            assertTrue(request.header("Authorization") == "Bearer $secretKey")
            httpResponse(request, 200, """{"data":[{"id":"gpt-image-1"}]}""")
        }.build()
        val client = DirectImageClient(http, json)
        val manager = images(VaultImageRelayStore(temp.root.resolve("image"), testCodec(), json)) { client }
        assertTrue(manager.saveLocalImageRelayForOwner(owner, imageProtocol, endpoint, secretKey, "").ok)
        val other = "https://relay.invalid:8443/v1"
        assertFalse(manager.saveLocalImageRelayForOwner(owner, imageProtocol, other, "", "").ok)
        for ((who, url) in listOf(owner to other, owner to "https://other.invalid", "local:other" to endpoint)) {
            val result = manager.testLocalImageRelayForOwner(who, imageProtocol, url, " ")
            assertFalse(result.ok)
            assertEquals("请先填写 API Key", result.errorMessage)
        }
        assertTrue(requests.isEmpty())
        val sameOrigin = "https://RELAY.invalid:443/new/v1"
        assertTrue(manager.saveLocalImageRelayForOwner(owner, imageProtocol, sameOrigin, "", "").ok)
        val probe = manager.testLocalImageRelayForOwner(owner, imageProtocol, endpoint, " ")
        assertTrue(probe.ok)
        assertEquals(listOf("gpt-image-1"), probe.models)
        assertEquals(listOf("$endpoint/models"), requests)
    }

    @Test fun invalidImageUrlFailsBeforeLoadingTheClient() = runBlocking {
        val manager = images(VaultImageRelayStore(temp.root.resolve("image"), testCodec(), json))
        val result = manager.testLocalImageRelayForOwner(owner, imageProtocol, "bad url", secretKey)
        assertFalse(result.ok)
        assertEquals("请填写有效的生图接口地址", result.errorMessage)
        assertFalse(manager.saveLocalImageRelayForOwner(owner, imageProtocol, "bad url", secretKey, "").ok)
    }

    @Test fun absentImageStorePreservesTheaterFallbackAndReturnsUnconfiguredStatus() = runBlocking {
        val manager = images(null)
        val fallback = ImageRelayStatus(configured = true, baseUrl = endpoint)
        assertSame(fallback, manager.safeLocalImageRelayStatus(owner, fallback))
        assertEquals(ImageRelayStatus(), manager.getLocalImageRelayStatusForOwner(owner))
        assertEquals(ImageRelayStatus(), manager.clearLocalImageRelayForOwner(owner))
        val saved = manager.saveLocalImageRelayForOwner(owner, imageProtocol, endpoint, secretKey, "")
        assertFalse(saved.ok)
        assertEquals("本机生图存储未初始化", saved.error)
        assertFalse(manager.testLocalImageRelayForOwner(owner, imageProtocol, endpoint, "").ok)
    }

    @Test fun localImageLookupRechecksOwnerEvenOnCacheHits() = runBlocking {
        val blobs = VaultBlobStore(temp.newFolder())
        val (hash, file) = blobs.writeBlob("fixture".byteInputStream())
        books.upsertAssets(listOf(VaultAssetEntity("p", "a", fileParam = "cover.png", sha256 = hash)))
        val path = prologueImagePath("p", "cover.png")
        val hashes = mutableMapOf<Pair<String, String>, String>()
        assertEquals(file, blobs.resolveLocalImage(path, books, null, { owner }) { hashes })
        assertEquals(hash, hashes["p" to "cover.png"])
        var current = owner
        val afterSwitch = blobs.resolveLocalImage(path, books, null, { current }) {
            current = "local:other"
            hashes
        }
        assertNull(afterSwitch)
    }

    private suspend fun session(http: OkHttpClient): Pair<StandaloneVaultEngine, String> {
        val (engine, credentials) = createEngine(books, replay, http, draftDao = drafts)
        val session = engine.createLocalSession("p", "本机续写", relayModel(credentials), "")
        return engine to requireNotNull(session.session).id
    }

    @Test fun runnerRejectsBlankInputAndSensitiveTextBeforeCreatingAnyDraft() = runBlocking {
        val (http, requests) = httpClient { _, _ -> error("不应发起请求") }
        val (engine, sid) = session(http)
        for ((message, expected) in listOf(" " to "玩家输入为空", secretKey to "响应包含敏感凭据")) {
            val events = engine.streamLocalTurn("p", sid, message, requestId = "input").toList()
            assertEquals(ChatStreamEvent.Error(expected, rolledBack = true), events.single())
            assertNull(drafts.findDraft(owner, "p", sid, "input"))
        }
        assertTrue(requests.isEmpty())
        assertTrue(replay.drafts.isEmpty())
        assertTrue(books.nodes.isEmpty())
    }

    @Test fun splitCredentialInStreamNeverBecomesADeltaOrDurableText() = runBlocking {
        val (http, _) = httpClient { _, _ -> sseBody(secretKey.take(8), secretKey.drop(8)) }
        val (engine, sid) = session(http)
        val events = engine.streamLocalTurn("p", sid, "继续", requestId = "echo").toList()
        assertTrue(events.none { it is ChatStreamEvent.Delta })
        assertFalse(events.toString().contains(secretKey))
        assertEquals(ChatStreamEvent.Error("响应包含敏感凭据", rolledBack = true), events.last())
        assertNull(drafts.findDraft(owner, "p", sid, "echo"))
        assertTrue(replay.drafts.isEmpty())
        assertTrue(books.nodes.isEmpty())
    }

    @Test fun emptyFirstResponseRemovesDraftAndPromptSnapshotWithoutAdvancingSession() = runBlocking {
        val (http, requests) = httpClient { _, _ ->
            assertEquals("empty", replay.drafts.values.single().requestId)
            sseBody()
        }
        val (engine, sid) = session(http)
        val before = books.rows.getValue(sid)
        val events = engine.streamLocalTurn("p", sid, "继续", requestId = "empty").toList()
        assertEquals(1, requests.size)
        assertEquals(ChatStreamEvent.Error("中转站返回空正文", rolledBack = true), events.last())
        assertEquals("failed", engine.getLocalRequestStatus("p", sid, "empty").status)
        assertNull(drafts.findDraft(owner, "p", sid, "empty"))
        assertTrue(replay.drafts.isEmpty() && replay.turns.isEmpty())
        assertEquals(before, books.rows.getValue(sid))
        assertTrue(books.nodes.isEmpty())
    }

    @Test fun emptyContinuationAndRetryKeepOriginalTextAndExactFailureReason() = runBlocking {
        val (http, _) = httpClient { attempt, _ -> if (attempt == 1) interruptedBody() else sseBody() }
        val (engine, sid) = session(http)
        val first = engine.streamLocalTurn("p", sid, "继续", requestId = "resume").toList().last()
        assertTrue((first as ChatStreamEvent.Error).interruptedDraft)
        val continuation = engine.continueInterruptedDraft("p", sid, "resume")
        val retry = engine.retryInterruptedDraft("p", sid, "resume")
        for ((index, flow) in listOf(continuation, retry).withIndex()) {
            val event = flow.toList().last() as ChatStreamEvent.Error
            assertEquals("中转站返回空正文", event.message)
            assertTrue(event.rolledBack && event.interruptedDraft)
            val row = requireNotNull(drafts.findDraft(owner, "p", sid, "resume"))
            assertEquals(index + 2, row.attempt)
            assertEquals("INTERRUPTED", row.status)
            assertEquals(event.message, row.errorReason)
            assertEquals("半截正文", row.partialText)
            assertNotNull(replay.findDraftSnapshot(owner, "p", sid, "resume"))
        }
        assertTrue(books.nodes.isEmpty())
    }

    @Test fun archiveRejectsCredentialEchoAndStaleHeadWithoutCommittingOrRepairing() = runBlocking {
        val (http, requests) = httpClient { attempt, _ -> sseBody(if (attempt == 1) "正文" else secretKey) }
        val (engine, sid) = session(http)
        assertTrue(engine.streamLocalTurn("p", sid, "继续", requestId = "story").toList().last() is ChatStreamEvent.Done)
        val before = books.rows.getValue(sid)
        val head = books.currentArchiveSnapshot("p")
        val echo = engine.streamLocalTurn("p", sid, "存档", requestId = "echo").toList()
        assertFalse(echo.toString().contains(secretKey))
        assertEquals(ChatStreamEvent.Error("响应包含敏感凭据", rolledBack = true), echo.last())
        books.book = books.book.copy(archiveRev = "stale")
        val stale = engine.streamLocalTurn("p", sid, "存档", requestId = "save").toList()
        assertEquals(ChatStreamEvent.Error("存档头修订校验失败", rolledBack = true), stale.last())
        assertEquals(2, requests.size)
        assertEquals(head, books.currentArchiveSnapshot("p"))
        assertEquals(before, books.rows.getValue(sid))
        assertEquals(2, books.nodes.size)
    }

    @Test fun cancellingArchiveProposalReleasesSessionWithoutWritingASave() = runBlocking {
        lateinit var vault: VaultRepository
        lateinit var sid: String
        var calls = 0
        vault = standaloneTestVault(temp, books, owner = owner) {
            if (++calls == 2) assertTrue(vault.cancelLocalStream(sid).ok)
        }
        sid = requireNotNull(vault.createLocalSession("p", "存档取消", "relay:fixture:story", "").session).id
        suspend fun send(message: String, id: String) = vault.streamLocalTurn("p", sid, message, requestId = id).toList().last()
        assertTrue(send("继续", "story") is ChatStreamEvent.Done)
        val before = books.rows.getValue(sid)
        val head = books.currentArchiveSnapshot("p")
        assertEquals(ChatStreamEvent.Cancelled(sid, ""), send("存档", "cancel"))
        assertEquals(before, books.rows.getValue(sid))
        assertEquals(head, books.currentArchiveSnapshot("p"))
        assertEquals(2, books.nodes.size)
        assertTrue((send("存档", "next") as ChatStreamEvent.Done).archiveUpdated == true)
    }
}
