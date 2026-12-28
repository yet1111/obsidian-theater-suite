package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.backup.Argon2idBackupKdf
import com.ye.zhijiantheater.data.backup.BackupKdfProfile
import com.ye.zhijiantheater.ui.screens.sheets.BackupOperation
import com.ye.zhijiantheater.ui.screens.sheets.failureMessage
import java.io.IOException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BackupFailureLogicTest {
    @Test fun knownFailuresExplainWhatToDoWithoutDisplayingArbitraryExceptionText() {
        val messages = listOf(
            "分舱存档修订校验失败，请先同步完整存档",
            "当前版本不支持活体记忆备份",
            "所选备份已变化，请重新校验",
            "书架已离开或正在生成，请重新确认恢复",
        )
        for (message in messages) {
            assertEquals(message, BackupOperation.RESTORE.failureMessage(IllegalArgumentException(message)))
        }
        for (problem in listOf("可用堆内存不足", "可用堆内存不足，请改用兼容档位重试")) {
            assertEquals("可用堆内存不足，请释放内存或改用轻量兼容档位重试", BackupOperation.EXPORT.failureMessage(IllegalStateException(problem)))
            assertEquals("可用堆内存不足，请释放内存后重试", BackupOperation.INSPECT.failureMessage(IllegalStateException(problem)))
        }
    }

    @Test fun heapGuardOnlySuggestsSwitchingProfilesOnStandardExport() = runBlocking {
        for ((profile, thresholdMiB) in mapOf(BackupKdfProfile.STANDARD to 88, BackupKdfProfile.COMPAT to 48)) {
            val kdf = Argon2idBackupKdf { thresholdMiB * 1024L * 1024 - 1 }
            val password = byteArrayOf(1, 2, 3)
            val failure = runCatching { kdf.derive(profile, ByteArray(16), password, ByteArray(32)) }.exceptionOrNull()
            val error = failure as IllegalStateException
            assertEquals("可用堆内存不足", error.message)
            assertTrue(password.all { it == 0.toByte() })
            val notice = BackupOperation.EXPORT.failureMessage(error, profile)
            assertEquals(profile == BackupKdfProfile.STANDARD, "轻量兼容" in notice)
            assertEquals("可用堆内存不足，请释放内存后重试", BackupOperation.RESTORE.failureMessage(error, profile))
        }
    }

    @Test fun actualSpaceFailuresAreDistinctFromAWorkspaceError() {
        for (cause in listOf("暂存空间不足", "Blob 发布空间不足", "write failed: ENOSPC", "No space left on device")) {
            assertEquals("可用空间不足，请腾出空间后重试", BackupOperation.EXPORT.failureMessage(IOException(cause)))
        }
        val wrapped = IOException("write failed", IOException("ENOSPC"))
        assertEquals("可用空间不足，请腾出空间后重试", BackupOperation.EXPORT.failureMessage(wrapped))
    }

    @Test fun unknownMessagesIncludingPathsAndLookalikeBusinessErrorsAreNeverEchoed() {
        for (cause in listOf(null, "工作空间异常", "/private/example/正文", "所选备份已变化，请重新校验 /private/example")) {
            val error = IllegalStateException(cause)
            assertEquals("导出失败，请检查可用空间和文件写入权限", BackupOperation.EXPORT.failureMessage(error))
            for (operation in listOf(BackupOperation.INSPECT, BackupOperation.RESTORE)) {
                assertEquals("校验或恢复失败，请检查口令、文件完整性和可用空间", operation.failureMessage(error))
            }
        }
    }
}
