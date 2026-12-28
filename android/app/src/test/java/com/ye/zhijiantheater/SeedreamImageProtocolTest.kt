package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.relay.DirectImageClient
import com.ye.zhijiantheater.data.relay.DirectImageLogic
import com.ye.zhijiantheater.data.relay.DirectImageRequest
import com.ye.zhijiantheater.data.relay.LocalImagePresets
import com.ye.zhijiantheater.data.relay.LocalImageProtocol
import com.ye.zhijiantheater.data.relay.LocalImageRefPayload
import com.ye.zhijiantheater.data.relay.SeedreamImageLogic
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SeedreamImageProtocolTest {
    private val json = Json { ignoreUnknownKeys = true }
    private val validPng = buildMinimalValidPng(seed = 7)

    @Test fun bytePlusArkUsesV3GenerationsJsonRefs2kSizingAndWatermarkFalse() = runBlocking {
        val seenPaths = mutableListOf<String>()
        val seenBodies = mutableListOf<JsonObject>()
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            val req = chain.request()
            seenPaths += req.url.encodedPath
            if (req.method == "POST") {
                val buf = Buffer()
                req.body?.writeTo(buf)
                val bodyStr = buf.readUtf8()
                assertTrue("Ark must send JSON body, not multipart", bodyStr.trimStart().startsWith("{"))
                seenBodies += json.parseToJsonElement(bodyStr).jsonObject
                okJson(req, """{"data":[{"url":"https://tos.example.com/out.png"}]}""")
            } else {
                assertNull(req.header("Authorization"))
                Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                    .body(validPng.toResponseBody("image/png".toMediaType())).build()
            }
        }.build()

        val client = DirectImageClient(http, json, enforcePublicDownloadDns = false)
        val ref = LocalImageRefPayload("heroine", "h.png", "image/png", validPng, subjectName = "冯晓雯")
        val cases = listOf(
            Triple("landscape", "seedream-5-0-260128", "2496x1664"),
            Triple("square", "seedream-4-5-251128", "2048x2048"),
            Triple("portrait", "seedream-4-0-250828", "1440x3200"),
            Triple("landscape", "seedream-3-0-t2i-250415", "1536x1024"),
        )
        for ((aspect, model, expectedSize) in cases) {
            val refs = if (model.contains("seedream-3")) emptyList() else listOf(ref)
            val res = client.generateImage(
                DirectImageRequest(
                    protocol = LocalImageProtocol.OPENAI_IMAGES,
                    baseUrl = "https://ark.ap-southeast.bytepluses.com/api/v3",
                    apiKey = listOf("ark", "00000000", "0000", "0000", "0000", "000000000000", "test1").joinToString("-"),
                    model = model,
                    promptWithRefs = "ARK_WITH_REFS",
                    promptWithoutRefs = "ARK_NO_REFS",
                    aspect = aspect,
                    refs = refs,
                ),
            )
            assertEquals("image/png", res.mime)
            val body = seenBodies.last()
            assertEquals(expectedSize, body["size"]?.jsonPrimitive?.contentOrNull)
            assertEquals(false, body["watermark"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("disabled", body["sequential_image_generation"]?.jsonPrimitive?.contentOrNull)
            assertEquals("url", body["response_format"]?.jsonPrimitive?.contentOrNull)
            assertFalse("Ark must not send OpenAI n", body.containsKey("n"))
            assertFalse("4.5/4.0 reject output_format", body.containsKey("output_format"))
            if (refs.isNotEmpty()) {
                val imgs = body["image"] as? JsonArray
                assertEquals(1, imgs?.size)
                assertTrue(imgs?.first()?.jsonPrimitive?.contentOrNull.orEmpty().startsWith("data:image/png;base64,"))
                assertEquals("ARK_WITH_REFS", body["prompt"]?.jsonPrimitive?.contentOrNull)
            } else {
                assertFalse(body.containsKey("image"))
                assertEquals("ARK_NO_REFS", body["prompt"]?.jsonPrimitive?.contentOrNull)
            }
        }
        assertTrue(seenPaths.filter { it.startsWith("/api/") }.all { it == "/api/v3/images/generations" })
    }

    @Test fun genericSeedreamRelayUsesJsonRefsWhileHtmlErrorsAndArkKeysAreSanitized() = runBlocking {
        val seenPaths = mutableListOf<String>()
        var sentBody: JsonObject? = null
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            val req = chain.request()
            seenPaths += req.url.encodedPath
            if (req.method == "POST") {
                val buf = Buffer()
                req.body?.writeTo(buf)
                sentBody = json.parseToJsonElement(buf.readUtf8()).jsonObject
                okJson(req, """{"data":[{"url":"https://img.example.com/sb.png"}]}""")
            } else {
                Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                    .body(validPng.toResponseBody("image/png".toMediaType())).build()
            }
        }.build()

        val client = DirectImageClient(http, json, enforcePublicDownloadDns = false)
        val ref = LocalImageRefPayload("heroine", "h.png", "image/png", validPng, subjectName = "冯晓雯")
        val res = client.generateImage(
            DirectImageRequest(
                protocol = LocalImageProtocol.OPENAI_IMAGES,
                baseUrl = "https://relay.example.com/v1",
                apiKey = "dummy-seedream-token-123456",
                model = "[即梦]seedream-5.5",
                promptWithRefs = "SB_WITH_REF",
                promptWithoutRefs = "SB_NO_REF",
                aspect = "portrait",
                refs = listOf(ref),
            ),
        )
        assertEquals("image/png", res.mime)
        assertEquals("/v1/images/generations", seenPaths.first())
        assertEquals("1440x3200", sentBody?.get("size")?.jsonPrimitive?.contentOrNull)
        assertEquals(1, (sentBody?.get("image") as? JsonArray)?.size)

        val cf524 = "<!DOCTYPE html><html><title>relay.example.com | 524: A timeout occurred</title></html>"
        val err524 = DirectImageLogic.extractApiErrorMessage(cf524, 524, "sk-other", json)
        assertTrue(err524.contains("524"))
        assertTrue(err524.contains("未自动重试"))
        assertFalse(err524.contains("DOCTYPE", ignoreCase = true))

        val leakedArk = listOf("ark", "12345678", "aaaa", "bbbb", "cccc", "1234567890ab", "99999").joinToString("-")
        val arkErr = DirectImageLogic.extractApiErrorMessage(
            """{"error":{"message":"Unauthorized $leakedArk"}}""",
            401,
            "different-key",
            json,
        )
        assertFalse(arkErr.contains("12345678"))
        assertTrue(arkErr.contains("[REDACTED]"))
        val safeHost = "https://ark-acg-ap-southeast-1.tos-ap-southeast-1.volces.com"
        assertEquals(safeHost, com.ye.zhijiantheater.data.relay.redactSecret(safeHost, "other"))

        assertEquals(
            4,
            DirectImageLogic.referenceLimit(
                LocalImageProtocol.OPENAI_IMAGES,
                "https://ark.ap-southeast.bytepluses.com/api/v3",
                "seedream-5-0-260128",
            ),
        )
        assertEquals(
            4,
            DirectImageLogic.referenceLimit(
                LocalImageProtocol.OPENAI_IMAGES,
                "https://relay.example.com/v1",
                "[即梦]seedream-5.5",
            ),
        )
        assertTrue(SeedreamImageLogic.isArkImageHost("https://ark.cn-beijing.volces.com/api/v3"))
        assertFalse(SeedreamImageLogic.usesJsonGenerationsWithRefs("https://relay.example.com/v1", "[GPT]gpt-image-2.6"))
        assertTrue(LocalImagePresets.all.any { it.id == "byteplus_seedream" && it.defaultBaseUrl.endsWith("/api/v3") })
        assertTrue(LocalImagePresets.modelsForProtocol(LocalImageProtocol.OPENAI_IMAGES).any { it.first == "seedream-5-0-260128" })
        assertEquals(
            0,
            DirectImageLogic.referenceLimit(
                LocalImageProtocol.OPENAI_IMAGES,
                "https://ark.ap-southeast.bytepluses.com/api/v3",
                "seedream-3-0-t2i-250415",
            ),
        )

        // Bare Ark host & /api normalize to /api/v3 (never /v1)
        for (raw in listOf(
            "https://ark.ap-southeast.bytepluses.com",
            "https://ark.ap-southeast.bytepluses.com/",
            "https://ark.ap-southeast.bytepluses.com/api",
            "https://ark.ap-southeast.bytepluses.com/api/v3",
        )) {
            assertEquals(
                "https://ark.ap-southeast.bytepluses.com/api/v3/images/generations",
                DirectImageLogic.buildImageEndpointUrl(LocalImageProtocol.OPENAI_IMAGES, raw),
            )
            assertEquals(
                "https://ark.ap-southeast.bytepluses.com/api/v3/models",
                DirectImageLogic.buildImageEndpointUrl(LocalImageProtocol.OPENAI_IMAGES, raw, forModelsProbe = true),
            )
        }

        // Spoofed hostnames must never match official BytePlus/Volcengine Ark endpoints
        for (spoof in listOf(
            "https://evilbytepluses.com/v1",
            "https://bytepluses.com.evil.com/v1",
            "https://volces.com.evil.com/v1",
        )) {
            assertFalse("Must reject $spoof", SeedreamImageLogic.isArkImageHost(spoof))
            assertNull("Must not normalize $spoof to /api/v3", SeedreamImageLogic.resolveArkPrefix(spoof, ""))
        }

        val html502 = DirectImageLogic.extractApiErrorMessage("<!doctype html><html>502</html>", 502, "sk-x", json)
        assertTrue(html502.contains("502") && !html502.contains("html", ignoreCase = true))
        val html403 = DirectImageLogic.extractApiErrorMessage("<html>Forbidden</html>", 403, "sk-x", json)
        assertEquals("生图接口返回 HTTP 403", html403)
        val tooMany = runCatching {
            client.generateImage(
                DirectImageRequest(
                    protocol = LocalImageProtocol.OPENAI_IMAGES,
                    baseUrl = "https://ark.ap-southeast.bytepluses.com/api/v3",
                    apiKey = listOf("ark", "00000000", "0000", "0000", "0000", "000000000000", "test1").joinToString("-"),
                    model = "seedream-5-0-260128",
                    promptWithRefs = "P",
                    promptWithoutRefs = "P",
                    aspect = "landscape",
                    refs = List(5) { i -> ref.copy(subjectName = "C$i") },
                ),
            )
        }
        assertTrue(tooMany.isFailure)
    }

    private fun okJson(req: Request, body: String): Response =
        Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(200).message("OK")
            .body(body.toResponseBody("application/json".toMediaType())).build()
}
