package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.savecore.SaveCore
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull

internal object NearSceneLogic {
    private const val MAX_BYTES = 10_000
    private const val HEADER_BYTES = 2048
    private const val UTF8_BOM_BYTES = 3
    private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L
    private const val invalid = "【近场警告】文件不可安全读取、超过 10,000 B 或版本头异常，已跳过近场，请先核对存档。"
    private const val mismatch = "【近场警告】内容为空或版本与关系状态不符，已跳过近场，请先核对存档。"
    private val firstSection = Regex("""(?:^|[\r\n\u2028\u2029]) {0,3}##[ \t]""")
    // 裸标签也必须命中，避免有效版本掩盖紧随其后的坏头。
    private val versionLabel = Regex(
        """状态版本(?:[ \t]*[：:][ \t]*v([0-9]+)(?=\z|[ \t\r\n\u00a0\u3000\u2028\u2029|｜·，,；;。】）)\]]))?""",
    )

    private fun headerPrefix(bytes: ByteArray, start: Int): String {
        var end = minOf(bytes.size, start + HEADER_BYTES)
        // end 指向第一个未读取的字节。若它是 UTF-8 续字节，退回到该码点的起点。
        while (end < bytes.size && (bytes[end].toInt() and 0xC0) == 0x80) end--
        return bytes.decodeToString(start, end)
    }

    fun render(files: Map<String, String>, state: JsonObject?): String {
        val raw = files["near.md"] ?: return ""
        if (files["record.md"].isNullOrBlank()) return "【近场警告】缺少剧情记录，请核对存档后再续写。"
        if (raw.length > MAX_BYTES) return invalid
        val bytes = raw.toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_BYTES || SaveCore.sanitizeSurrogates(raw) != raw) return invalid
        val near = raw.removePrefix("\uFEFF")
        val version = (state?.get("state_version") as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull
        if (near.all { it.isWhitespace() || it == '\uFEFF' } || version == null ||
            version !in 0.0..MAX_SAFE_INTEGER.toDouble() || version % 1.0 != 0.0
        ) return mismatch

        val start = if (raw.startsWith('\uFEFF')) UTF8_BOM_BYTES else 0
        val prefix = if (bytes.size - start <= HEADER_BYTES) near else headerPrefix(bytes, start)
        val head = prefix.substring(0, firstSection.find(prefix)?.range?.first ?: prefix.length)
        for (label in versionLabel.findAll(head)) {
            val number = label.groupValues[1].toLongOrNull() ?: return invalid
            if (number > MAX_SAFE_INTEGER) return invalid
            if (number != version.toLong()) return mismatch
        }
        return "### 已发生的近场详记（按角色知情范围承接，勿重演）\n$near"
    }
}
