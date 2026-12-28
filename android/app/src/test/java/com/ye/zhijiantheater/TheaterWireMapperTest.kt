package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.MountDelivery
import com.ye.zhijiantheater.data.model.MountReceipt
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.network.TheaterWireMapper
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class TheaterWireMapperTest {
    private val json = Json { ignoreUnknownKeys = true; coerceInputValues = true }

    @Test fun onlineReceiptIsAttachedWithoutOfflineBoundField() {
        val raw = json.parseToJsonElement(
            """
            {
              "ok": true,
              "activeSource": "app",
              "messages": [
                {"id":"u1","role":"user","text":"问","mountReceipt":{"channel":"relay"}},
                {"id":"a1","role":"assistant","text":"答","mountReceipt":{
                  "version":1,"channel":"relay","coverage":"complete",
                  "lore":[{"id":"lore1","title":"雨夜","delivery":"added"}],
                  "episodes":[],"core":"none","guards":["assistant_only","no_model_use_claim"],
                  "unobservedReasons":[]
                }}
              ]
            }
            """.trimIndent(),
        ).jsonObject
        val theater = TheaterWireMapper.decodeTheater(json, raw)
        assertNull(theater.messages[0].mountReceipt)
        val assistant = theater.messages[1]
        assertEquals("relay", assistant.visibleMountReceipt?.channel)
        assertEquals(MountDelivery.ADDED, assistant.visibleMountReceipt?.lore?.single()?.delivery)
        assertEquals("a1", assistant.mountReceiptBoundMsgId)
    }

    @Test fun oocAndSaveRowsCannotReceiveOnlineReceipt() {
        val receipt = MountReceipt(channel = "official", unobservedReasons = listOf("official_cli_worldbook_unobserved"))
        val encoded = """{"ok":true,"messages":[
              {"id":"ooc","role":"assistant","text":"备注","isOoc":true,"mountReceipt":${json.encodeToString(receipt)}},
              {"id":"save","role":"assistant","text":"存档","kind":"save","mountReceipt":${json.encodeToString(receipt)}},
              {"id":"story","role":"assistant","text":"正文","mountReceipt":${json.encodeToString(receipt)}}
            ]}""".trimIndent()
        val theater = TheaterWireMapper.decodeTheater(json, json.parseToJsonElement(encoded).jsonObject)
        assertNull(theater.messages[0].mountReceipt)
        assertNull(theater.messages[1].mountReceipt)
        assertEquals("official", theater.messages[2].visibleMountReceipt?.channel)
    }

    @Test fun transientReceiptDoesNotEnterCacheSerialization() {
        val receipt = MountReceipt(channel = "relay", unobservedReasons = listOf("x"))
        val message = TheaterMessage(id = "a1", role = "assistant", text = "答", mountReceipt = receipt)
        val encoded = json.encodeToString(message)
        assertFalse(encoded.contains("mountReceipt"))
        assertFalse(encoded.contains("official_cli_worldbook_unobserved"))
        val response = TheaterResponse(ok = true, messages = listOf(message))
        val responseEncoded = json.encodeToString(response)
        assertFalse(responseEncoded.contains("mountReceipt"))
    }

    @Test fun desktopTheaterNeverAttachesOnlineReceipt() {
        val raw = json.parseToJsonElement(
            """{"ok":true,"activeSource":"desktop","messages":[
              {"id":"a1","role":"assistant","text":"桌面","mountReceipt":
                {"channel":"official","coverage":"unavailable","lore":[],"episodes":[],"core":"none",
                 "guards":["assistant_only"],"unobservedReasons":["official_cli_worldbook_unobserved"]}}
            ]}""".trimIndent(),
        ).jsonObject
        val theater = TheaterWireMapper.decodeTheater(json, raw)
        assertNull(theater.messages.single().mountReceipt)
        assertNull(theater.messages.single().mountReceiptBoundMsgId)
    }

    @Test fun activeVariantWithoutReceiptDoesNotReuseStaleTopLevelReceipt() {
        val raw = json.parseToJsonElement(
            """{"ok":true,"activeSource":"app","messages":[
              {"id":"a1","role":"assistant","text":"答","activeVariantId":"v2",
               "mountReceipt":{"channel":"relay","coverage":"complete","lore":[],
               "episodes":[],"core":"none","guards":[],"unobservedReasons":[]},
               "variants":[{"id":"v1","text":"旧","mountReceipt":{"channel":"relay",
               "coverage":"complete","lore":[],"episodes":[],"core":"none","guards":[],
               "unobservedReasons":[]}}, {"id":"v2","text":"新"}]}
            ]}""".trimIndent(),
        ).jsonObject
        val theater = TheaterWireMapper.decodeTheater(json, raw)
        assertNull(theater.messages.single().mountReceipt)
    }

    @Test fun topLevelReceiptIsUsedWhenVariantsCarryNoReceipt() {
        val raw = json.parseToJsonElement(
            """{"ok":true,"activeSource":"app","messages":[
              {"id":"a1","role":"assistant","text":"答","activeVariantId":"v2",
               "mountReceipt":{"channel":"relay","coverage":"complete","lore":[],
               "episodes":[],"core":"none","guards":[],"unobservedReasons":[]},
               "variants":[{"id":"v1","text":"旧"},{"id":"v2","text":"新"}]}
            ]}""".trimIndent(),
        ).jsonObject
        val theater = TheaterWireMapper.decodeTheater(json, raw)
        assertEquals("relay", theater.messages.single().mountReceipt?.channel)
        assertEquals("v2", theater.messages.single().mountReceiptBoundMsgId)
    }
}
