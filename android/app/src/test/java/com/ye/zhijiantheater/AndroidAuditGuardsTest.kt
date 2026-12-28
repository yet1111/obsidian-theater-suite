package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.ConnectionConfig
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.*
import com.ye.zhijiantheater.data.workspace.Workspace
import com.ye.zhijiantheater.ui.SendReceiptStateMachine
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

@OptIn(ExperimentalCoroutinesApi::class)
class AndroidAuditGuardsTest {
    private class InMemoryGatewayPrefs(
        var cfg: ConnectionConfig = ConnectionConfig(),
    ) : GatewayConnectionPreferences {
        override suspend fun current() = cfg
        override suspend fun saveConnection(
            primaryUrl: String, lanUrl: String, accessKey: String, gatewayId: String, legacySealRequired: Boolean,
        ) {
            cfg = cfg.copy(
                primaryUrl = primaryUrl,
                lanUrl = lanUrl,
                accessKey = accessKey,
                gatewayId = gatewayId,
                legacySealRequired = legacySealRequired,
            )
        }
        override suspend fun setGatewayId(gatewayId: String) {
            cfg = cfg.copy(gatewayId = gatewayId)
        }
        override suspend fun updateLanUrl(lanUrl: String) {
            cfg = cfg.copy(lanUrl = lanUrl)
        }
    }

    @Test fun staleMdnsStopCallbackCannotClearReplacementListener() {
        val first = Any()
        val replacement = Any()
        val pending = MdnsDiscoveryStateLogic.State<Any>(replacement, running = false)
        assertFalse(MdnsDiscoveryStateLogic.isCurrent(pending, first))
        assertTrue(MdnsDiscoveryStateLogic.isCurrent(pending, replacement))

        val staleStart = MdnsDiscoveryStateLogic.onStarted(pending, first)
        assertSame(replacement, staleStart.listener)
        assertFalse(staleStart.running)

        val state = MdnsDiscoveryStateLogic.onStarted(pending, replacement)
        assertSame(replacement, state.listener)
        assertTrue(state.running)

        val staleStop = MdnsDiscoveryStateLogic.onStopped(state, first)
        assertSame(replacement, staleStop.listener)
        assertTrue(staleStop.running)

        val currentStop = MdnsDiscoveryStateLogic.onStopped(state, replacement)
        assertNull(currentStop.listener)
        assertFalse(currentStop.running)
    }

    @Test fun sseErrorDecoderPreservesInterruptedDraftFlag() {
        val parsed = parseSseEvent(
            "error",
            """{"error":"断流已转存草稿","rolledBack":true,"interruptedDraft":true,"seq":4}""",
        ) as? ChatStreamEvent.Error
        requireNotNull(parsed)
        assertTrue(parsed.rolledBack)
        assertTrue("parseSseEvent must decode interruptedDraft=true", parsed.interruptedDraft)
        assertEquals(4, parsed.seq)
    }

    @Test fun settledRequestIdsDoesNotFalselySettleOrphanStoryTurnOnDesktopSaveOrOocAside() {
        val rOrphanStory = SendReceipt(
            "req_orphan_story", "p", "s", "local_1", "推门走进房间", SendReceiptStatus.NEEDS_VERIFICATION,
        )
        val rGenuineSave = SendReceipt(
            "req_save_cmd", "p", "s", "local_2", "((存档))", SendReceiptStatus.NEEDS_VERIFICATION,
        )
        val rGenuineStory = SendReceipt(
            "req_real_story", "p", "s", "local_3", "关上窗户", SendReceiptStatus.NEEDS_VERIFICATION,
        )
        val messages = listOf(
            TheaterMessage(id = "u1", role = "user", text = "推门走进房间", requestId = "req_orphan_story"),
            // Desktop WAL commit spliced a save marker right after u1 without answering u1!
            TheaterMessage(id = "svmsg_1", role = "assistant", kind = "save", text = "已同步结构化存档 v5"),
            TheaterMessage(id = "u2", role = "user", text = "((存档))", isOoc = true, requestId = "req_save_cmd"),
            TheaterMessage(id = "a2", role = "assistant", kind = "save", isOoc = true, text = "存档 v6 已验真"),
            TheaterMessage(id = "u3", role = "user", text = "关上窗户", requestId = "req_real_story"),
            TheaterMessage(id = "a3", role = "assistant", text = "风声隔绝在窗外。"),
        )
        val settled = SendReceiptStateMachine.settledRequestIds(
            listOf(rOrphanStory, rGenuineSave, rGenuineStory), "p", "s", messages,
        )
        assertFalse("Desktop save marker must NOT falsely settle unanswered story turn", "req_orphan_story" in settled)
        assertTrue("Genuine save turn must settle", "req_save_cmd" in settled)
        assertTrue("Genuine story turn must settle", "req_real_story" in settled)
    }

