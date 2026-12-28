package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.RequestStatusResponse
import com.ye.zhijiantheater.data.model.RequestVerifyStatus
import com.ye.zhijiantheater.data.model.SendReceipt
import com.ye.zhijiantheater.data.model.SendReceiptStatus
import com.ye.zhijiantheater.data.model.SessionSource
import com.ye.zhijiantheater.data.model.TurnMode
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.ui.SendReceiptStateMachine
import com.ye.zhijiantheater.ui.StreamTurnOutcome
import com.ye.zhijiantheater.ui.StreamTurnSpec
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
internal class TurnProtocolEnumsAndRatchetTest : LocalPromptReplayFixture() {
    @Test fun verificationStatesKeepTheirWireAndReceiptSemantics() {
        val cases = mapOf(
            "completed" to RequestVerifyStatus.COMPLETED,
            "interrupted" to RequestVerifyStatus.INTERRUPTED,
            "failed" to RequestVerifyStatus.FAILED,
            "rolled_back" to RequestVerifyStatus.ROLLED_BACK,
            "running" to RequestVerifyStatus.RUNNING,
            "accepted_incomplete" to RequestVerifyStatus.ACCEPTED_INCOMPLETE,
            "not_found" to RequestVerifyStatus.NOT_FOUND,
            "unknown" to RequestVerifyStatus.UNKNOWN,
            "queued_v2" to RequestVerifyStatus.UNRECOGNIZED,
        )
        assertEquals(RequestVerifyStatus.entries.toSet(), cases.values.toSet())
        for ((raw, status) in cases) {
            assertEquals(raw, status, RequestVerifyStatus.fromWire(raw))
            assertEquals(if (raw == "queued_v2") "unknown" else raw, status.wire)
            val next = when (raw) {
                "completed", "interrupted" -> null
                "failed", "rolled_back" -> SendReceiptStatus.FAILED_RETRYABLE
                else -> SendReceiptStatus.NEEDS_VERIFICATION
            }
            val missing = raw == "unknown" || raw == "not_found"
            val wasAccepted = raw in listOf("running", "completed", "accepted_incomplete")
            with(SendReceiptStateMachine) {
                assertEquals(raw, next, afterStatus(status))
                assertEquals(raw, next, afterStatus(raw))
                assertEquals(raw, missing, isNotFoundStatus(status))
                assertEquals(raw, missing, isNotFoundStatus(raw))
                assertEquals(raw, wasAccepted, accepted(status))
                assertEquals(raw, wasAccepted, accepted(raw))
            }
        }
        for (raw in listOf("", "UNKNOWN", " unknown")) {
            assertEquals(RequestVerifyStatus.UNRECOGNIZED, RequestVerifyStatus.fromWire(raw))
        }
    }

    private fun receipt() = SendReceipt(
        "request", "p", "s", "local", "原句", SendReceiptStatus.NEEDS_VERIFICATION, attachedOneShotNote = "慢一些",
    )

