package com.ye.zhijiantheater.data.network

import com.ye.zhijiantheater.data.model.SceneGenerateResponse
import com.ye.zhijiantheater.data.model.SceneProgress
import com.ye.zhijiantheater.data.model.SceneProgressFeed
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink

private const val UNKNOWN_RESULT = "生图连接中断，结果尚未确认。请先查看剧照册，避免重复扣费"

internal class UnconfirmedSceneException(cause: Throwable? = null) : IOException(UNKNOWN_RESULT, cause)

/** No failover or retry, including OkHttp's follow-up for HTTP 503 with Retry-After: 0. */
internal class GatewaySceneRequest(private val transport: GatewayTransport) {
    private val json = transport.json
    private val client = transport.httpClient.newBuilder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(360, TimeUnit.SECONDS)
        .callTimeout(360, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build()

    suspend fun send(body: JsonObject): SceneGenerateResponse = withContext(Dispatchers.IO) {
        val bytes = json.encodeToString(JsonObject.serializer(), body).toByteArray()
        val request = Request.Builder()
            .url(transport.activeBaseUrl.value.trimEnd('/') + "/__app_api/scene/generate")
            .header("Accept", "text/event-stream")
            .post(object : RequestBody() {
                override fun contentType() = transport.mediaTypeJson
                override fun contentLength() = bytes.size.toLong()
                override fun isOneShot() = true
                override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
            })
            .build()
        val feed = currentCoroutineContext()[SceneProgressFeed]
        try {
            transport.executeStream(client.newCall(request)) { decode(it, feed) }
        } catch (err: IOException) {
            if (err is GatewayAuthException || err is GatewayHttpException || err is SseFrameLimitException) throw err
            throw UnconfirmedSceneException(err)
        } catch (err: SerializationException) {
            throw UnconfirmedSceneException(err)
        }
    }

    private suspend fun decode(response: Response, feed: SceneProgressFeed?): SceneGenerateResponse {
        if (response.code == 401 || response.code == 403) {
            throw GatewayAuthException("网关密钥无效或已更换，请重新配对")
        }
        val type = response.header("Content-Type").orEmpty().substringBefore(';').trim()
        if (!response.isSuccessful || !type.equals("text/event-stream", ignoreCase = true)) {
            val raw = response.readTextLimited(MAX_GATEWAY_JSON_BYTES)
            if (response.isSuccessful) return json.decodeFromString<SceneGenerateResponse>(raw)
            return try {
                json.decodeFromString<SceneGenerateResponse>(raw)
            } catch (err: SerializationException) {
                throw GatewayHttpException("剧照请求失败（HTTP ${response.code}）")
            }
        }
        val source = response.body?.source() ?: throw IOException(UNKNOWN_RESULT)
        // A new gateway sends a heartbeat every 15s. Legacy JSON keeps the longer read window.
        source.timeout().timeout(55, TimeUnit.SECONDS)
        var result: SceneGenerateResponse? = null
        source.readSseFrames(SseLineParser(maxFrameBytes = 256 * 1024)) { frame ->
            when (frame.event) {
                "progress" -> progress(frame.data)?.let { feed?.report(it) }
                "result" -> result = terminal(frame.data)
            }
            result != null
        }
        return result ?: throw IOException(UNKNOWN_RESULT)
    }

    private fun terminal(data: String): SceneGenerateResponse {
        val obj = json.parseToJsonElement(data) as? JsonObject ?: throw IOException(UNKNOWN_RESULT)
        val ok = when (obj["ok"]) {
            JsonPrimitive(true) -> true
            JsonPrimitive(false) -> false
            else -> throw IOException(UNKNOWN_RESULT)
        }
        if ("status" in obj) {
            val code = (obj["status"] as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull
            if (code == null || (if (ok) code !in 200..299 else code !in 400..599)) throw IOException(UNKNOWN_RESULT)
        }
        val required = if (ok) (obj["scene"] as? JsonObject)?.get("id") else obj["error"]
        if (required !is JsonPrimitive || !required.isString || required.content.isBlank()) throw IOException(UNKNOWN_RESULT)
        return json.decodeFromJsonElement<SceneGenerateResponse>(obj)
    }

    private fun progress(data: String): SceneProgress? {
        val event = try {
            json.parseToJsonElement(data) as? JsonObject
        } catch (err: SerializationException) {
            null
        } ?: return null
        val bytes = (event["bytes"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L }
        return when ((event["stage"] as? JsonPrimitive)?.content) {
            "preparing" -> SceneProgress.Preparing
            "drawing" -> SceneProgress.Drawing
            "receiving" -> bytes?.let { SceneProgress.Receiving(it) }
            "downloading" -> bytes?.let { SceneProgress.Downloading(it) }
            "saving" -> SceneProgress.Saving
            else -> null
        }
    }
}