    @Test fun wifiPairedTransportDoesNotAttachCredentialsToUnverifiedLocalhost8788() = runBlocking {
        val prefs = InMemoryGatewayPrefs()
        val transport = GatewayTransport(prefs)
        val secret = "secret_${UUID.randomUUID()}"
        transport.commitPairing(
            VerifiedPairing(
                "https://192.168.1.20:8789", "https://192.168.1.20:8789",
                secret, "gw-wifi", BootstrapResponse(ok = true),
            ),
        )
        var capturedAuth: String? = null
        var capturedAppKey: String? = null
        val inspectClient = transport.httpClient.newBuilder().addInterceptor { chain ->
            capturedAuth = chain.request().header("Authorization")
            capturedAppKey = chain.request().header("X-Agy-App-Key")
            Response.Builder()
                .request(chain.request())
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .body("{}".toResponseBody())
                .build()
        }.build()

        inspectClient.newCall(Request.Builder().url("http://127.0.0.1:8788/__app_api/events").get().build()).execute().close()
        assertNull("Unverified 127.0.0.1:8788 must not receive Bearer token", capturedAuth)
        assertNull("Unverified 127.0.0.1:8788 must not receive X-Agy-App-Key", capturedAppKey)
    }

    @Test fun selectMessageVariantNeverWipesPairedUserTextWhenResponseOmitsPairedUserText() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        val v1 = MessageVariant(id = "v1", text = "版本一", model = "m1")
        val v2 = MessageVariant(id = "v2", text = "版本二", model = "m2")
        val userMsg = TheaterMessage(id = "u_keep", role = "user", text = "原本的用户台词")
        val asstMsg = TheaterMessage(
            id = "a_swipe", role = "assistant", text = "版本一", activeVariantId = "v1", variants = listOf(v1, v2),
        )
        h.state.update {
            it.copy(session = it.session.copy(theater = h.theater.copy(messages = listOf(userMsg, asstMsg))))
        }
        h.gateway.swipeSelect = { _, _, _ ->
            SwipeSelectResponse(
                ok = true, sessionId = "s", msgId = "a_swipe", activeVariantId = "v2",
                text = "版本二", model = "m2", variants = listOf(v1, v2),
                pairedUserMsgId = "u_keep", pairedUserText = "",
            )
        }

        h.send.selectMessageVariant(asstMsg, "v2")
        runCurrent()
        val updatedUser = h.theater.messages.first { it.id == "u_keep" }
        assertEquals("原本的用户台词", updatedUser.text)
        assertEquals("版本二", h.theater.messages.first { it.id == "a_swipe" }.text)
    }

    @Test fun localWorkspaceStandaloneTurnCompletionStillRefreshesUsageLedger() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        h.state.update {
            it.copy(
                connection = it.connection.copy(
                    workspace = Workspace.Local("device"),
                    standaloneMode = true,
                ),
            )
        }
        h.gateway.source = flowOf(
            ChatStreamEvent.Session("s", "", "u_local", "relay:p1:m1"),
            ChatStreamEvent.Delta("直连回复"),
            ChatStreamEvent.Done("s", "", "a_local", "直连回复", "relay:p1:m1", 10L, null),
        )
        h.send.sendMessage(null)
        runCurrent()
        assertEquals("Mac quota must stay skipped in standalone mode", 0, h.quotaRefreshes)
        assertEquals("Local usage ledger must refresh after local standalone turn", 1, h.ledgerRefreshes)
    }
}
