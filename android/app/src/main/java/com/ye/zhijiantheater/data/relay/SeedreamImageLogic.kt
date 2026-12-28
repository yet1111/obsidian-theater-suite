package com.ye.zhijiantheater.data.relay

import java.net.URI
import java.util.Base64
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

object SeedreamImageLogic {
    private val htmlDocRegex = Regex("""^\s*(?:<!doctype\s+html\b|<html\b)""", RegexOption.IGNORE_CASE)

    fun isArkImageHost(baseUrl: String): Boolean {
        val host = parseHost(baseUrl)
        return host == "bytepluses.com" || host.endsWith(".bytepluses.com") ||
            host == "volces.com" || host.endsWith(".volces.com")
    }

    fun isSeedreamModel(model: String): Boolean =
        model.contains("seedream", ignoreCase = true)

    fun isTextOnlySeedreamModel(model: String): Boolean =
        model.contains("seedream-3", ignoreCase = true) && model.contains("t2i", ignoreCase = true)

    fun resolveArkPrefix(baseUrl: String, basePath: String): String? {
        if (!isArkImageHost(baseUrl)) return null
        val clean = basePath.trimEnd('/')
        return if (clean.isEmpty() || clean.equals("/api", ignoreCase = true)) "/api/v3" else null
    }

    fun usesJsonGenerationsWithRefs(baseUrl: String, model: String): Boolean =
        isArkImageHost(baseUrl) || (isSeedreamModel(model) && !isTextOnlySeedreamModel(model))

    fun resolveSeedreamImageSize(baseUrl: String, model: String, aspect: String): String? {
        val cleanAspect = ScenePromptLogic.normalizeAspect(aspect)
        if (isArkImageHost(baseUrl)) {
            if (model.contains("seedream-3", ignoreCase = true)) {
                return when (cleanAspect) {
                    "portrait" -> "1024x1536"
                    "square" -> "1024x1024"
                    else -> "1536x1024"
                }
            }
            return when (cleanAspect) {
                "portrait" -> "1440x3200"
                "square" -> "2048x2048"
                else -> "2496x1664"
            }
        }
        if (isSeedreamModel(model) && !isTextOnlySeedreamModel(model)) {
            return when (cleanAspect) {
                "portrait" -> "1440x3200"
                "square" -> "1024x1024"
                else -> "1536x1024"
            }
        }
        return null
    }

    fun buildJsonGenerationsBody(
        baseUrl: String,
        model: String,
        prompt: String,
        size: String,
        refs: List<LocalImageRefPayload>,
    ): JsonObject {
        val ark = isArkImageHost(baseUrl)
        return buildJsonObject {
            put("model", model)
            put("prompt", prompt)
            put("size", size)
            if (ark) {
                put("sequential_image_generation", "disabled")
                put("response_format", "url")
                put("watermark", false)
            } else {
                put("n", 1)
            }
            if (refs.isNotEmpty()) {
                put(
                    "image",
                    buildJsonArray {
                        for (ref in refs) {
                            val b64 = Base64.getEncoder().encodeToString(ref.bytes)
                            add(JsonPrimitive("data:${ref.mime};base64,$b64"))
                        }
                    },
                )
            }
        }
    }

    fun formatHtmlGatewayError(rawText: String, statusCode: Int): String? {
        if (!htmlDocRegex.containsMatchIn(rawText)) return null
        return when (statusCode) {
            524 -> "中转网关等待出图超时（HTTP 524），上游可能仍在出图或已计费，未自动重试，请先核对后台记录"
            502, 503, 504 -> "中转生图网关暂时不可用（HTTP $statusCode），未自动重试，请稍后再试"
            else -> "生图接口返回 HTTP $statusCode"
        }
    }

    private fun parseHost(baseUrl: String): String =
        runCatching { URI(baseUrl.trim()).host.orEmpty().lowercase() }.getOrDefault("")
}
