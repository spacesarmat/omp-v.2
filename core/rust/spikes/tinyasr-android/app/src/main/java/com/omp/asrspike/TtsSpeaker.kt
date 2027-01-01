package com.omp.asrspike

import android.content.Context
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** TextToSpeech helper for the Phase 0 automatic phrase run (spike only). */
class TtsSpeaker(context: Context) {
    private val appContext: Context = context.applicationContext
    private var tts: TextToSpeech? = null
    @Volatile private var ready = false
    private val readyLatch = CountDownLatch(1)
    @Volatile private var lastError = false

    fun init() {
        tts = TextToSpeech(appContext, object : TextToSpeech.OnInitListener {
            override fun onInit(status: Int) {
                ready = status == TextToSpeech.SUCCESS
                readyLatch.countDown()
            }
        })
    }

    fun awaitReady(timeoutMs: Long): Boolean {
        return readyLatch.await(timeoutMs, TimeUnit.MILLISECONDS) && ready
    }

    fun hasLanguage(locale: Locale): Boolean {
        val t = tts ?: return false
        return t.isLanguageAvailable(locale) >= TextToSpeech.LANG_AVAILABLE
    }

    /** Speaks one phrase and waits for onDone; returns null on success. */
    fun speakBlocking(text: String, locale: Locale, timeoutMs: Long = 15000): String? {
        val t = tts ?: return "no tts engine"
        if (t.isLanguageAvailable(locale) < TextToSpeech.LANG_AVAILABLE) return "language not available"
        t.language = locale
        val latch = CountDownLatch(1)
        lastError = false
        t.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) {
                latch.countDown()
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                lastError = true
                latch.countDown()
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                lastError = true
                latch.countDown()
            }
        })
        val params = Bundle()
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f)
        val rc = t.speak(text, TextToSpeech.QUEUE_FLUSH, params, "omp-${System.nanoTime()}")
        if (rc != TextToSpeech.SUCCESS) return "speak rc=$rc"
        val finished = latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        return when {
            !finished -> "tts timeout"
            lastError -> "tts onError"
            else -> null
        }
    }

    fun stop() {
        tts?.stop()
    }

    fun shutdown() {
        tts?.shutdown()
        tts = null
    }
}
