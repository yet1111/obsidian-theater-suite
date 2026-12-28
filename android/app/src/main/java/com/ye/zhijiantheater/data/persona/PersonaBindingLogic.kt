package com.ye.zhijiantheater.data.persona

import com.ye.zhijiantheater.data.local.VaultBookPersonaBindingEntity

internal fun bindingAlias(bookId: String, legacyProjectId: String?): String? =
    legacyProjectId?.takeIf { it.isNotBlank() && it != bookId }

/** 时间戳相同时保留原规范键，不能依赖 DAO 的行顺序。 */
internal fun VaultBookPersonaBindingEntity.forCanonicalBook(
    bookId: String, canonical: VaultBookPersonaBindingEntity?,
): VaultBookPersonaBindingEntity =
    if (canonical == null || updatedAtMs > canonical.updatedAtMs) copy(bookId = bookId) else canonical

/** 只合并已知别名。面具库保留在线书目，导出端再按本次书单取值。 */
internal fun bindingsByBook(
    rows: List<VaultBookPersonaBindingEntity>, aliases: Map<String, String>,
): Map<String, VaultBookPersonaBindingEntity> {
    val result = rows.associateByTo(mutableMapOf()) { it.bookId }
    for ((alias, bookId) in aliases) {
        val key = bindingAlias(bookId, alias) ?: continue
        val legacy = result.remove(key) ?: continue
        result[bookId] = legacy.forCanonicalBook(bookId, result[bookId])
    }
    return result
}
