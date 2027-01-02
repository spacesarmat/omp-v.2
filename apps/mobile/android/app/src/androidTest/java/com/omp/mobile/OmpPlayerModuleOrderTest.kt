package com.omp.mobile

import androidx.media3.common.Player
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.WritableMap
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Instrumentation tests for the play/pause ordering in OmpPlayerModule.
 *
 * These tests run the real Kotlin module with a real ExoPlayer on a device.
 * They cover the native race that the TypeScript fake cannot see: pause()
 * before setSource(), and a backgrounded setSource (startPaused) that must
 * not autoplay, not even for a moment.
 */
@RunWith(AndroidJUnit4::class)
class OmpPlayerModuleOrderTest {

    private val uiQueue = ArrayDeque<Runnable>()
    private lateinit var module: OmpPlayerModule
    private val playWhenReadyChanges = mutableListOf<Boolean>()

    // ExoPlayer requires the real main Looper, not the instrumentation thread.
    private fun runUi() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            while (uiQueue.isNotEmpty()) {
                uiQueue.removeFirst().run()
            }
        }
    }

    private fun playWhenReady(): Boolean? {
        var value: Boolean? = null
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            value = module.isPlayWhenReadyForTest()
        }
        return value
    }

    private fun playerVolume(): Float? {
        var value: Float? = null
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            value = module.playerVolumeForTest()
        }
        return value
    }

    private fun playWhenReadyHistory(): List<Boolean> {
        var value: List<Boolean> = emptyList()
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            value = playWhenReadyChanges.toList()
        }
        return value
    }

    @Before
    fun setUp() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext
        @Suppress("DEPRECATION")
        val context = object : BridgeReactContext(app) {
            override fun runOnUiQueueThread(runnable: Runnable) {
                uiQueue.addLast(runnable)
            }
        }
        module = OmpPlayerModule(context)
        module.setTestListenerForTest(object : Player.Listener {
            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                playWhenReadyChanges.add(playWhenReady)
            }
        })
    }

    @After
    fun tearDown() {
        playWhenReadyChanges.clear()
        module.releasePlayer()
        runUi()
    }

    private fun sourceConfig(startPaused: Boolean): JavaOnlyMap = JavaOnlyMap().apply {
        putString("url", "http://127.0.0.1:1/test.mp4")
        if (startPaused) putBoolean("startPaused", true)
    }

    private class RecordingPromise : Promise {
        var resolved = false
        var rejection: String? = null

        override fun resolve(value: Any?) {
            resolved = true
        }

        override fun reject(message: String) {
            rejection = message
        }

        override fun reject(code: String?, message: String?) {
            rejection = "$code: $message"
        }

        override fun reject(code: String?, throwable: Throwable?) {
            rejection = "$code: ${throwable?.message}"
        }

        override fun reject(code: String?, message: String?, throwable: Throwable?) {
            rejection = "$code: $message"
        }

        override fun reject(throwable: Throwable) {
            rejection = throwable.message
        }

        override fun reject(throwable: Throwable, userInfo: WritableMap) {
            rejection = throwable.message
        }

        override fun reject(code: String?, userInfo: WritableMap) {
            rejection = code
        }

        override fun reject(code: String?, throwable: Throwable?, userInfo: WritableMap) {
            rejection = "$code: ${throwable?.message}"
        }

        override fun reject(code: String?, message: String?, userInfo: WritableMap) {
            rejection = "$code: $message"
        }

        override fun reject(
            code: String?,
            message: String?,
            throwable: Throwable?,
            userInfo: WritableMap?,
        ) {
            rejection = "$code: $message"
        }
    }

    @Test
    fun pauseQueuedBeforeSetSourceIsNotOverwritten() {
        val promise = RecordingPromise()
        // pause() is queued on the UI thread before the source opens. The old
        // code lost this pause when setSource() called exo.play().
        module.pause("user")
        module.setSource("s-pause-first", sourceConfig(startPaused = false), promise)
        runUi()

        assertTrue("setSource must resolve", promise.resolved)
        assertNull("setSource must not reject", promise.rejection)
        assertEquals(false, playWhenReady())
        assertFalse("engine must never start playing", playWhenReadyHistory().contains(true))
    }

    @Test
    fun backgroundedSetSourceStartsPausedWithoutBriefAutoplay() {
        val promise = RecordingPromise()
        module.setSource("s-background", sourceConfig(startPaused = true), promise)
        runUi()

        assertTrue("setSource must resolve", promise.resolved)
        assertNull("setSource must not reject", promise.rejection)
        assertEquals(false, playWhenReady())
        assertFalse(
            "background source must not autoplay even briefly: ${playWhenReadyHistory()}",
            playWhenReadyHistory().contains(true),
        )
    }

    @Test
    fun playAndPauseAfterSetSourceKeepTheirOrder() {
        val promise = RecordingPromise()
        module.setSource("s-order", sourceConfig(startPaused = false), promise)
        runUi()
        assertTrue(promise.resolved)
        assertEquals(true, playWhenReady())

        module.pause("user")
        runUi()
        assertEquals(false, playWhenReady())

        module.play()
        runUi()
        assertEquals(true, playWhenReady())

        module.pause("user")
        runUi()
        assertEquals(false, playWhenReady())
        assertEquals(listOf(true, false, true, false), playWhenReadyHistory())
    }

    @Test
    fun setSourceAppliesSavedVolumeBeforeAutoplay() {
        val promise = RecordingPromise()
        val config = sourceConfig(startPaused = false).apply { putDouble("volume", 0.25) }
        module.setSource("s-volume", config, promise)
        runUi()

        assertTrue("setSource must resolve", promise.resolved)
        assertNull("setSource must not reject", promise.rejection)
        assertEquals(0.25f, playerVolume() ?: -1f, 0.0001f)
        assertEquals(true, playWhenReady())
    }

    @Test
    fun playAfterAPausedSourceStartWins() {
        val promise = RecordingPromise()
        module.setSource("s-paused-start", sourceConfig(startPaused = true), promise)
        runUi()
        assertEquals(false, playWhenReady())

        module.play()
        runUi()
        assertEquals(true, playWhenReady())
        assertEquals(listOf(true), playWhenReadyHistory())
    }

    @Test
    fun sourceSwitchAfterPauseStartsPlayingAgain() {
        val first = RecordingPromise()
        module.setSource("s-first", sourceConfig(startPaused = false), first)
        runUi()
        assertTrue(first.resolved)
        assertEquals(true, playWhenReady())

        module.pause("user")
        runUi()
        assertEquals(false, playWhenReady())

        val second = RecordingPromise()
        module.setSource("s-second", sourceConfig(startPaused = false), second)
        runUi()
        assertTrue(second.resolved)
        assertEquals(true, playWhenReady())

        module.releasePlayer()
        runUi()
        assertNull(playWhenReady())
    }
}
