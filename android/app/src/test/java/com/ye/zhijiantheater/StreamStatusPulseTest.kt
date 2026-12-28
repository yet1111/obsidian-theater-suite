package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.StreamStage
import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.ui.StreamCursorReducer
import com.ye.zhijiantheater.ui.screens.reader.StreamHealth
import com.ye.zhijiantheater.ui.screens.reader.computeStreamStatus
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.network.parseSseEvent
import com.ye.zhijiantheater.ui.StreamingCoordinator
import java.io.IOException
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamStatusPulseTest {
    private fun assertForeignFrameIgnored(event: ChatStreamEvent) {
        val live = StreamingLiveState(
            active = true, taskId = "current", lastSeq = 4, stage = StreamStage.TOOL, status = "核对设定",
            lastPulseAtMs = 1000L, serverElapsedMs = 500L, hotPool = true, reconnectAttempt = 1,
        )
        assertFalse(StreamCursorReducer.accepts(live, event))
        assertSame(live, StreamCursorReducer.reduce(live, event, 9000L))
        assertTrue(StreamCursorReducer.accepts(live.copy(taskId = ""), event))
        assertTrue(StreamCursorReducer.accepts(live.copy(taskId = "other"), event))
    }

    @Test fun foreignPingCannotRefreshTaskOrClearRetry() {
        assertForeignFrameIgnored(ChatStreamEvent.Ping("other", "thinking", "旧任务", 7000L))
    }

    @Test fun foreignSessionCannotReplaceTaskEvenWithNewerSequence() {
        assertForeignFrameIgnored(ChatStreamEvent.Session("s", "", "", "m", taskId = "other", seq = 5))
    }

    @Test fun foreignSnapshotCannotReplaceBufferAtEqualSequence() {
        assertForeignFrameIgnored(ChatStreamEvent.Snapshot("other", "s", "r", "m", "旧正文", "", 4))
    }

    @Test fun localSessionKeepsThinkingAndWritingThroughGatewaySilenceThresholds() = runTest {
        val stream = StreamingCoordinator({}, {}, { null }, { _, _, _, _ -> emptyFlow() }, {})
        stream.prepare("p", "local_book")
        assertLiveWithoutGateway(stream.liveState.value)
        stream.collect("p", "local_book", "r", flow {
            emit(ChatStreamEvent.Status("thinking", "构思中"))
            emit(ChatStreamEvent.Delta("正文"))
            emit(ChatStreamEvent.Cancelled("local_book", "正文", 1))
        }) { if (stream.liveState.value.active) assertLiveWithoutGateway(stream.liveState.value) }
    }

    @Test fun standaloneSendDoesNotExpectGatewayEvenWithoutLocalPrefix() = runTest {
        val h = Phase2SendOrchestratorTest.Harness(this)
        val state = h.state.value
        h.state.value = state.copy(connection = state.connection.copy(standaloneMode = true))
        h.gateway.source = flow {
            emit(ChatStreamEvent.Session("s", "", "u", "m"))
            emit(ChatStreamEvent.Status("thinking", "构思中"))
            kotlinx.coroutines.awaitCancellation()
        }
        h.send.sendMessage("继续")
        testScheduler.runCurrent()
        assertEquals(StreamStage.THINKING, h.streaming.liveState.value.stage)
        assertLiveWithoutGateway(h.streaming.liveState.value)
    }

    private fun assertLiveWithoutGateway(live: StreamingLiveState) {
        assertTrue(live.active)
        for (seconds in listOf(12, 25, 60)) {
            val status = computeStreamStatus(live, live.lastPulseAtMs + seconds * 1000L, "")
            assertEquals(StreamHealth.LIVE, status.health)
            assertFalse("网关脉搏" in status.waitingLabel || "网关脉搏" in status.headerLabel)
            assertEquals(seconds + (live.lastPulseAtMs - live.startedAtMs).toInt() / 1000, status.elapsedSec)
        }
    }

    @Test fun reconnectAndIdlessPulseOnlyUpdateLiveState() = runTest {
        var attempts = 0
        var saves = 0
        lateinit var coordinator: StreamingCoordinator
        coordinator = StreamingCoordinator(
            saveCursor = { saves++ },
            clearSavedCursor = {},
            readCursor = { null },
            resumeStream = { _, _, _, seq ->
                flow {
                    assertEquals(0, seq)
                    if (++attempts <= 2) throw IOException("offline")
                    val ping = requireNotNull(parseSseEvent("ping", """{"stage":"thinking","label":"恢复"}"""))
                    emit(ping)
                    val restored = coordinator.liveState.value
                    assertEquals(0, restored.reconnectAttempt)
                    assertFalse(restored.isResuming)
                    assertEquals(StreamStage.THINKING, restored.stage)
                    assertEquals(0, saves)
                    emit(ChatStreamEvent.Cancelled("s", "", 1))
                }
            },
            resolveConnection = {
                val live = coordinator.liveState.value
                assertTrue(live.isResuming)
                assertEquals(attempts, live.reconnectAttempt)
                assertEquals(5, live.maxReconnectAttempts)
                assertEquals("连接中断 · 正在重连 ($attempts/5)…", live.status)
            },
        )
        coordinator.collect("p", "s", "r", emptyFlow(), taskId = "tsk_test") {}
        assertEquals(3, attempts)
        assertEquals(0, saves)
    }

    @Test fun acceptedEventsRefreshLivenessAndStaleEventsKeepThePreviousClock() {
        val events = listOf(
            ChatStreamEvent.Session("s", "", "", "m", seq = 2),
            ChatStreamEvent.Status("tool", "正在调用 read_file", 2, true, "read_file"),
            ChatStreamEvent.Snapshot("t", "s", "", "", "重放", "设定", 2),
            ChatStreamEvent.Delta("正文", 2),
            ChatStreamEvent.Ping(stage = "thinking"),
        )
        val state = StreamingLiveState(lastSeq = 1, reconnectAttempt = 2, isResuming = true)
        events.forEach { event ->
            val live = StreamCursorReducer.reduce(state, event, 1000L)
            assertEquals(1000L, live.startedAtMs)
            assertEquals(1000L, live.lastPulseAtMs)
            assertEquals(0, live.reconnectAttempt)
            assertFalse(live.isResuming)
            val later = StreamCursorReducer.reduce(live, ChatStreamEvent.Ping(), 2000L)
            assertEquals(1000L, later.startedAtMs)
            assertEquals(2000L, later.lastPulseAtMs)
            assertSame(later, StreamCursorReducer.reduce(later, ChatStreamEvent.Delta("旧", 1), 3000L))
        }
    }

    @Test fun snapshotAndDeltaProtectWritingFromLateThinkingPulse() {
        val state = StreamingLiveState(stage = StreamStage.TOOL, hotPool = true, lastSeq = 4)
        val legacy = StreamCursorReducer.reduce(state, ChatStreamEvent.Status("unknown", "工具", 5), 1000L)
        assertEquals(StreamStage.TOOL, legacy.stage)
        assertTrue(legacy.hotPool)
        val snapshot = ChatStreamEvent.Snapshot("t", "s", "", "", "正文", "", 6)
        for (event in listOf(snapshot, ChatStreamEvent.Delta("正文", 6))) {
            val writing = StreamCursorReducer.reduce(legacy, event, 2000L)
            assertEquals(StreamStage.WRITING, writing.stage)
            val ping = ChatStreamEvent.Ping(stage = "thinking", label = "思考中", elapsedMs = 18200L)
            val live = StreamCursorReducer.reduce(writing, ping, 3000L)
            assertEquals(0, StreamCursorReducer.sequence(ping))
            assertEquals(6, live.lastSeq)
            assertEquals("正文", live.text)
            assertEquals("", live.status)
            assertEquals(StreamStage.WRITING, live.stage)
            assertFalse(live.hotPool)
            assertEquals(18200L, live.serverElapsedMs)
            assertEquals(18200L, StreamCursorReducer.reduce(live, ping.copy(elapsedMs = 100L), 4000L).serverElapsedMs)
        }
    }

    @Test fun reattachingSameTaskRenewsSilenceWindowAndRetainsElapsedAndText() = runTest {
        lateinit var coordinator: StreamingCoordinator
        var attachment = 0
        var previous = StreamingLiveState()
        coordinator = StreamingCoordinator(
            saveCursor = {}, clearSavedCursor = {}, readCursor = { null }, resolveConnection = {},
            resumeStream = { _, _, _, _ ->
                flow {
                    if (++attachment == 1) {
                        emit(ChatStreamEvent.Ping(elapsedMs = 18000L))
                        emit(ChatStreamEvent.Delta("正文", 1))
                        previous = coordinator.liveState.value
                        throw kotlinx.coroutines.CancellationException("detach")
                    }
                    val current = coordinator.liveState.value
                    assertEquals(previous.startedAtMs, current.startedAtMs)
                    assertEquals(previous.text, current.text)
                    assertTrue(current.serverElapsedMs >= previous.serverElapsedMs + current.lastPulseAtMs - previous.lastPulseAtMs)
                    emit(ChatStreamEvent.Cancelled("s", "", 2))
                }
            },
        )
        try {
            coordinator.collect("p", "s", "r", emptyFlow(), taskId = "tsk_keep") {}
        } catch (expected: kotlinx.coroutines.CancellationException) {
            assertEquals("detach", expected.message)
        }
        // Production records wall time, while runTest advances only its coroutine scheduler.
        Thread.sleep(10)
        coordinator.prepare("p", "s", taskId = "tsk_keep", preserveBuffer = true)
        assertTrue(coordinator.liveState.value.lastPulseAtMs > previous.lastPulseAtMs)
        coordinator.collect("p", "s", "r", emptyFlow(), taskId = "tsk_keep", afterSeq = 1) {}
    }

    @Test fun numberedEventsKeepServerStopwatchMovingBetweenPulses() {
        val ping = ChatStreamEvent.Ping(stage = "thinking", elapsedMs = 18200L)
        val waiting = StreamCursorReducer.reduce(StreamingLiveState(), ping, 1000L)
        val before = computeStreamStatus(waiting, 3200L, "").elapsedSec
        val writing = StreamCursorReducer.reduce(waiting, ChatStreamEvent.Delta("正", 1), 3200L)
        assertEquals(before, computeStreamStatus(writing, 3200L, "").elapsedSec)
        assertEquals(21, computeStreamStatus(writing, 4200L, "").elapsedSec)
    }

    @Test fun sessionAfterBackoffDropsTheStaleReconnectLabel() {
        val disconnected = StreamingLiveState(
            isResuming = true, reconnectAttempt = 1, status = "连接中断 · 正在重连 (1/5)…", stage = StreamStage.THINKING,
        )
        val session = ChatStreamEvent.Session("s", "", "", "", seq = 2)
        val recovered = StreamCursorReducer.reduce(disconnected, session, 2000L)
        assertEquals("她云端思考中…", computeStreamStatus(recovered, 2000L, "").waitingLabel)
    }

    @Test fun liveStageFallbacksAndCompactHeaderRespectTaskTime() {
        val labels = listOf("正在唤醒引擎…", "正在加载世界书…", "小雨云端思考中…", "正在读取与核对设定…", "正在输出正文…")
        StreamStage.entries.zip(labels).forEach { (stage, label) ->
            assertEquals(stage, StreamStage.fromWire(stage.name.lowercase()))
            val status = computeStreamStatus(StreamingLiveState(stage = stage, startedAtMs = 1000L), 3500L, "小雨")
            assertEquals(StreamHealth.LIVE, status.health)
            assertEquals("$label · 2s", status.waitingLabel)
            assertEquals(status.waitingLabel, status.headerLabel)
        }
        val live = StreamingLiveState(status = "正在翻阅设定", serverElapsedMs = 18200L, lastPulseAtMs = 1000L)
        assertEquals("正在翻阅设定 · 19s", computeStreamStatus(live, 2100L, "").headerLabel)
        assertEquals("18s", computeStreamStatus(live.copy(text = "正"), 900L, "").headerLabel)
        assertEquals("续接中 · 19s", computeStreamStatus(live.copy(text = "正", isResuming = true), 2100L, "").headerLabel)
        assertEquals("正在唤醒引擎…", computeStreamStatus(StreamingLiveState(), 500L, "").waitingLabel)
    }

    @Test fun silenceThresholdsAndExplicitRetriesOverrideCompactHeader() {
        for (text in listOf("", "正文")) {
            val live = StreamingLiveState(text = text, startedAtMs = 1000L, lastPulseAtMs = 2000L, isResuming = true)
            assertEquals(StreamHealth.LIVE, computeStreamStatus(live, 13999L, "").health)
            val delayed = computeStreamStatus(live, 14000L, "")
            assertEquals(StreamHealth.DELAYED, delayed.health)
            assertEquals("等待网关脉搏 (12s) · 13s", delayed.waitingLabel)
            assertEquals(delayed.waitingLabel, delayed.headerLabel)
            assertEquals(StreamHealth.DELAYED, computeStreamStatus(live, 26999L, "").health)
            val silent = computeStreamStatus(live, 27000L, "")
            assertEquals(StreamHealth.RECONNECTING, silent.health)
            assertEquals("25s 未收到网关脉搏 · 可能已断开", silent.headerLabel)
            val retry = computeStreamStatus(live.copy(reconnectAttempt = 2, maxReconnectAttempts = 1), 27000L, "")
            assertEquals(StreamHealth.RECONNECTING, retry.health)
            assertEquals("连接中断 · 重连中 (2/2) · 26s", retry.headerLabel)
            assertEquals(retry.headerLabel, retry.waitingLabel)
        }
    }
}
