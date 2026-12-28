package com.ye.zhijiantheater.data.network

import com.ye.zhijiantheater.data.model.MountReceipt
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

internal object TheaterWireMapper {
    fun decodeTheater(json: Json, raw: JsonObject): TheaterResponse {
        val response = json.decodeFromJsonElement(TheaterResponse.serializer(), raw)
        val rawMessages = raw["messages"] as? JsonArray ?: JsonArray(emptyList())
        if (response.activeSource == "desktop" || response.messages.isEmpty() || rawMessages.isEmpty()) {
            return response.copy(messages = response.messages.map { it.copy(mountReceipt = null, mountReceiptBoundMsgId = null) })
        }
        val messages = response.messages.mapIndexed { index, message ->
            val rawMessage = rawMessages.getOrNull(index) as? JsonObject
            val receipt = activeOrTopLevelReceipt(json, rawMessage, message.activeVariantId)
            if (message.role == "assistant" && TurnMessageKindLogic.isStory(message)) {
                message.copy(
                    mountReceipt = receipt,
                    mountReceiptBoundMsgId = receipt?.let { message.activeVariantId.ifBlank { message.id } },
                )
            } else {
                message.copy(mountReceipt = null, mountReceiptBoundMsgId = null)
            }
        }
        return response.copy(messages = messages)
    }

    private fun decodeReceipt(json: Json, raw: JsonElement?): MountReceipt? {
        if (raw == null || raw is JsonNull) return null
        return runCatching { json.decodeFromJsonElement(MountReceipt.serializer(), raw) }.getOrNull()
    }

    private fun activeOrTopLevelReceipt(json: Json, message: JsonObject?, activeVariantId: String): MountReceipt? {
        if (message == null) return null
        val variants = message["variants"] as? JsonArray
            ?: return decodeReceipt(json, message["mountReceipt"])
        val hasVariantReceipts = variants.any { element ->
            (element as? JsonObject)?.get("mountReceipt") != null
        }
        if (!hasVariantReceipts) return decodeReceipt(json, message["mountReceipt"])
        if (variants.isEmpty() || activeVariantId.isBlank()) return null
        val active = variants.firstOrNull { element ->
            val variant = element as? JsonObject ?: return@firstOrNull false
            variant["id"]?.jsonPrimitive?.contentOrNull == activeVariantId
        } as? JsonObject ?: return null
        return decodeReceipt(json, active["mountReceipt"])
    }
}
