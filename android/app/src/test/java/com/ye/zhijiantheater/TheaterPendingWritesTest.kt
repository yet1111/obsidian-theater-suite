package com.ye.zhijiantheater

import com.ye.zhijiantheater.ui.TheaterPendingWrites
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test

class TheaterPendingWritesTest {
    @Test fun replacementAndClearCancelOldAnchorWithoutDroppingPendingPreferences() = runBlocking {
        val writes = TheaterPendingWrites()
        val pref = Job()
        val old = Job()
        val newer = Job()
        writes.track(pref)
        writes.replaceAnchor("chapter", old)
        writes.replaceAnchor("chapter", newer)
        assertTrue(old.isCancelled)
        writes.clearAnchors()
        assertTrue(newer.isCancelled)
        val drain = async(start = CoroutineStart.UNDISPATCHED) { writes.finish() }
        assertFalse(drain.isCompleted)
        pref.complete()
        withTimeout(3000) { drain.await() }
        assertTrue(writes.snapshot().isEmpty())
    }

    @Test fun joiningSnapshotDoesNotHoldLockOrWaitForLaterJobs() = runBlocking {
        val writes = TheaterPendingWrites()
        val first = Job()
        val later = Job()
        writes.track(first)
        val drain = async(start = CoroutineStart.UNDISPATCHED) { writes.finish() }
        withContext(Dispatchers.Default) {
            writes.replaceAnchor("other", later)
            first.complete()
        }
        withTimeout(3000) { drain.await() }
        assertEquals(listOf(later), writes.snapshot())
        later.complete()
        assertTrue(writes.snapshot().isEmpty())
    }

    @Test fun parallelCompletionsAnchorReplacementAndSnapshotsAreSafe() {
        val writes = TheaterPendingWrites()
        val pool = Executors.newFixedThreadPool(4)
        val go = CountDownLatch(1)
        try {
            val jobs = List(2000) { Job().also(writes::track) }
            val futures = listOf(
                pool.submit { go.await(); jobs.forEach { it.complete() } },
                pool.submit { go.await(); repeat(2000) { writes.replaceAnchor("slot" + it % 20, Job()) } },
                pool.submit { go.await(); repeat(2000) { writes.clearAnchors() } },
                pool.submit { go.await(); repeat(2000) { writes.snapshot() } },
            )
            go.countDown()
            futures.forEach { it.get(10, TimeUnit.SECONDS) }
            writes.clearAnchors()
            assertTrue(writes.snapshot().isEmpty())
        } finally {
            pool.shutdownNow()
        }
    }
}
