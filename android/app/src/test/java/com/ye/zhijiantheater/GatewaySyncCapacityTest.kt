package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.SyncPushRequest
import com.ye.zhijiantheater.data.network.GatewayHttpException
import com.ye.zhijiantheater.data.network.GatewaySyncClient
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class GatewaySyncCapacityTest {
    private fun reject(status: Int, code: String, capacityCode: String = code, error: String = code): String {
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            val json = """{"error":"$error","errorCode":"$code","capacityCode":"$capacityCode","hint":"untrusted-hint"}"""
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(status)
                .message("response").body(json.toResponseBody()).build()
        }.build()
        try {
            val client = GatewaySyncClient(MutableStateFlow("https://mac.invalid"), MutableStateFlow("gw"), http, Json)
            val error = assertThrows(GatewayHttpException::class.java) {
                runBlocking { client.pushBook(SyncPushRequest(bookId = "bk_123456789abcdef0")) }
            }.message.orEmpty()
            assertFalse(error.contains("untrusted"))
            assertTrue(error.contains("HTTP $status"))
            return error
        } finally {
            http.dispatcher.executorService.shutdown()
        }
    }

    @Test fun fullStoreAndFullForkAdviseArchivingWithoutChangingRealConflicts() {
        assertTrue(reject(409, "SESSION_LIMIT_REACHED").contains("归档"))
        assertTrue(reject(409, "SESSION_CONFLICT", "SESSION_LIMIT_REACHED").contains("归档"))
        assertEquals("SESSION_CONFLICT（HTTP 409）", reject(409, "SESSION_CONFLICT", "untrusted-code"))
    }

    @Test fun unsupportedArchiveLayoutUsesLocalGuidanceForBothSyncErrorShapes() {
        val code = "UNSUPPORTED_ARCHIVE_LAYOUT"
        for (error in listOf(reject(409, code, error = "untrusted-label"), reject(409, "", error = code))) {
            assertTrue(error.contains("存档布局"))
            assertTrue(error.contains("Mac"))
        }
    }

    @Test fun fullChapterAndNodeLimitSuggestNewChapter() {
        assertTrue(reject(413, "SESSION_MESSAGE_LIMIT").contains("新章"))
        assertTrue(reject(413, "SESSION_TOO_LARGE").contains("新章"))
    }
}
