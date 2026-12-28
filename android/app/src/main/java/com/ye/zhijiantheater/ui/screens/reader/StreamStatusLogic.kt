package com.ye.zhijiantheater.ui.screens.reader

import com.ye.zhijiantheater.data.model.StreamStage
import com.ye.zhijiantheater.data.model.StreamingLiveState

enum class StreamHealth { LIVE, DELAYED, RECONNECTING }

data class StreamStatusPresentation(
    val health: StreamHealth,
    val waitingLabel: String,
    val headerLabel: String,
    val elapsedSec: Int,
)

fun computeStreamStatus(live: StreamingLiveState, nowMs: Long, heroineName: String): StreamStatusPresentation {
    val silence = if (live.lastPulseAtMs > 0L) (nowMs - live.lastPulseAtMs).coerceAtLeast(0L) else 0L
    val elapsed = when {
        live.serverElapsedMs > 0L && live.lastPulseAtMs > 0L -> live.serverElapsedMs + silence
        live.startedAtMs > 0L -> (nowMs - live.startedAtMs).coerceAtLeast(0L)
        else -> 0L
    }
    val seconds = (elapsed / 1000L).toInt()
    val quietSeconds = silence / 1000L
    fun warning(health: StreamHealth, label: String) = StreamStatusPresentation(health, label, label, seconds)

    if (live.reconnectAttempt > 0) {
        val maxAttempts = live.maxReconnectAttempts.coerceAtLeast(live.reconnectAttempt)
        return warning(StreamHealth.RECONNECTING, "连接中断 · 重连中 (${live.reconnectAttempt}/$maxAttempts) · ${seconds}s")
    }
    if (live.expectsGatewayPulse) {
        if (silence >= 25_000L) return warning(StreamHealth.RECONNECTING, "${quietSeconds}s 未收到网关脉搏 · 可能已断开")
        if (silence >= 12_000L) return warning(StreamHealth.DELAYED, "等待网关脉搏 (${quietSeconds}s) · ${seconds}s")
    }

    val label = live.status.ifBlank {
        when (live.stage) {
            StreamStage.STARTING -> "正在唤醒引擎…"
            StreamStage.LOADING_WORLD -> "正在加载世界书…"
            StreamStage.THINKING -> "${heroineName.ifBlank { "她" }}云端思考中…"
            StreamStage.TOOL -> "正在读取与核对设定…"
            StreamStage.WRITING -> "正在输出正文…"
        }
    }
    val waiting = if (seconds > 0) "$label · ${seconds}s" else label
    val header = when {
        live.text.isEmpty() -> waiting
        live.isResuming -> "续接中 · ${seconds}s"
        else -> "${seconds}s"
    }
    return StreamStatusPresentation(StreamHealth.LIVE, waiting, header, seconds)
}
