package com.ye.zhijiantheater.data.model

enum class RequestVerifyStatus(val wire: String) {
    COMPLETED("completed"),
    INTERRUPTED("interrupted"),
    FAILED("failed"),
    ROLLED_BACK("rolled_back"),
    RUNNING("running"),
    ACCEPTED_INCOMPLETE("accepted_incomplete"),
    NOT_FOUND("not_found"),
    UNKNOWN("unknown"),
    UNRECOGNIZED("unknown");

    companion object {
        // 未识别状态只在日志中归为 unknown，不能据此判定请求未送达。
        fun fromWire(raw: String): RequestVerifyStatus =
            entries.firstOrNull { it != UNRECOGNIZED && it.wire == raw } ?: UNRECOGNIZED
    }
}

enum class TurnMode(val wire: String) {
    NORMAL("normal"),
    SWIPE("swipe"),
    EDIT_LAST("edit_last");

    val isReplacing: Boolean get() = this == SWIPE || this == EDIT_LAST

    companion object {
        fun fromWire(raw: String): TurnMode = fromWireOrNull(raw) ?: NORMAL

        fun fromWireOrNull(raw: String): TurnMode? = entries.firstOrNull { it.wire == raw }
    }
}

enum class SessionSource(val wire: String) {
    APP("app"),
    LOCAL("local"),
    DESKTOP("desktop"),
    UNKNOWN("");

    val isWritableDeviceSource: Boolean get() = this == APP || this == LOCAL

    companion object {
        fun fromWire(raw: String): SessionSource = entries.firstOrNull { it.wire == raw } ?: UNKNOWN

        fun forSessionId(sessionId: String): SessionSource = if (sessionId.startsWith("local_")) LOCAL else APP
    }
}
