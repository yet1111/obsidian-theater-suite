package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.local.VaultArchiveSnapshotEntity
import com.ye.zhijiantheater.data.local.VaultNovelEntity
import com.ye.zhijiantheater.data.model.SyncBundleResponse
import com.ye.zhijiantheater.data.model.SyncManifestBook
import com.ye.zhijiantheater.data.savecore.ArchiveLayout
import com.ye.zhijiantheater.data.savecore.SaveCore
import com.ye.zhijiantheater.data.savecore.UnsupportedArchiveLayoutException
import kotlinx.serialization.json.Json

internal fun VaultArchiveSnapshotEntity.files(): Map<String, String> = Json.decodeFromString(filesJson)

internal fun VaultNovelEntity.hasLayeredHashes(): Boolean =
    ArchiveLayout.hasLayeredFiles(Json.decodeFromString<Map<String, String>>(archiveFileHashesJson).keys)

/** 保留旧手机分支时，已拉取的 Mac 分舱头同样禁止旧协议写入。 */
internal fun VaultNovelEntity.offlineLayout(files: Map<String, String>, macFork: VaultArchiveSnapshotEntity?): ArchiveLayout {
    if (ArchiveLayout.detect(files) == ArchiveLayout.LAYERED || hasLayeredHashes()) return ArchiveLayout.LAYERED
    return macFork?.let { ArchiveLayout.detect(it.files()) } ?: ArchiveLayout.LEGACY
}

private fun String.declaredLayout(): ArchiveLayout? = takeIf { it.isNotEmpty() }?.let(ArchiveLayout::fromWire)

private fun compatibleLayout(a: ArchiveLayout?, b: ArchiveLayout?): ArchiveLayout? {
    if (a != null && b != null && a != b) throw UnsupportedArchiveLayoutException()
    return a ?: b
}

internal fun SyncManifestBook.expectedLayout(): ArchiveLayout? {
    val byName = if (ArchiveLayout.hasLayeredFiles(archiveFileHashes.keys)) ArchiveLayout.LAYERED else null
    return compatibleLayout(archiveLayout.declaredLayout(), byName)
}

/** 早期备份可能保留了原修订号，却把分舱文件和摘要一起裁掉了。 */
internal fun SyncManifestBook.needsArchiveRepair(local: VaultNovelEntity?): Boolean {
    if (expectedLayout() != ArchiveLayout.LAYERED || local?.archiveRev != archiveRev) return false
    val stored = Json.decodeFromString<Map<String, String>>(local.archiveFileHashesJson)
    return !stored.keys.containsAll(archiveFileHashes.keys)
}

/** 首批沿用清单，后续页沿用已验证的布局，即使网关省略了某一处声明也不能跨页换布局。 */
internal fun SyncBundleResponse.verifyArchive(previousLayout: ArchiveLayout?, sinceRev: String?): ArchiveLayout? {
    val expected = compatibleLayout(previousLayout, archiveLayout.declaredLayout())
    if (archive.unchanged) {
        require(archive.rev == sinceRev) { "存档修订已变化" }
        return expected
    }
    val files = archive.files
    require(files.isNotEmpty() && SaveCore.canonicalRev(files, expected) == archive.rev) { "存档修订校验失败" }
    return expected ?: ArchiveLayout.detect(files)
}