    @Test fun futureStatusPausesAt36InsteadOfLettingTheClientResendAt12() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        h.receipts.storeReceipt(receipt())
        var polls = 0
        h.gateway.verify = {
            polls++
            RequestStatusResponse(ok = true, requestId = it, status = "queued_v2")
        }
        h.receipts.scheduleAutoVerify("request")
        advanceTimeBy(12 * 2_500L)
        runCurrent()
        assertEquals(12, polls)
        assertEquals(SendReceiptStatus.NEEDS_VERIFICATION, h.receipt().status)
        advanceTimeBy(25 * 2_500L)
        runCurrent()
        assertEquals(36, polls)
        assertEquals(SendReceiptStatus.NEEDS_VERIFICATION, h.receipt().status)
        assertEquals("自动核验已暂停，请点击手动核验或刷新", h.receipt().errorDetail)
        assertEquals("慢一些", h.receipt().attachedOneShotNote)
        assertEquals(h.receipt(), h.gateway.disk.getValue("p").single())
    }

    @Test fun futureStatusBreaksTheConsecutiveNotFoundCount() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        h.receipts.storeReceipt(receipt())
        var polls = 0
        h.gateway.verify = {
            polls++
            val wire = when (polls) {
                in 1..11 -> "unknown"
                12 -> "queued_v2"
                else -> "not_found"
            }
            RequestStatusResponse(ok = true, requestId = it, status = wire)
        }
        h.receipts.scheduleAutoVerify("request")
        advanceTimeBy(23 * 2_500L)
        runCurrent()
        assertEquals(23, polls)
        assertEquals(SendReceiptStatus.NEEDS_VERIFICATION, h.receipt().status)
        advanceTimeBy(2_500L)
        runCurrent()
        assertEquals(24, polls)
        assertEquals(SendReceiptStatus.FAILED_RETRYABLE, h.receipt().status)
    }

    @Test fun modesSupportStrictLocalValidationAndPreserveRawOptions() {
        val spec = StreamTurnSpec(receipt())
        assertEquals("normal", spec.mode)
        val modes = mapOf("normal" to TurnMode.NORMAL, "swipe" to TurnMode.SWIPE, "edit_last" to TurnMode.EDIT_LAST)
        for ((wire, mode) in modes) {
            assertEquals(wire, mode.wire)
            assertEquals(mode, TurnMode.fromWireOrNull(wire))
            assertEquals(mode, TurnMode.fromWire(wire))
            assertEquals(mode, spec.copy(mode = wire).turnMode)
            assertEquals(wire != "normal", mode.isReplacing)
        }
        for (wire in listOf("", "SWIPE", " normal", "other")) {
            assertNull(TurnMode.fromWireOrNull(wire))
            assertEquals(TurnMode.NORMAL, TurnMode.fromWire(wire))
            assertEquals(wire, spec.copy(mode = wire).mode)
            assertFalse(spec.copy(mode = wire).isExplicitNormal)
        }
    }

    @Test fun unknownModeIsSentUnchangedWithoutApplyingNormalAckOrPartialText() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        val spec = StreamTurnSpec(receipt(), mode = "future_mode")
        h.gateway.source = flow {
            assertEquals(spec.mode, h.gateway.options.getValue("request").mode)
            emit(ChatStreamEvent.Session("s", "", "server", "model"))
            assertEquals(spec.receipt.localMsgId, h.theater.messages.last().id)
            emit(ChatStreamEvent.Cancelled("s", "未确认的半句"))
        }
        val outcome = h.send.executeStreamTurn(spec)
        assertTrue(outcome is StreamTurnOutcome.Completed && outcome.cancelled)
        assertTrue("stream:原句:future_mode" in h.gateway.calls)
        assertFalse(h.theater.messages.any { it.text == "未确认的半句" })
        h.assertReleased()
    }

    @Test fun invalidLocalModeRejectsBothStoryAndArchiveBeforeDispatch() = runBlocking {
        val dao = ChapterDao("book1", "local:test")
        seedBook(dao)
        val (http, requests) = httpClient { _, _ -> error("非法模式不得发起生成") }
        val (engine, creds) = createEngine(dao, MemoryPromptReplayDao(), http)
        val sid = requireNotNull(engine.createLocalSession("p1", "模式检查", relayModel(creds), "").session).id
        for ((index, text) in listOf("开门", "((存档))").withIndex()) {
            val id = "invalid_$index"
            val events = engine.streamLocalTurn("p1", sid, text, requestId = id, mode = "future_mode").toList()
            val failure = events.single() as ChatStreamEvent.Error
            assertEquals("不支持的本地回合模式", failure.message)
            assertTrue(failure.rolledBack)
            assertEquals("failed", engine.getLocalRequestStatus("p1", sid, id).status)
        }
        assertTrue(requests.isEmpty())
    }

    @Test fun deviceSourcesAndSessionIdsAreExactMatches() {
        val sources = mapOf("local" to SessionSource.LOCAL, "app" to SessionSource.APP, "desktop" to SessionSource.DESKTOP)
        for ((wire, source) in sources) {
            assertEquals(wire, source.wire)
            assertEquals(source, SessionSource.fromWire(wire))
            assertEquals(wire != "desktop", source.isWritableDeviceSource)
        }
        assertEquals("", SessionSource.UNKNOWN.wire)
        for (wire in listOf("", "future", "LOCAL", "local_1")) {
            assertEquals(SessionSource.UNKNOWN, SessionSource.fromWire(wire))
            assertFalse(SessionSource.fromWire(wire).isWritableDeviceSource)
        }
        assertEquals(SessionSource.LOCAL, SessionSource.forSessionId("local_1"))
        for (id in listOf("", "local", "xlocal_1", "LOCAL_1", "s")) {
            assertEquals(SessionSource.APP, SessionSource.forSessionId(id))
        }
    }

    @Test fun commentsStringsAndCharBracesCannotCloseOrInventFunctions() {
        val quotes = "\"\"\""
        val code = """
            // fun fake() {
            fun real() {
                /* } /* nested { */ fun buried() { */
                val braces = listOf('{', '}', '}', '\'')
                val text = "a \" } // { fun hidden() {"
                val block = ${quotes}
                    } fun fake() {
                ${quotes}
                // }
            }
        """.trimIndent()
        val body = KotlinSourceRatchetScanner.scan(code).single()
        assertEquals("real", body.name)
        assertEquals(2, body.startLine)
        assertEquals(9, body.lineCount)
    }

    @Test fun bodylessDeclarationsAndShortExpressionsNeverStealTheNextBlock() {
        val code = """
            fun interface Callback { fun onClick() }
            abstract class Base {
                abstract fun noResult()
                protected constructor() { }
                abstract fun empty(
                    arg: String
                ): List<String>
                init { println("init") }
                fun expression() = 42
                fun <T : () -> Unit> T.invokeNow() {
                    this()
                }
                val x = lazy { 42 }
                fun actual(block: () -> Unit = { }) {
                    fun inner() { block() }
                }
            }
        """.trimIndent()
        val bodies = KotlinSourceRatchetScanner.scan(code).associate { it.name to it.lineCount }
        assertEquals(mapOf("invokeNow" to 3, "actual" to 3, "inner" to 1), bodies)
    }

    @Test fun multilineExpressionsRespectBranchesOperatorsAndFollowingDeclarations() {
        val code = """
            fun select(ok: Boolean) =
                if (ok)
                    1 else 2
            fun combine() = 1 or
                2
            fun load() = run {
                "value ${'$'}{listOf("}").joinToString()}"
            }
            fun short() = 1
            fun after() {}
        """.trimIndent().replace("\n", "\r\n")
        val bodies = KotlinSourceRatchetScanner.scan(code).associate { it.name to it.lineCount }
        assertEquals(mapOf("select" to 3, "combine" to 2, "load" to 3, "after" to 1), bodies)
    }

    @Test fun functionLengthIncludesTheSignatureAndClosingLineExactlyOnce() {
        fun source(name: String, n: Int) = "fun $name(\n) {\n" + "    // body\n".repeat(n - 3) + "}\n"
        val bodies = KotlinSourceRatchetScanner.scan(source("limit", 150) + source("over", 151))
        assertEquals(listOf(150, 151), bodies.map { it.lineCount })
        val long = bodies.single { it.lineCount > 150 }
        assertEquals("over", long.name)
        assertEquals(151, long.startLine)
    }
}
