package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.SendReceipt
import com.ye.zhijiantheater.data.model.SendReceiptStatus
import kotlinx.serialization.Serializable

class GatewaySwitchedException(message: String = "网关已切换") : Exception(message)

enum class RepoSource { Gateway, ResponseCache, Vault }

data class RepoResult<T>(
    val data: T,
    val source: RepoSource = RepoSource.Gateway,
    val offlineError: String? = null,
) {
    val fromCache get() = source != RepoSource.Gateway
}

// The frozen UI receipt deliberately has no serialization annotation; persist via this internal DTO.
@Serializable
internal data class StoredReceipt(
    val requestId: String,
    val projectId: String,
    val sessionId: String,
    val localMsgId: String,
    val text: String,
    val status: String,
    val errorDetail: String = "",
    val attachedOneShotNote: String = "",
) {
    fun toReceipt(): SendReceipt = SendReceipt(requestId, projectId, sessionId, localMsgId, text,
        runCatching { SendReceiptStatus.valueOf(status) }.getOrDefault(SendReceiptStatus.NEEDS_VERIFICATION),
        errorDetail, attachedOneShotNote)
    companion object {
        fun from(r: SendReceipt) = StoredReceipt(r.requestId, r.projectId, r.sessionId, r.localMsgId,
            r.text, r.status.name, r.errorDetail, r.attachedOneShotNote)
    }
}

@Serializable
data class StreamSendOptions(
    val mode: String = "normal",
    val targetMsgId: String? = null,
    val targetUserMsgId: String? = null,
    val model: String = "",
)

/** Shared by Room persistence and the controller; deliberately independent of Android. */
object CustomActionPhrases {
    val defaults: List<String> = listOf("轻叹了口气", "垂眼看她", "伸手接过", "停顿片刻")

    fun sanitize(phrase: String): String {
        var text = phrase.trim()
        while (text.length >= 2 &&
            ((text.startsWith('(') && text.endsWith(')')) || (text.startsWith('（') && text.endsWith('）')))) {
            text = text.substring(1, text.lastIndex).trim()
        }
        val clipped = text.take(24)
        return (if (clipped.lastOrNull()?.isHighSurrogate() == true) clipped.dropLast(1) else clipped).trim()
    }

    fun normalize(phrases: List<String>): List<String> =
        phrases.asSequence().map(::sanitize).filter(String::isNotBlank).distinct().take(12).toList()

    fun withDefaults(phrases: List<String>): List<String> = normalize(phrases).ifEmpty { defaults }
}
