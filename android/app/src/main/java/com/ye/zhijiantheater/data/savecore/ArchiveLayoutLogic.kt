package com.ye.zhijiantheater.data.savecore

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal const val LAYERED_ARCHIVE_READ_ONLY = "当前书目为分舱存档，离线金库暂只读存档，请连接 Mac 网关在线存档"
internal const val UNSUPPORTED_LAYOUT_NOTICE = "存档布局无法校验或暂不支持，请连接 Mac 网关核对存档"

internal class UnsupportedArchiveLayoutException : IllegalArgumentException(UNSUPPORTED_LAYOUT_NOTICE)

enum class ArchiveLayout(val wire: String, internal val fileOrder: List<String>) {
    LEGACY("legacy_v1", listOf("record.md", "state.json", "cast_memory.json")),
    LAYERED("layered_v2", listOf("record.md", "near.md", "state.json", "cast_memory.json", "chronicle_index.md"));

    companion object {
        internal fun fromWire(value: String): ArchiveLayout =
            entries.firstOrNull { it.wire == value } ?: throw UnsupportedArchiveLayoutException()

        internal fun hasLayeredFiles(keys: Set<String>) = "near.md" in keys || "chronicle_index.md" in keys

        /** 与 Mac layoutOf 一致，先拒绝损坏或未知声明，再按文件存在性判断。 */
        fun detect(files: Map<String, String>): ArchiveLayout {
            val declared = files["state.json"]?.let { raw ->
                val state = SaveCore.parseDocument(raw)
                if (state == null && "archive_layout" in raw) throw UnsupportedArchiveLayoutException()
                val value = (state as? JsonObject)?.get("archive_layout")
                when {
                    value == null || value == JsonNull -> null
                    value is JsonPrimitive && value.isString -> fromWire(value.content)
                    else -> throw UnsupportedArchiveLayoutException()
                }
            }
            return if (hasLayeredFiles(files.keys)) LAYERED else declared ?: LEGACY
        }
    }
}
