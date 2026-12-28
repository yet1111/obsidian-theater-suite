package com.ye.zhijiantheater

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import androidx.lifecycle.ViewModelProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import com.ye.zhijiantheater.ui.AppRoute
import com.ye.zhijiantheater.ui.TheaterViewModel
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MainActivityIntentReplayTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val gatewayUrl = "http://127.0.0.1:8788"

    @Test
    fun historyFlagSkipsDeepLinkIntent() {
        val key = "fake-history-key"
        withLaunchedMainActivity(key, Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) { activity ->
            instrumentation.runOnMainSync {
                assertTrue(activity.intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0)
                assertNull(activity.intent.data)
                val connection = ViewModelProvider(activity)[TheaterViewModel::class.java].state.value.connection
                assertNull(connection.pendingPairKey)
            }
            activity
        }
    }

    @Test
    fun deepLinkConsumedOnceAndNotReplayedAfterRecreate() {
        val key = "once-only-key"
        withLaunchedMainActivity(key) { first ->
            instrumentation.runOnMainSync {
                assertNull(first.intent.data)
                val state = ViewModelProvider(first)[TheaterViewModel::class.java].state.value
                assertEquals(AppRoute.PAIRING, state.route)
                assertEquals(gatewayUrl, state.connection.pendingPairUrl)
                assertEquals(key, state.connection.pendingPairKey)
                // Leave a distinguishable in-memory draft. Replaying the original URI would replace it.
                ViewModelProvider(first)[TheaterViewModel::class.java].handlePairDeepLink(gatewayUrl, "edited")
            }
            val recreated = recreateAndAwaitResumed(first)
            assertNotSame(first, recreated)
            instrumentation.runOnMainSync {
                assertNull(recreated.intent.data)
                val state = ViewModelProvider(recreated)[TheaterViewModel::class.java].state.value
                assertEquals(AppRoute.PAIRING, state.route)
                assertEquals("edited", state.connection.pendingPairKey)
            }
            recreated
        }
    }

    private fun recreateAndAwaitResumed(current: MainActivity): MainActivity {
        val resumedRef = AtomicReference<MainActivity?>(null)
        val latch = CountDownLatch(1)
        val callback = ActivityLifecycleCallback { activity, stage ->
            if (activity is MainActivity && activity !== current && stage == Stage.RESUMED) {
                resumedRef.set(activity)
                latch.countDown()
            }
        }
        val monitor = ActivityLifecycleMonitorRegistry.getInstance()
        monitor.addLifecycleCallback(callback)
        try {
            instrumentation.runOnMainSync { current.recreate() }
            assertTrue("Recreated MainActivity did not reach RESUMED in time", latch.await(8, TimeUnit.SECONDS))
            return requireNotNull(resumedRef.get())
        } finally {
            monitor.removeLifecycleCallback(callback)
        }
    }

    private fun withLaunchedMainActivity(
        key: String,
        extraFlags: Int = 0,
        block: (MainActivity) -> MainActivity,
    ) {
        val uri = Uri.Builder().scheme("zhijiantheater").authority("pair")
            .appendQueryParameter("url", gatewayUrl).appendQueryParameter("key", key).build()
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java)
            .setData(uri)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK or extraFlags)
        val monitor = instrumentation.addMonitor(
            IntentFilter("android.content.pm.action.REQUEST_PERMISSIONS"),
            Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null),
            true,
        )
        var active: MainActivity? = null
        try {
            val launched = instrumentation.startActivitySync(intent) as MainActivity
            active = launched
            active = block(launched)
        } finally {
            active?.let { act ->
                instrumentation.runOnMainSync { if (!act.isFinishing && !act.isDestroyed) act.finish() }
            }
            instrumentation.removeMonitor(monitor)
        }
    }
}
