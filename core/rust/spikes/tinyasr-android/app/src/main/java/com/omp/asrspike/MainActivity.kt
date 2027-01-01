package com.omp.asrspike

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import android.webkit.WebView
import android.webkit.WebViewClient
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

/**
 * Phase 0 smoke harness for TinyASR on S21 (ADR-040). Not part of the product.
 * Audio stays in memory; recognized text is shown on screen and is not logged.
 */
class MainActivity : Activity() {
    private lateinit var worker: Handler
    private lateinit var statusView: TextView
    private lateinit var outView: TextView
    private lateinit var langButton: Button
    private lateinit var langButton2: Button
    private lateinit var sourceButton: Button

    private var language = "ru"
    private var source = MediaRecorder.AudioSource.VOICE_RECOGNITION
    private var keepLog = false
    private lateinit var webView: WebView
    @Volatile private var jsReady = false
    @Volatile private var webViewDestroyed = false
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var uiMaxGapMs = 0L
    @Volatile private var uiTicks = 0L
    private var uiLastTick = 0L
    private val uiTicker = object : Runnable {
        override fun run() {
            val now = SystemClock.uptimeMillis()
            if (uiLastTick > 0) {
                val gap = now - uiLastTick
                if (gap > uiMaxGapMs) uiMaxGapMs = gap
            }
            uiLastTick = now
            uiTicks++
            mainHandler.postDelayed(this, 20)
        }
    }
    private lateinit var ttsSpeaker: TtsSpeaker
    private val recording = AtomicBoolean(false)
    private val cancelRequested = AtomicBoolean(false)
    private val stopRequested = AtomicBoolean(false)
    private var pendingAudioActionId: String? = null


    /** Runs action now, or after RECORD_AUDIO permission is granted. */
    private fun withAudioPermission(actionId: String, action: () -> Unit) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingAudioActionId = actionId
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1)
            return
        }
        action()
    }

    /** Dispatches the run that was waiting for the microphone permission. */
    private fun runAudioAction(actionId: String) {
        when (actionId) {
            "start" -> startRecording()
            "tts" -> runTtsTests()
            "stress" -> runStress30()
            "noise" -> runNoiseRepeatsNow()
            "long" -> runLong10TestsNow()
            "live" -> runLiveFailed()
            "js" -> runJsResponsiveness()
        }
    }

    private val maxDurationMs = 30_000
    private val minDurationMs = 300

    private fun pssMb(): Int {
        return try {
            val line = java.io.File("/proc/self/smaps_rollup").readLines().firstOrNull { it.startsWith("Pss:") }
            val kb = line?.split(Regex("\\s+"))?.getOrNull(1)?.toLongOrNull() ?: 0L
            (kb / 1024).toInt()
        } catch (_: Exception) {
            0
        }
    }

    /** Runs block and samples PSS every 25 ms. Returns the peak value seen. */
    private fun peakPssDuring(block: () -> Unit): Int {
        val peak = java.util.concurrent.atomic.AtomicInteger(pssMb())
        val running = AtomicBoolean(true)
        val sampler = Thread {
            while (running.get()) {
                val mb = pssMb()
                if (mb > peak.get()) peak.set(mb)
                try {
                    Thread.sleep(25)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }
        sampler.start()
        try {
            block()
        } finally {
            running.set(false)
            sampler.interrupt()
            try {
                sampler.join(500)
            } catch (_: InterruptedException) {
            }
            val mb = pssMb()
            if (mb > peak.get()) peak.set(mb)
        }
        return peak.get()
    }

    private fun unloadedBaselineText(): String {
        val b = unloadedBaselineMb.get()
        return if (b >= 0) "unloadedBaseline=$b MB" else "unloadedBaseline=unavailable"
    }

    private fun overBaseline(mb: Int): String {
        val b = unloadedBaselineMb.get()
        return if (b >= 0 && mb > 0) "${mb - b} MB" else "unavailable"
    }

    private fun medianMs(values: List<Long>): Long {
        if (values.isEmpty()) return -1L
        val s = values.sorted()
        val n = s.size
        return if (n % 2 == 1) s[n / 2] else (s[n / 2 - 1] + s[n / 2]) / 2
    }

    /** Samples PSS every 100 ms and keeps the peak per phase: record, finish, file pass. */
    private inner class PssSampler {
        @Volatile var peakRecordMb = 0
        @Volatile var peakFinishMb = 0
        @Volatile var peakFileMb = 0
        @Volatile var recordSamples = 0
        @Volatile var finishSamples = 0
        @Volatile var fileSamples = 0
        private val running = AtomicBoolean(true)
        private val phase = AtomicReference("record")
        private val thread = Thread {
            while (running.get()) {
                val mb = pssMb()
                when (phase.get()) {
                    "record" -> {
                        recordSamples++
                        if (mb > peakRecordMb) peakRecordMb = mb
                    }
                    "finish" -> {
                        finishSamples++
                        if (mb > peakFinishMb) peakFinishMb = mb
                    }
                    "file" -> {
                        fileSamples++
                        if (mb > peakFileMb) peakFileMb = mb
                    }
                }
                try {
                    Thread.sleep(100)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }

        fun start() {
            thread.start()
        }

        fun beginFinish() {
            phase.set("finish")
        }

        fun beginFile() {
            phase.set("file")
        }

        fun stop() {
            running.set(false)
            thread.interrupt()
            try {
                thread.join(1000)
            } catch (_: InterruptedException) {
            }
        }
    }

    private data class AsrEvent(
        val type: String,
        val words: List<String>,
        val open: List<String>,
        val tail: List<String>,
        val text: String
    )

    private class RecordResult(
        val pcm: ShortArray,
        val pcmLen: Int,
        val durationMs: Long,
        val stopTimeMs: Long,
        val captureLatencyMs: Long,
        val speechOnsetMs: Long,
        val firstPartialMs: Long,
        val partialEvents: Int,
        val lastPush: String,
        val maxReached: Boolean,
        val initError: String?,
        val recordError: String?
    )

    private fun chunkPeak(chunk: ShortArray, n: Int): Int {
        var peak = 0
        for (i in 0 until n) {
            val v = kotlin.math.abs(chunk[i].toInt())
            if (v > peak) peak = v
        }
        return peak
    }

    private fun parseAsrEvents(json: String): List<AsrEvent> {
        if (json.isEmpty()) return emptyList()
        return try {
            val arr = JSONArray(json)
            val out = ArrayList<AsrEvent>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                out.add(
                    AsrEvent(
                        type = o.optString("type"),
                        words = wordsOf(o.optJSONArray("words")),
                        open = wordsOf(o.optJSONArray("open")),
                        tail = wordsOf(o.optJSONArray("tail")),
                        text = o.optString("text")
                    )
                )
            }
            out
        } catch (_: Exception) {
            emptyList()
        }
    }

    /** True when a partial event carries at least one recognized word. */
    private fun partialHasText(parsed: List<AsrEvent>): Boolean {
        return parsed.any { e ->
            e.type == "partial" &&
                (e.words.isNotEmpty() || e.open.isNotEmpty() || e.tail.isNotEmpty() || e.text.isNotBlank())
        }
    }

    /** Shared AudioRecord loop: creates the recorder, pushes PCM, parses events. */
    private fun recordAudio(
        source: Int,
        maxDurationMs: Long,
        stopFlag: AtomicBoolean,
        onRecordingStarted: () -> Unit = {},
        stopWhen: ((elapsedMs: Long, now: Long) -> Boolean)? = null,
        onEvents: ((String, List<AsrEvent>) -> Unit)? = null,
        onStopped: () -> Unit = {}
    ): RecordResult {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
        )
        val bufSize = maxOf(minBuf, CHUNK * 2 * 4)
        val record = try {
            AudioRecord(source, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize)
        } catch (e: Exception) {
            return RecordResult(ShortArray(0), 0, 0, -1L, -1L, -1, -1, 0, "", false, e.javaClass.simpleName, null)
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            return RecordResult(ShortArray(0), 0, 0, -1L, -1L, -1, -1, 0, "", false, "STATE", null)
        }
        val pcmBuf = ShortArray(MAX_SAMPLES)
        var pcmLen = 0
        val chunk = ShortArray(CHUNK)
        var partials = 0
        var lastPush = ""
        var speechOnsetMs = -1L
        var firstPartialMs = -1L
        var maxReached = false
        var durationMs = 0L
        var recordError: String? = null
        val tStart = System.currentTimeMillis()
        var stopTimeMs = -1L
        var captureLatencyMs = -1L
        var firstReadSeen = false
        try {
            val tCaptureStart = System.currentTimeMillis()
            record.startRecording()
            onRecordingStarted()
            while (!stopFlag.get()) {
                val n = record.read(chunk, 0, CHUNK)
                val now = System.currentTimeMillis()
                if (!firstReadSeen) {
                    firstReadSeen = true
                    captureLatencyMs = now - tCaptureStart
                }
                if (n < 0) {
                    // AudioRecord ERROR_* (for example ERROR_DEAD_OBJECT): report and stop.
                    recordError = "READ_$n"
                    break
                }
                val elapsed = now - tStart
                if (elapsed >= maxDurationMs) {
                    maxReached = true
                    break
                }
                if (stopFlag.get()) break
                if (n > 0) {
                    if (speechOnsetMs < 0 && chunkPeak(chunk, n) >= SPEECH_ONSET_PEAK) {
                        speechOnsetMs = now - tStart
                    }
                    val room = MAX_SAMPLES - pcmLen
                    val take = minOf(n, room)
                    if (take > 0) {
                        System.arraycopy(chunk, 0, pcmBuf, pcmLen, take)
                        pcmLen += take
                        val events = AsrBridge.nativePush(pcmBuf.copyOfRange(pcmLen - take, pcmLen), take)
                        val afterPush = System.currentTimeMillis()
                        if (events.isNotEmpty()) {
                            lastPush = events
                            val parsed = parseAsrEvents(events)
                            if (parsed.any { it.type == "partial" }) {
                                partials++
                                if (speechOnsetMs >= 0 && firstPartialMs < 0 && partialHasText(parsed)) {
                                    // Latency counts the inference call that produced the partial.
                                    firstPartialMs = afterPush - tStart - speechOnsetMs
                                }
                            }
                            onEvents?.invoke(events, parsed)
                        }
                    }
                }
                if (stopWhen != null && stopWhen(elapsed, now)) break
            }
            stopTimeMs = System.currentTimeMillis()
            durationMs = stopTimeMs - tStart
        } catch (e: Exception) {
            recordError = e.javaClass.simpleName
            stopTimeMs = System.currentTimeMillis()
            durationMs = stopTimeMs - tStart
        } finally {
            try {
                record.stop()
            } catch (_: Exception) {
            }
            record.release()
            onStopped()
        }
        return RecordResult(pcmBuf, pcmLen, durationMs, stopTimeMs, captureLatencyMs, speechOnsetMs, firstPartialMs, partials, lastPush, maxReached, null, recordError)
    }

    private fun rssMb(): Int {
        return try {
            val line = java.io.File("/proc/self/status").readLines().firstOrNull { it.startsWith("VmRSS:") }
            val kb = line?.split(Regex("\\s+"))?.getOrNull(1)?.toLongOrNull() ?: 0L
            (kb / 1024).toInt()
        } catch (_: Exception) {
            0
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pendingAudioActionId = savedInstanceState?.getString(KEY_PENDING_AUDIO_ACTION)
        savedInstanceState?.getString(KEY_LANGUAGE)?.let { language = it }
        if (savedInstanceState != null && savedInstanceState.containsKey(KEY_SOURCE)) {
            source = savedInstanceState.getInt(KEY_SOURCE)
        }

        worker = sharedWorker()

        ttsSpeaker = TtsSpeaker(this).also { it.init() }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 24, 24, 24)
        }
        statusView = TextView(this).apply { textSize = 16f; text = "idle" }
        root.addView(statusView)

        fun button(label: String, onClick: () -> Unit): Button {
            return Button(this).apply {
                text = label
                setOnClickListener { onClick() }
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                )
            }
        }

        langButton = button("Lang: $language") { toggleLanguage() }
        val sourceLabel = if (source == MediaRecorder.AudioSource.MIC) "Source: MIC" else "Source: VOICE_RECOGNITION"
        sourceButton = button(sourceLabel) {
            source = if (source == MediaRecorder.AudioSource.VOICE_RECOGNITION) {
                sourceButton.text = "Source: MIC"
                MediaRecorder.AudioSource.MIC
            } else {
                sourceButton.text = "Source: VOICE_RECOGNITION"
                MediaRecorder.AudioSource.VOICE_RECOGNITION
            }
        }
        root.addView(langButton)
        root.addView(sourceButton)
        root.addView(button("Load / Unpack models") { loadModels() })
        root.addView(button("Start") { onStartPressed() })
        root.addView(button("Stop") { stopRequested.set(true) })
        root.addView(button("Cancel") {
            cancelRequested.set(true)
            stopRequested.set(true)
        })
        root.addView(button("Release") { release() })
        root.addView(button("Test errors") { runErrorTests() })
        root.addView(button("Mem loop (native)") { runNativeMemLoop() })
        root.addView(button("Auto TTS") { onTtsPressed() })
        // Duplicate Lang button below the fold: the top one sits behind the ActionBar.
        langButton2 = button("Lang: $language") { toggleLanguage() }
        root.addView(langButton2)
        root.addView(button("Privacy check") { runPrivacyCheck() })
        root.addView(button("30s stress (silence/noise/speech)") { onStressPressed() })
        root.addView(button("Noise 30s x2") { runNoiseRepeats() })
        root.addView(button("Long 10s (partial/final)") { runLong10Tests() })
        root.addView(button("Live failed x2 (lang)") { onLiveFailedPressed() })
        root.addView(button("JS responsiveness") { onJsResponsivenessPressed() })

        // Minimal JS thread for responsiveness measurements (WebView timers, not RN/Hermes).
        webView = WebView(this)
        webView.setBackgroundColor(0)
        webView.settings.javaScriptEnabled = true
        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = false
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                jsReady = true
            }
        }
        root.addView(webView, LinearLayout.LayoutParams(1, 1))
        webView.loadDataWithBaseURL(
            "https://omp.local/",
            "<html><body><script>" +
                "var last=performance.now(),maxGap=0,ticks=0;" +
                "setInterval(function(){var n=performance.now();var g=n-last;last=n;ticks++;" +
                "if(g>maxGap)maxGap=g;},20);" +
                "window.__ompReset=function(){last=performance.now();maxGap=0;ticks=0;};" +
                "window.__ompStats=function(){return maxGap+','+ticks;};" +
                "</script></body></html>",
            "text/html", "utf-8", null
        )

        outView = TextView(this).apply { textSize = 14f; text = "" }
        root.addView(outView)
        uiLastTick = SystemClock.uptimeMillis()
        mainHandler.postDelayed(uiTicker, 20)

        val scroll = ScrollView(this)
        scroll.addView(root)
        setContentView(scroll)

        // Unloaded baseline PSS: capture once before any ASR model load.
        worker.post {
            if (unloadedBaselineMb.get() < 0) {
                val base = pssMb()
                unloadedBaselineMb.set(base)
                appendOut("PSS unloaded baseline=$base MB (no models loaded)")
            }
        }
    }

    private fun toggleLanguage() {
        language = if (language == "ru") "en" else "ru"
        runOnUiThread {
            langButton.text = "Lang: $language"
            langButton2.text = "Lang: $language"
        }
    }

    private fun setStatus(text: String) {
        runOnUiThread { statusView.text = text }
    }

    private fun appendOut(text: String) {
        // Capture retention when queued: the worker may reset keepLog before the callback runs.
        val retain = keepLog
        runOnUiThread {
            outView.append(text + "\n")
            // Bound the log so long runs do not grow the Dalvik heap.
            val s = outView.text
            if (!retain && s.length > MAX_LOG_CHARS) {
                outView.text = s.subSequence(s.length - MAX_LOG_CHARS, s.length)
            }
        }
    }

    private fun loadModels() {
        worker.post {
            val t0 = System.currentTimeMillis()
            setStatus("unpacking...")
            val res = ModelStore.ensureModels(this)
            if (res.error != null) {
                setStatus("MODEL_CORRUPT/unpack error")
                appendOut("unpack error: ${res.error}")
                return@post
            }
            appendOut("unpack/check: ${res.unpackMs} ms")
            val pssBefore = pssMb()
            if (AsrBridge.nativeLangCount() == 0 && unloadedBaselineMb.get() < 0) {
                unloadedBaselineMb.set(pssBefore)
            }
            val t1 = System.currentTimeMillis()
            var loadErr = ""
            val pssLoadPeak = peakPssDuring { loadErr = AsrBridge.nativeLoad(res.asrPath, res.vadPath) }
            val loadMs = System.currentTimeMillis() - t1
            if (loadErr.isNotEmpty()) {
                setStatus("MODEL_LOAD_FAILED")
                appendOut("load error: $loadErr")
                return@post
            }
            val big = AsrBridge.nativePinAndSetThreads(0)
            val pssAfter = pssMb()
            val langs = (0 until AsrBridge.nativeLangCount()).joinToString(",") {
                AsrBridge.nativeLangAt(it)
            }
            setStatus("models loaded")
            appendOut("api=${AsrBridge.nativeVersion()} chunkMs=${AsrBridge.nativeChunkMs()}")
            appendOut("langs=$langs bigCores=$big")
            appendOut("load: $loadMs ms; PSS before=$pssBefore peak=$pssLoadPeak after=$pssAfter MB; ${unloadedBaselineText()}; peakOverBaseline=${overBaseline(pssLoadPeak)} afterOverBaseline=${overBaseline(pssAfter)}")
        }
    }

    private fun onStartPressed() {
        withAudioPermission("start") { startRecording() }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(KEY_PENDING_AUDIO_ACTION, pendingAudioActionId)
        outState.putString(KEY_LANGUAGE, language)
        outState.putInt(KEY_SOURCE, source)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 1) {
            val actionId = pendingAudioActionId
            pendingAudioActionId = null
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                actionId?.let { runAudioAction(it) }
            } else {
                setStatus("PERMISSION_DENIED")
                appendOut("PERMISSION_DENIED")
            }
        }
    }

    private fun startRecording() {
        if (recording.get()) {
            setStatus("BUSY")
            appendOut("BUSY: repeated start ignored")
            return
        }
        recording.set(true)
        cancelRequested.set(false)
        stopRequested.set(false)
        worker.post {
            val lang = language
            val src = source
            setStatus("starting...")
            var err = ""
            val pssSessionPeak = peakPssDuring { err = AsrBridge.nativeStart(lang, 4) }
            if (err.isNotEmpty()) {
                setStatus("START_FAILED")
                appendOut("start error: $err")
                recording.set(false)
                return@post
            }
            val pssStart = pssMb()
            val rssStart = rssMb()
            setStatus("listening ($lang, src=$src)")
            val rr = recordAudio(src, maxDurationMs.toLong(), stopRequested)
            if (rr.initError != null) {
                setStatus("AUDIO_INIT_FAILED")
                appendOut(if (rr.initError == "STATE") "AUDIO_INIT_FAILED" else "audio init error: ${rr.initError}")
                AsrBridge.nativeFreeSession()
                recording.set(false)
                return@post
            }
            if (rr.recordError != null) appendOut("record error: ${rr.recordError}")
            if (rr.maxReached) appendOut("MAX_DURATION reached")
            val durationMs = rr.durationMs
            val pssDuring = pssMb()
            val rssDuring = rssMb()
            setStatus("processing...")
            if (cancelRequested.get()) {
                AsrBridge.nativeFreeSession()
                recording.set(false)
                setStatus("ABORTED")
                appendOut("ABORTED at $durationMs ms")
                return@post
            }
            if (durationMs < minDurationMs || rr.pcmLen < SAMPLE_RATE * minDurationMs / 1000) {
                AsrBridge.nativeFreeSession()
                recording.set(false)
                setStatus("NO_SPEECH")
                appendOut("NO_SPEECH duration=$durationMs ms")
                return@post
            }
            val tFinish = System.currentTimeMillis()
            val finishEvents = AsrBridge.nativeFinishSession()
            val finishMs = System.currentTimeMillis() - tFinish
            AsrBridge.nativeFreeSession()
            val tFile = System.currentTimeMillis()
            val fileOut = AsrBridge.nativeFileTranscribe(lang, 4, rr.pcm, rr.pcmLen)
            val fileMs = System.currentTimeMillis() - tFile
            val stopToFinalMs = if (rr.stopTimeMs >= 0) System.currentTimeMillis() - rr.stopTimeMs else -1L
            val pssEnd = pssMb()
            val rssEnd = rssMb()
            recording.set(false)
            setStatus("done")
            appendOut("--- durationMs=$durationMs samples=${rr.pcmLen}")
            appendOut("speechOnsetMs=${rr.speechOnsetMs} firstPartialMs=${rr.firstPartialMs} (onset to non-empty partial) captureLatencyMs=${rr.captureLatencyMs} partialEvents=${rr.partialEvents}")
            appendOut("finishMs=$finishMs filePassMs=$fileMs stopToFinalMs=$stopToFinalMs")
            appendOut("PSS sessionCreatePeak=$pssSessionPeak MB; start=$pssStart during=$pssDuring end=$pssEnd MB; ${unloadedBaselineText()}; sessionCreateOverBaseline=${overBaseline(pssSessionPeak)} peakOverBaseline=${overBaseline(maxOf(pssSessionPeak, pssStart, pssDuring, pssEnd))}; RSS=$rssStart/$rssDuring/$rssEnd")
            appendOut("lastLive=${rr.lastPush}")
            appendOut("finish=$finishEvents")
            appendOut("file=$fileOut")
        }
    }

    private fun release() {
        worker.post {
            AsrBridge.nativeFreeModels()
            val pss = pssMb()
            setStatus("released")
            appendOut("released; PSS=$pss MB; ${unloadedBaselineText()}; residualOverBaseline=${overBaseline(pss)}")
        }
    }

    /** Error tests: missing paths, corrupt model file, reload after repair. */
    private fun runErrorTests() {
        worker.post {
            setStatus("error tests...")
            // 1. Missing model files.
            val missing = AsrBridge.nativeLoad(
                "/data/local/tmp/omp-no-such.tzf",
                "/data/local/tmp/omp-no-such.onnx"
            )
            appendOut("ERR_TEST missing: [${if (missing.isEmpty()) "ok?" else missing}]")

            // 2. Corrupt model file: isolated fixture in its own guarded directory.
            val fixtureDir = java.io.File(filesDir, "err-test")
            val fixture = java.io.File(fixtureDir, "en-ru-uk.tzf")
            val vad = java.io.File(fixtureDir, "silero_vad.onnx")
            try {
                if (!fixtureDir.exists() && !fixtureDir.mkdirs()) {
                    appendOut("ERR_TEST fixture setup failed: mkdir")
                    setStatus("error tests done, fixture error")
                    return@post
                }
                fixture.writeBytes(ByteArray(4096) { 0x5A })
                // Verified VAD (SHA-256 checked) so nativeLoad reaches the corrupt ASR file.
                ModelStore.copyAndHash(this, "models/silero_vad.onnx", vad)?.let {
                    appendOut("ERR_TEST fixture setup failed: vad $it")
                    setStatus("error tests done, fixture error")
                    return@post
                }
            } catch (e: Exception) {
                appendOut("ERR_TEST fixture setup failed: ${e.javaClass.simpleName}")
                setStatus("error tests done, fixture error")
                return@post
            }
            val corruptLoad = AsrBridge.nativeLoad(fixture.absolutePath, vad.absolutePath)
            appendOut("ERR_TEST corruptNativeLoad: [${if (corruptLoad.isEmpty()) "ok?" else corruptLoad}]")
            try {
                fixtureDir.deleteRecursively()
            } catch (_: Exception) {
            }

            // 3. Stored model corrupt + repair: only when models are already unpacked.
            val dir = ModelStore.dir(this)
            val asr = java.io.File(dir, "en-ru-uk.tzf")
            if (!asr.exists()) {
                appendOut("ERR_TEST corrupt: [models not unpacked, skipped]")
                appendOut("ERR_TEST repair: [skipped]")
                appendOut("ERR_TEST reload: [skipped]")
                setStatus("error tests done")
                return@post
            }
            try {
                asr.writeBytes(ByteArray(4096) { 0x5A })
            } catch (e: Exception) {
                appendOut("ERR_TEST fixture setup failed: ${e.javaClass.simpleName}")
                setStatus("error tests done, fixture error")
                return@post
            }
            val corrupt = ModelStore.ensureModels(this)
            appendOut("ERR_TEST corrupt: [${corrupt.error ?: "no error"}]")
            asr.delete()
            val repaired = ModelStore.ensureModels(this)
            appendOut("ERR_TEST repair: [${repaired.error ?: "ok"}] unpackMs=${repaired.unpackMs}")
            val reload = AsrBridge.nativeLoad(repaired.asrPath, repaired.vadPath)
            appendOut("ERR_TEST reload: [${if (reload.isEmpty()) "ok" else reload}]")
            if (reload.isEmpty()) {
                AsrBridge.nativePinAndSetThreads(0)
                setStatus("error tests done, models loaded")
            } else {
                setStatus("error tests done, reload failed")
            }
        }
    }


    /** Native-only 10 load/free cycles, no recording; prints real PSS and RSS. */
    private fun runNativeMemLoop() {
        if (recording.get()) {
            setStatus("BUSY")
            appendOut("BUSY: memloop ignored")
            return
        }
        recording.set(true)
        cancelRequested.set(false)
        stopRequested.set(false)
        worker.post {
            try {
                setStatus("memloop...")
                val res = ModelStore.ensureModels(this)
                if (res.error != null) {
                    appendOut("MEMLOOP unpack error: ${res.error}")
                    return@post
                }
                AsrBridge.nativeFreeModels()
                appendOut("MEMLOOP start pss=${pssMb()} rss=${rssMb()} MB; ${unloadedBaselineText()}")
                for (i in 1..10) {
                    if (cancelRequested.get()) {
                        appendOut("MEMLOOP ABORTED")
                        return@post
                    }
                    val err = AsrBridge.nativeLoad(res.asrPath, res.vadPath)
                    if (err.isNotEmpty()) {
                        appendOut("MEMLOOP load$i error: $err")
                        return@post
                    }
                    AsrBridge.nativePinAndSetThreads(0)
                    val loadedPss = pssMb()
                    val loadedRss = rssMb()
                    AsrBridge.nativeFreeModels()
                    val freePss = pssMb()
                    appendOut("MEMLOOP $i loaded pss=$loadedPss rss=$loadedRss loadedOverBaseline=${overBaseline(loadedPss)}; free pss=$freePss rss=${rssMb()} freeOverBaseline=${overBaseline(freePss)}")
                }
                setStatus("memloop done")
            } finally {
                recording.set(false)
            }
        }
    }

    private data class Phrase(val text: String, val keywords: List<String>)

    private data class PhraseResult(
        val live: String,
        val final: String,
        val durationMs: Long,
        val error: String?,
        val stopToFinalMs: Long = -1L,
        val captureLatencyMs: Long = -1L,
        val sessionPssPeakMb: Int = 0
    )

    private fun onTtsPressed() {
        withAudioPermission("tts") { runTtsTests() }
    }

    private fun loadPhrases(lang: String): List<Phrase> {
        val root = JSONObject(assets.open("test-phrases.json").bufferedReader().use { it.readText() })
        val out = ArrayList<Phrase>()
        fun addFrom(key: String) {
            val arr = root.optJSONArray(key) ?: return
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                val kws = o.optJSONArray("keywords")
                val list = ArrayList<String>()
                if (kws != null) for (k in 0 until kws.length()) list.add(kws.getString(k))
                out.add(Phrase(o.getString("text"), list))
            }
        }
        addFrom(lang)
        if (lang == "ru") addFrom("mixed")
        return out
    }

    private fun normText(s: String): String {
        return s.lowercase().replace('ё', 'е').replace(Regex("[^a-zа-я0-9]+"), " ").trim()
    }

    private fun keywordsHit(text: String, keywords: List<String>): Boolean {
        if (keywords.isEmpty()) return false
        val t = " " + normText(text) + " "
        return keywords.all { t.contains(" " + normText(it) + " ") }
    }

    private fun unescapeJson(s: String): String {
        val sb = StringBuilder()
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (c == '\\' && i + 1 < s.length) {
                val n = s[i + 1]
                when (n) {
                    'n', 'r', 't' -> { sb.append(' '); i += 2 }
                    'u' -> {
                        if (i + 6 <= s.length) {
                            val code = s.substring(i + 2, i + 6).toIntOrNull(16)
                            if (code != null) { sb.append(code.toChar()); i += 6 } else { sb.append(c); i++ }
                        } else { sb.append(c); i++ }
                    }
                    else -> { sb.append(n); i += 2 }
                }
            } else {
                sb.append(c); i++
            }
        }
        return sb.toString()
    }

    private fun extractTexts(json: String): String {
        if (json.isEmpty()) return ""
        val re = Regex(""""text":"((?:[^"\\]|\\.)*)"""")
        return re.findAll(json).map { unescapeJson(it.groupValues[1]) }.joinToString(" ")
    }

    /** Native file pass returns JSON pieces on success and a plain error string otherwise. */
    private fun fileTranscribeError(out: String): String? {
        val t = out.trim()
        if (t.isEmpty()) return null
        return if (t.startsWith("[") || t.startsWith("{")) null else t.lineSequence().first()
    }

    private fun runTtsPhrase(speaker: TtsSpeaker, locale: Locale, lang: String, phrase: Phrase): PhraseResult {
        var err = ""
        val sessionPssPeak = peakPssDuring { err = AsrBridge.nativeStart(lang, 4) }
        if (err.isNotEmpty()) return PhraseResult("", "", 0, "start: $err")
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
        )
        val bufSize = maxOf(minBuf, CHUNK * 2 * 4)
        val record = try {
            AudioRecord(source, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize)
        } catch (e: Exception) {
            AsrBridge.nativeFreeSession()
            return PhraseResult("", "", 0, "audio init: ${e.javaClass.simpleName}")
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            AsrBridge.nativeFreeSession()
            return PhraseResult("", "", 0, "AUDIO_INIT_FAILED")
        }
        val pcmBuf = ShortArray(MAX_SAMPLES)
        var pcmLen = 0
        val chunk = ShortArray(CHUNK)
        val ttsFinished = AtomicBoolean(false)
        val ttsError = AtomicReference<String?>(null)
        val speakerThread = Thread {
            ttsError.set(speaker.speakBlocking(phrase.text, locale))
            ttsFinished.set(true)
        }
        val tStart = System.currentTimeMillis()
        var speechEndedAt = -1L
        var stopTimeMs = -1L
        var captureLatencyMs = -1L
        var firstReadSeen = false
        try {
            val tCaptureStart = System.currentTimeMillis()
            record.startRecording()
            speakerThread.start()
            while (true) {
                if (cancelRequested.get()) break
                val n = record.read(chunk, 0, CHUNK)
                val now = System.currentTimeMillis()
                if (!firstReadSeen) {
                    firstReadSeen = true
                    captureLatencyMs = now - tCaptureStart
                }
                if (n < 0) {
                    ttsError.compareAndSet(null, "record: READ_$n")
                    break
                }
                if (n > 0) {
                    val room = MAX_SAMPLES - pcmLen
                    val take = minOf(n, room)
                    if (take > 0) {
                        System.arraycopy(chunk, 0, pcmBuf, pcmLen, take)
                        pcmLen += take
                        AsrBridge.nativePush(pcmBuf.copyOfRange(pcmLen - take, pcmLen), take)
                    }
                }
                if (ttsFinished.get() && speechEndedAt < 0) speechEndedAt = now
                if (speechEndedAt >= 0 && now - speechEndedAt >= 1200) break
                if (now - tStart > 20000) break
            }
            stopTimeMs = System.currentTimeMillis()
        } catch (e: Exception) {
            stopTimeMs = System.currentTimeMillis()
            ttsError.compareAndSet(null, "record: ${e.javaClass.simpleName}")
        } finally {
            try { record.stop() } catch (_: Exception) {}
            record.release()
            try { speakerThread.join(1000) } catch (_: Exception) {}
        }
        val durationMs = System.currentTimeMillis() - tStart
        if (cancelRequested.get()) {
            speaker.stop()
            AsrBridge.nativeFreeSession()
            return PhraseResult("", "", durationMs, "cancelled")
        }
        val recordError = ttsError.get()?.takeIf { it.startsWith("record:") }
        if (recordError != null) {
            speaker.stop()
            AsrBridge.nativeFreeSession()
            return PhraseResult("", "", durationMs, recordError, -1L, captureLatencyMs, sessionPssPeak)
        }
        val finishEvents = AsrBridge.nativeFinishSession()
        AsrBridge.nativeFreeSession()
        val fileOut = if (pcmLen > 0) AsrBridge.nativeFileTranscribe(lang, 4, pcmBuf, pcmLen) else ""
        val stopToFinalMs = if (stopTimeMs >= 0) System.currentTimeMillis() - stopTimeMs else -1L
        val fileErr = fileTranscribeError(fileOut)
        val live = extractTexts(finishEvents)
        val final = extractTexts(fileOut)
        val errText = listOfNotNull(ttsError.get(), fileErr?.let { "file: $it" }).joinToString("; ").ifEmpty { null }
        return PhraseResult(live, final, durationMs, errText, stopToFinalMs, captureLatencyMs, sessionPssPeak)
    }

    private fun runTtsTests() {
        if (recording.get()) {
            setStatus("BUSY")
            appendOut("BUSY: TTS run ignored")
            return
        }
        recording.set(true)
        cancelRequested.set(false)
        stopRequested.set(false)
        worker.post {
            keepLog = true
            setStatus("tts: models...")
            val res = ModelStore.ensureModels(this)
            if (res.error != null) {
                appendOut("TTS_ERROR unpack: ${res.error}")
                keepLog = false
                recording.set(false)
                setStatus("tts error")
                return@post
            }
            val loadErr = AsrBridge.nativeLoad(res.asrPath, res.vadPath)
            if (loadErr.isNotEmpty()) {
                appendOut("TTS_ERROR load: $loadErr")
                keepLog = false
                recording.set(false)
                setStatus("tts error")
                return@post
            }
            AsrBridge.nativePinAndSetThreads(0)
            val speaker = ttsSpeaker
            if (!speaker.awaitReady(5000)) {
                appendOut("TTS_ERROR engine not ready")
                AsrBridge.nativeFreeModels()
                keepLog = false
                recording.set(false)
                setStatus("tts error")
                return@post
            }
            val lang = language
            val locale = if (lang == "ru") Locale("ru", "RU") else Locale.US
            val langOk = speaker.hasLanguage(locale)
            val am = getSystemService(AudioManager::class.java)
            val origVol = am.getStreamVolume(AudioManager.STREAM_MUSIC)
            val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            am.setStreamVolume(AudioManager.STREAM_MUSIC, maxVol, 0)
            appendOut("TTS start lang=$lang locale=$locale langAvailable=$langOk mediaVol=$origVol->$maxVol src=$source ${unloadedBaselineText()}")
            val phrases = loadPhrases(lang)
            var total = 0
            var empty = 0
            var kwOk = 0
            val stopToFinal = ArrayList<Long>()
            val started = System.currentTimeMillis()
            try {
                for ((idx, ph) in phrases.withIndex()) {
                    if (cancelRequested.get()) {
                        appendOut("TTS ABORTED at ${idx + 1}/${phrases.size}")
                        break
                    }
                    val r = runTtsPhrase(speaker, locale, lang, ph)
                    if (cancelRequested.get()) {
                        appendOut("TTS ABORTED at ${idx + 1}/${phrases.size}")
                        break
                    }
                    total++
                    val isEmpty = r.final.trim().isEmpty()
                    if (isEmpty) empty++
                    val hit = keywordsHit(r.final, ph.keywords)
                    if (hit) kwOk++
                    if (r.stopToFinalMs >= 0) stopToFinal.add(r.stopToFinalMs)
                    appendOut("TTS $lang#${idx + 1} empty=$isEmpty kw=$hit ms=${r.durationMs} stopToFinalMs=${r.stopToFinalMs} captureLatencyMs=${r.captureLatencyMs} sessionPssPeak=${r.sessionPssPeakMb} err=${r.error ?: "-"} final=\"${r.final}\" live=\"${r.live}\"")
                    setStatus("tts $lang ${idx + 1}/${phrases.size}")
                    Thread.sleep(300)
                }
            } catch (e: Exception) {
                appendOut("TTS_ERROR loop: ${e.javaClass.simpleName}")
            } finally {
                speaker.stop()
                am.setStreamVolume(AudioManager.STREAM_MUSIC, origVol, 0)
                AsrBridge.nativeFreeModels()
            }
            val ms = System.currentTimeMillis() - started
            appendOut("TTS SUMMARY lang=$lang total=$total empty=$empty keywordOk=$kwOk ms=$ms stopToFinalMs median=${medianMs(stopToFinal)} max=${stopToFinal.maxOrNull() ?: -1L} n=${stopToFinal.size} ${unloadedBaselineText()}")
            setStatus("tts done empty=$empty/$total kwOk=$kwOk")
            keepLog = false
            recording.set(false)
        }
    }

    /** Lists app files (audio? models only?) and app-uid sockets. */
    private fun runPrivacyCheck() {
        worker.post {
            setStatus("privacy check...")
            val uid = android.os.Process.myUid()
            var audio = 0
            var other = 0
            val audioExt = setOf("pcm", "wav", "3gp", "m4a", "ogg", "opus", "amr", "aac", "mp3", "raw")
            fun walk(dir: java.io.File?, label: String) {
                if (dir == null || !dir.exists()) {
                    appendOut("PRIVACY dir $label: absent")
                    return
                }
                val all = dir.walkTopDown().filter { it.isFile }.toList()
                appendOut("PRIVACY dir $label: files=${all.size} bytes=${all.sumOf { it.length() }}")
                for (f in all) {
                    val rel = f.absolutePath.removePrefix(dir.absolutePath)
                    val low = rel.lowercase()
                    val ext = f.extension.lowercase()
                    val isModel = low.contains("/asr/en-ru-uk/") && (ext == "tzf" || ext == "onnx")
                    if (ext in audioExt || low.contains("pcm") || low.contains("audio")) audio++
                    else if (!isModel) other++
                    appendOut("PRIVACY file $label$rel bytes=${f.length()} model=$isModel")
                }
            }
            walk(filesDir, "filesDir")
            walk(cacheDir, "cacheDir")
            walk(codeCacheDir, "codeCacheDir")
            walk(getExternalFilesDir(null), "externalFilesDir")
            appendOut("PRIVACY summary audioFiles=$audio nonModelFiles=$other uid=$uid")
            var socks = 0
            var procNetBlocked = false
            for (n in listOf("tcp", "tcp6", "udp", "udp6")) {
                try {
                    val f = java.io.File("/proc/net/$n")
                    if (!f.exists()) continue
                    val lines = f.readLines().drop(1)
                    for (l in lines) {
                        val cols = l.trim().split(Regex("\\s+"))
                        if (cols.getOrNull(7)?.toIntOrNull() == uid) {
                            socks++
                            appendOut("PRIVACY socket $n: ${l.trim()}")
                        }
                    }
                } catch (e: Exception) {
                    procNetBlocked = true
                }
            }
            if (procNetBlocked) appendOut("PRIVACY sockets: /proc/net not readable by app (Android 15)")
            appendOut("PRIVACY sockets uid=$uid count=$socks")
            setStatus("privacy done")
        }
    }

    private fun onStressPressed() {
        withAudioPermission("stress") { runStress30() }
    }

    private fun makeNoiseTrack(): AudioTrack {
        val n = SAMPLE_RATE * 2
        val buf = ShortArray(n)
        val rnd = java.util.Random(42)
        for (i in 0 until n) buf[i] = (rnd.nextInt(32767) - 16384).toShort()
        val track = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build()
            )
            .setBufferSizeInBytes(buf.size * 2)
            .setTransferMode(AudioTrack.MODE_STATIC)
            .build()
        track.write(buf, 0, buf.size)
        @Suppress("DEPRECATION")
        track.setLoopPoints(0, buf.size, -1)
        track.play()
        return track
    }

    private fun runNoiseRepeats() {
        withAudioPermission("noise") { runNoiseRepeatsNow() }
    }

    private fun runNoiseRepeatsNow() {
        if (recording.get()) {
            setStatus("BUSY")
            appendOut("BUSY: noise run ignored")
            return
        }
        recording.set(true)
        cancelRequested.set(false)
        stopRequested.set(false)
        worker.post {
            val baseline = if (AsrBridge.nativeLangCount() > 0) -1 else pssMb()
            appendOut(if (baseline >= 0) "NOISE baselinePss=$baseline MB" else "NOISE baselinePss=unavailable (models already loaded)")
            setStatus("noise: models...")
            val res = ModelStore.ensureModels(this)
            if (res.error != null) {
                appendOut("NOISE_ERROR unpack: ${res.error}")
                recording.set(false)
                return@post
            }
            val loadErr = AsrBridge.nativeLoad(res.asrPath, res.vadPath)
            if (loadErr.isNotEmpty()) {
                appendOut("NOISE_ERROR load: $loadErr")
                recording.set(false)
                return@post
            }
            AsrBridge.nativePinAndSetThreads(0)
            val lang = language
            val am = getSystemService(AudioManager::class.java)
            val origVol = am.getStreamVolume(AudioManager.STREAM_MUSIC)
            am.setStreamVolume(AudioManager.STREAM_MUSIC, am.getStreamMaxVolume(AudioManager.STREAM_MUSIC), 0)
            appendOut("NOISE_REPEAT start lang=$lang src=$source")
            try {
                runStressOne("noise", lang, null, null, baseline)
                if (!cancelRequested.get()) runStressOne("noise", lang, null, null, baseline)
            } catch (e: Exception) {
                appendOut("NOISE_ERROR: ${e.javaClass.simpleName}")
            } finally {
                am.setStreamVolume(AudioManager.STREAM_MUSIC, origVol, 0)
                AsrBridge.nativeFreeModels()
            }
            recording.set(false)
            setStatus("noise repeats done")
        }
    }

    private fun runStress30() {
        if (recording.get()) {
            setStatus("BUSY")
            appendOut("BUSY: stress ignored")
            return
        }
        recording.set(true)
        cancelRequested.set(false)
        stopRequested.set(false)
        worker.post {
            val baseline = if (AsrBridge.nativeLangCount() > 0) -1 else pssMb()
            appendOut(if (baseline >= 0) "STRESS baselinePss=$baseline MB" else "STRESS baselinePss=unavailable (models already loaded)")
            setStatus("stress: models...")
            val res = ModelStore.ensureModels(this)
            if (res.error != null) {
                appendOut("STRESS_ERROR unpack: ${res.error}")
                recording.set(false)
                return@post
            }
            val loadErr = AsrBridge.nativeLoad(res.asrPath, res.vadPath)
            if (loadErr.isNotEmpty()) {
                appendOut("STRESS_ERROR load: $loadErr")
                recording.set(false)
                return@post
            }
            AsrBridge.nativePinAndSetThreads(0)
            val speaker = ttsSpeaker
            if (!speaker.awaitReady(5000)) {
                appendOut("STRESS_ERROR tts not ready")
                AsrBridge.nativeFreeModels()
                recording.set(false)
                return@post
            }
            val lang = language
            val locale = if (lang == "ru") Locale("ru", "RU") else Locale.US
            val am = getSystemService(AudioManager::class.java)
            val origVol = am.getStreamVolume(AudioManager.STREAM_MUSIC)
            am.setStreamVolume(AudioManager.STREAM_MUSIC, am.getStreamMaxVolume(AudioManager.STREAM_MUSIC), 0)
            appendOut("STRESS start lang=$lang src=$source")
            try {
                runStressOne("silence", lang, null, null, baseline)
                if (!cancelRequested.get()) runStressOne("noise", lang, null, null, baseline)
                if (!cancelRequested.get()) runStressOne("speech", lang, speaker, locale, baseline)
            } catch (e: Exception) {
                appendOut("STRESS_ERROR: ${e.javaClass.simpleName}")
            } finally {
                speaker.stop()
                am.setStreamVolume(AudioManager.STREAM_MUSIC, origVol, 0)
                AsrBridge.nativeFreeModels()
            }
            recording.set(false)
            setStatus("stress done")
        }
    }

    private fun runStressOne(kind: String, lang: String, speaker: TtsSpeaker?, locale: Locale?, baselinePss: Int) {
        if (cancelRequested.get()) {
            appendOut("STRESS $kind cancelled")
            return
        }
        setStatus("stress: $kind")
        var err = ""
        val pssSessionPeak = peakPssDuring { err = AsrBridge.nativeStart(lang, 4) }
        if (err.isNotEmpty()) {
            appendOut("STRESS $kind start error: $err")
            return
        }
        var noiseTrack: AudioTrack? = null
        var speechThread: Thread? = null
        val stopPlayback = AtomicBoolean(false)
        val pssStart = pssMb()
        val rssStart = rssMb()
        var pcmBuf = ShortArray(0)
        var pcmLen = 0
        var partials = 0
        var firstPartialMs = -1L
        var lastPush = ""
        var maxReached = false
        var durationMs = 0L
        var speechOnsetMs = -1L
        var captureLatencyMs = -1L
        val sampler = PssSampler()
        var pssDuring = 0
        var rssDuring = 0
        var pssEnd = 0
        var rssEnd = 0
        var finishMs = 0L
        var fileMs = 0L
        var stopToFinalMs = -1L
        var finishEvents = ""
        var fileOut = ""
        try {
            sampler.start()
            val rr = recordAudio(
                source = source,
                maxDurationMs = maxDurationMs.toLong(),
                stopFlag = cancelRequested,
                onRecordingStarted = {
                    val sp = speaker
                    val loc = locale
                    if (kind == "noise") {
                        noiseTrack = makeNoiseTrack()
                    } else if (kind == "speech" && sp != null && loc != null) {
                        val phrases = loadPhrases(lang)
                        speechThread = Thread {
                            var i = 0
                            while (!stopPlayback.get() && phrases.isNotEmpty()) {
                                sp.speakBlocking(phrases[i % phrases.size].text, loc)
                                i++
                            }
                        }
                        speechThread?.start()
                    }
                },
                onStopped = {
                    stopPlayback.set(true)
                    try { noiseTrack?.stop(); noiseTrack?.release() } catch (_: Exception) {}
                    try { speechThread?.join(1500) } catch (_: Exception) {}
                }
            )
            if (rr.initError != null) {
                AsrBridge.nativeFreeSession()
                appendOut(if (rr.initError == "STATE") "STRESS $kind AUDIO_INIT_FAILED" else "STRESS $kind audio init: ${rr.initError}")
                return
            }
            if (rr.recordError != null) appendOut("STRESS $kind record error: ${rr.recordError}")
            if (cancelRequested.get()) {
                AsrBridge.nativeFreeSession()
                appendOut("STRESS $kind ABORTED")
                return
            }
            pcmBuf = rr.pcm
            pcmLen = rr.pcmLen
            partials = rr.partialEvents
            firstPartialMs = rr.firstPartialMs
            lastPush = rr.lastPush
            maxReached = rr.maxReached
            durationMs = rr.durationMs
            speechOnsetMs = rr.speechOnsetMs
            captureLatencyMs = rr.captureLatencyMs
            pssDuring = pssMb()
            rssDuring = rssMb()
            sampler.beginFinish()
            val tFinish = System.currentTimeMillis()
            finishEvents = AsrBridge.nativeFinishSession()
            finishMs = System.currentTimeMillis() - tFinish
            AsrBridge.nativeFreeSession()
            sampler.beginFile()
            val tFile = System.currentTimeMillis()
            fileOut = if (pcmLen > 0) AsrBridge.nativeFileTranscribe(lang, 4, pcmBuf, pcmLen) else ""
            fileMs = System.currentTimeMillis() - tFile
            stopToFinalMs = if (rr.stopTimeMs >= 0) System.currentTimeMillis() - rr.stopTimeMs else -1L
            pssEnd = pssMb()
            rssEnd = rssMb()
        } finally {
            sampler.stop()
        }
        val final = extractTexts(fileOut)
        val live = extractTexts(finishEvents)
        val fileErr = fileTranscribeError(fileOut)
        val overallPeak = maxOf(sampler.peakRecordMb, sampler.peakFinishMb, sampler.peakFileMb)
        appendOut("STRESS $kind durationMs=$durationMs samples=$pcmLen maxDuration=$maxReached speechOnsetMs=$speechOnsetMs firstPartialMs=$firstPartialMs captureLatencyMs=$captureLatencyMs partials=$partials finishMs=$finishMs filePassMs=$fileMs stopToFinalMs=$stopToFinalMs fileErr=${fileErr ?: "-"} pss=$pssStart/$pssDuring/$pssEnd rss=$rssStart/$rssDuring/$rssEnd finalLen=${final.length}")
        val baselineText = if (baselinePss >= 0) "$baselinePss MB" else "unavailable"
        val overText = if (baselinePss >= 0) "${overallPeak - baselinePss} MB" else "unavailable"
        appendOut("STRESS $kind PSS_PEAK record=${sampler.peakRecordMb} (n=${sampler.recordSamples}) finish=${sampler.peakFinishMb} (n=${sampler.finishSamples}) file=${sampler.peakFileMb} (n=${sampler.fileSamples}) sessionCreate=$pssSessionPeak overall=$overallPeak MB baseline=$baselineText overBaseline=$overText sessionCreateOverUnloadedBaseline=${overBaseline(pssSessionPeak)} overallOverUnloadedBaseline=${overBaseline(overallPeak)} ${unloadedBaselineText()}")
        appendOut("STRESS $kind final=\"${final.take(200)}\" live=\"${live.take(120)}\" lastPushLen=${lastPush.length}")
        Thread.sleep(1000)
    }

    private fun editDistance(a: List<String>, b: List<String>): Int {
        val n = a.size
        val m = b.size
        var prev = IntArray(m + 1) { it }
        for (i in 1..n) {
            val cur = IntArray(m + 1)
            cur[0] = i
            for (j in 1..m) {
                val cost = if (a[i - 1] == b[j - 1]) 0 else 1
                cur[j] = minOf(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            }
            prev = cur
        }
        return prev[m]
    }

    private fun normWords(s: String): List<String> = normText(s).split(" ").filter { it.isNotEmpty() }

    private fun wer(ref: String, hyp: String): Double {
        val r = normWords(ref)
        val h = normWords(hyp)
        if (r.isEmpty()) return 0.0
        return editDistance(r, h).toDouble() / r.size
    }

    private fun cer(ref: String, hyp: String): Double {
        val r = normText(ref).replace(" ", "")
        val h = normText(hyp).replace(" ", "")
        if (r.isEmpty()) return 0.0
        val charsR = r.map { it.toString() }
        val charsH = h.map { it.toString() }
        return editDistance(charsR, charsH).toDouble() / charsR.size
    }

    private fun wordsOf(arr: JSONArray?): List<String> {
        val out = ArrayList<String>()
        if (arr != null) for (i in 0 until arr.length()) out.add(arr.getJSONObject(i).getString("text"))
        return out
    }

    private fun runLong10Tests() {
        withAudioPermission("long") { runLong10TestsNow() }
    }

    private fun runLong10TestsNow() {
        if (recording.get()) {
            setStatus("BUSY")
            appendOut("BUSY: long run ignored")
            return
        }
        recording.set(true)
        cancelRequested.set(false)
        stopRequested.set(false)
        worker.post {
            setStatus("long: models...")
            val res = ModelStore.ensureModels(this)
            if (res.error != null) {
                appendOut("LONG_ERROR unpack: ${res.error}")
                recording.set(false)
                return@post
            }
            val loadErr = AsrBridge.nativeLoad(res.asrPath, res.vadPath)
            if (loadErr.isNotEmpty()) {
                appendOut("LONG_ERROR load: $loadErr")
                recording.set(false)
                return@post
            }
            AsrBridge.nativePinAndSetThreads(0)
            val speaker = ttsSpeaker
            if (!speaker.awaitReady(5000)) {
                appendOut("LONG_ERROR tts not ready")
                AsrBridge.nativeFreeModels()
                recording.set(false)
                return@post
            }
            val lang = language
            val locale = if (lang == "ru") Locale("ru", "RU") else Locale.US
            val am = getSystemService(AudioManager::class.java)
            val origVol = am.getStreamVolume(AudioManager.STREAM_MUSIC)
            am.setStreamVolume(AudioManager.STREAM_MUSIC, am.getStreamMaxVolume(AudioManager.STREAM_MUSIC), 0)
            val longStopToFinal = ArrayList<Long>()
            try {
                val root = JSONObject(assets.open("test-phrases.json").bufferedReader().use { it.readText() })
                val arr = root.optJSONArray("long10") ?: JSONArray()
                for (i in 0 until arr.length()) {
                    if (cancelRequested.get()) {
                        appendOut("LONG ABORTED")
                        break
                    }
                    val o = arr.getJSONObject(i)
                    if (o.optString("lang") != lang) continue
                    val stf = runLong10One(speaker, locale, lang, o.getString("text"))
                    if (stf >= 0) longStopToFinal.add(stf)
                }
                appendOut("LONG SUMMARY lang=$lang stopToFinalMs median=${medianMs(longStopToFinal)} max=${longStopToFinal.maxOrNull() ?: -1L} n=${longStopToFinal.size} ${unloadedBaselineText()}")
            } catch (e: Exception) {
                appendOut("LONG_ERROR: ${e.javaClass.simpleName}")
            } finally {
                speaker.stop()
                am.setStreamVolume(AudioManager.STREAM_MUSIC, origVol, 0)
                AsrBridge.nativeFreeModels()
            }
            recording.set(false)
            setStatus("long done")
        }
    }

    private fun runLong10One(speaker: TtsSpeaker, locale: Locale, lang: String, refText: String): Long {
        setStatus("long: recording")
        var err = ""
        val pssSessionPeak = peakPssDuring { err = AsrBridge.nativeStart(lang, 4) }
        if (err.isNotEmpty()) {
            appendOut("LONG start error: $err")
            return -1L
        }
        val ttsDone = AtomicBoolean(false)
        val ttsError = AtomicReference<String?>(null)
        val committed = ArrayList<String>()
        var openWords: List<String> = emptyList()
        var partialEvents = 0
        val speakerThread = Thread {
            ttsError.set(speaker.speakBlocking(refText, locale, 20000))
            ttsDone.set(true)
        }
        var speechEndedAt = -1L
        val rr = recordAudio(
            source = source,
            maxDurationMs = 60_000,
            stopFlag = cancelRequested,
            onRecordingStarted = { speakerThread.start() },
            stopWhen = { elapsed, now ->
                if (ttsDone.get() && speechEndedAt < 0) speechEndedAt = now
                (speechEndedAt >= 0 && now - speechEndedAt >= 500) || elapsed > 20000
            },
            onEvents = { _, parsed ->
                for (e in parsed) {
                    when (e.type) {
                        "commit" -> committed.addAll(e.words)
                        "partial" -> {
                            partialEvents++
                            openWords = e.open + e.tail
                        }
                    }
                }
            },
            onStopped = {
                try {
                    speakerThread.join(1500)
                } catch (_: Exception) {
                }
            }
        )
        if (rr.initError != null) {
            AsrBridge.nativeFreeSession()
            appendOut(if (rr.initError == "STATE") "LONG AUDIO_INIT_FAILED" else "LONG audio init: ${rr.initError}")
            return -1L
        }
        if (rr.recordError != null) {
            AsrBridge.nativeFreeSession()
            appendOut("LONG $lang RECORD_ERROR: ${rr.recordError}")
            return -1L
        }
        if (cancelRequested.get()) {
            AsrBridge.nativeFreeSession()
            appendOut("LONG $lang ABORTED")
            return -1L
        }
        val durationMs = rr.durationMs
        val pcmBuf = rr.pcm
        val pcmLen = rr.pcmLen
        val liveText = (committed + openWords).joinToString(" ").trim()
        val tFinishStart = System.currentTimeMillis()
        val finishEvents = AsrBridge.nativeFinishSession()
        val finishMs = System.currentTimeMillis() - tFinishStart
        AsrBridge.nativeFreeSession()
        val tFile = System.currentTimeMillis()
        val fileOut = if (pcmLen > 0) AsrBridge.nativeFileTranscribe(lang, 4, pcmBuf, pcmLen) else ""
        val fileMs = System.currentTimeMillis() - tFile
        val stopToFinalMs = if (rr.stopTimeMs >= 0) System.currentTimeMillis() - rr.stopTimeMs else -1L
        val fileErr = fileTranscribeError(fileOut)
        val finalText = extractTexts(fileOut)
        val finishLive = extractTexts(finishEvents)
        appendOut("LONG $lang durationMs=$durationMs stopToFinalMs=$stopToFinalMs captureLatencyMs=${rr.captureLatencyMs} sessionPssPeak=$pssSessionPeak finishMs=$finishMs fileMs=$fileMs fileErr=${fileErr ?: "-"} partialEvents=$partialEvents err=${ttsError.get() ?: "-"}")
        appendOut("LONG $lang WER live=${String.format("%.3f", wer(refText, liveText))} final=${String.format("%.3f", wer(refText, finalText))}; CER live=${String.format("%.3f", cer(refText, liveText))} final=${String.format("%.3f", cer(refText, finalText))}")
        appendOut("LONG $lang finalHandler=\"$finishLive\"")
        appendOut("LONG $lang ref=\"$refText\"")
        appendOut("LONG $lang partial=\"$liveText\"")
        appendOut("LONG $lang final=\"$finalText\"")
        return stopToFinalMs
    }

    private val liveFailedRu = listOf(
        "Интерстеллар", "Побег из Шоушенка", "Зелёная миля", "Форрест Гамп",
        "Найди Matrix", "Сериал про IT support"
    )
    private val liveFailedEn = listOf(
        "Matrix", "Star Wars The Empire Strikes Back", "Pulp Fiction",
        "The Dark Knight", "Find a series about spaceships and distant galaxies",
        "Harry Potter and the Philosopher's Stone"
    )

    private fun onLiveFailedPressed() {
        withAudioPermission("live") { runLiveFailed() }
    }

    /** Live human voice run: shows each failed phrase, records 6.5 s, prints the final text. */
    private fun runLiveFailed() {
        if (recording.get()) {
            setStatus("BUSY")
            appendOut("BUSY: live run ignored")
            return
        }
        recording.set(true)
        cancelRequested.set(false)
        stopRequested.set(false)
        worker.post {
            keepLog = true
            setStatus("live: models...")
            val res = ModelStore.ensureModels(this)
            if (res.error != null) {
                appendOut("LIVE_ERROR unpack: ${res.error}")
                keepLog = false
                recording.set(false)
                return@post
            }
            val loadErr = AsrBridge.nativeLoad(res.asrPath, res.vadPath)
            if (loadErr.isNotEmpty()) {
                appendOut("LIVE_ERROR load: $loadErr")
                keepLog = false
                recording.set(false)
                return@post
            }
            AsrBridge.nativePinAndSetThreads(0)
            val lang = language
            val failed = if (lang == "ru") liveFailedRu else liveFailedEn
            val locale = if (lang == "ru") Locale("ru", "RU") else Locale.US
            val all = loadPhrases(lang)
            val phrases = ArrayList<Phrase>()
            for (text in failed) {
                val hit = all.firstOrNull { it.text == text }
                if (hit != null) phrases.add(hit) else appendOut("LIVE missing phrase: $text")
            }
            appendOut("LIVE start lang=$lang src=VOICE_RECOGNITION phrases=${phrases.size} repeats=2 ${unloadedBaselineText()}")
            val liveStopToFinal = ArrayList<Long>()
            try {
                for (rep in 1..2) {
                    if (cancelRequested.get()) break
                    for ((idx, ph) in phrases.withIndex()) {
                        if (cancelRequested.get()) break
                        setStatus("live $lang $rep/$idx")
                        runOnUiThread {
                            Toast.makeText(this, "${idx + 1}/${phrases.size} (повтор $rep): ${ph.text}", Toast.LENGTH_LONG).show()
                        }
                        appendOut("LIVE $lang rep$rep say: ${ph.text}")
                        Thread.sleep(1800)
                        val r = recordLivePhrase(lang, 6500)
                        if (r.stopToFinalMs >= 0) liveStopToFinal.add(r.stopToFinalMs)
                        appendOut("LIVE $lang rep$rep #${idx + 1} final=\"${r.finalText}\" stopToFinalMs=${r.stopToFinalMs} captureLatencyMs=${r.captureLatencyMs} sessionPssPeak=${r.sessionPssPeakMb}")
                        setStatus("live $lang rep$rep ${idx + 1}/${phrases.size}")
                        Thread.sleep(1200)
                    }
                }
            } catch (e: Exception) {
                appendOut("LIVE_ERROR: ${e.javaClass.simpleName}")
            } finally {
                AsrBridge.nativeFreeModels()
            }
            appendOut("LIVE SUMMARY lang=$lang stopToFinalMs median=${medianMs(liveStopToFinal)} max=${liveStopToFinal.maxOrNull() ?: -1L} n=${liveStopToFinal.size} ${unloadedBaselineText()}")
            appendOut("LIVE done lang=$lang")
            keepLog = false
            recording.set(false)
            setStatus("live done")
        }
    }

    private data class LiveResult(
        val finalText: String,
        val stopToFinalMs: Long = -1L,
        val captureLatencyMs: Long = -1L,
        val sessionPssPeakMb: Int = 0
    )

    private fun recordLivePhrase(lang: String, recordMs: Long): LiveResult {
        var err = ""
        val pssSessionPeak = peakPssDuring { err = AsrBridge.nativeStart(lang, 4) }
        if (err.isNotEmpty()) return LiveResult("START_ERROR $err")
        val rr = recordAudio(MediaRecorder.AudioSource.VOICE_RECOGNITION, recordMs, cancelRequested)
        if (rr.initError != null) {
            AsrBridge.nativeFreeSession()
            return LiveResult(if (rr.initError == "STATE") "AUDIO_INIT_FAILED" else "AUDIO_INIT_FAILED ${rr.initError}")
        }
        if (rr.recordError != null) {
            AsrBridge.nativeFreeSession()
            return LiveResult("RECORD_ERROR ${rr.recordError}")
        }
        if (cancelRequested.get()) {
            AsrBridge.nativeFreeSession()
            return LiveResult("ABORTED")
        }
        AsrBridge.nativeFinishSession()
        AsrBridge.nativeFreeSession()
        val fileOut = if (rr.pcmLen > 0) AsrBridge.nativeFileTranscribe(lang, 4, rr.pcm, rr.pcmLen) else ""
        val stopToFinalMs = if (rr.stopTimeMs >= 0) System.currentTimeMillis() - rr.stopTimeMs else -1L
        fileTranscribeError(fileOut)?.let { return LiveResult("FILE_ERROR $it", stopToFinalMs, rr.captureLatencyMs, pssSessionPeak) }
        return LiveResult(extractTexts(fileOut), stopToFinalMs, rr.captureLatencyMs, pssSessionPeak)
    }

    private fun onJsResponsivenessPressed() {
        withAudioPermission("js") { runJsResponsiveness() }
    }

    private fun uiReset() {
        val latch = CountDownLatch(1)
        runOnUiThread {
            uiMaxGapMs = 0L
            uiTicks = 0L
            uiLastTick = SystemClock.uptimeMillis()
            latch.countDown()
        }
        latch.await(2, TimeUnit.SECONDS)
    }

    private fun jsReset() {
        val latch = CountDownLatch(1)
        runOnUiThread {
            if (webViewDestroyed) {
                latch.countDown()
            } else {
                try {
                    webView.evaluateJavascript("window.__ompReset && window.__ompReset()") { latch.countDown() }
                } catch (_: Exception) {
                    latch.countDown()
                }
            }
        }
        latch.await(3, TimeUnit.SECONDS)
    }

    /** Returns (maxGapMs, ticks) from the WebView JS ticker. */
    private fun jsStats(): Pair<Long, Long> {
        val latch = CountDownLatch(1)
        val result = AtomicReference<String?>(null)
        runOnUiThread {
            if (webViewDestroyed) {
                latch.countDown()
            } else {
                try {
                    webView.evaluateJavascript("window.__ompStats ? window.__ompStats() : ''") {
                        result.set(it)
                        latch.countDown()
                    }
                } catch (_: Exception) {
                    latch.countDown()
                }
            }
        }
        latch.await(3, TimeUnit.SECONDS)
        val raw = (result.get() ?: "").trim().replace("\"", "")
        val parts = raw.split(",")
        val maxGap = parts.getOrNull(0)?.toDoubleOrNull()?.toLong() ?: -1L
        val ticks = parts.getOrNull(1)?.toDoubleOrNull()?.toLong() ?: -1L
        return Pair(maxGap, ticks)
    }

    /** Measures JS (WebView) and main-thread timer gaps during load, session and stop->final. */
    private fun runJsResponsiveness() {
        if (recording.get()) {
            setStatus("BUSY")
            appendOut("BUSY: JS test ignored")
            return
        }
        recording.set(true)
        cancelRequested.set(false)
        stopRequested.set(false)
        worker.post {
            keepLog = true
            val waitStart = System.currentTimeMillis()
            while (!jsReady && System.currentTimeMillis() - waitStart < 5000) Thread.sleep(50)
            appendOut("JS_TEST start jsReady=$jsReady")
            val res = ModelStore.ensureModels(this)
            if (res.error != null) {
                appendOut("JS_TEST unpack error: ${res.error}")
                keepLog = false
                recording.set(false)
                return@post
            }
            // Phase 1: model load.
            uiReset()
            jsReset()
            val t0 = System.currentTimeMillis()
            val loadErr = AsrBridge.nativeLoad(res.asrPath, res.vadPath)
            val loadMs = System.currentTimeMillis() - t0
            val (loadJs, loadJsTicks) = jsStats()
            val loadUi = uiMaxGapMs
            val loadUiTicks = uiTicks
            appendOut("JS_TEST load loadMs=$loadMs err=[$loadErr] jsMaxGapMs=$loadJs jsTicks=$loadJsTicks uiMaxGapMs=$loadUi uiTicks=$loadUiTicks")
            if (loadErr.isNotEmpty()) {
                keepLog = false
                recording.set(false)
                return@post
            }
            AsrBridge.nativePinAndSetThreads(0)
            // Phase 2: active session (8 s of recorded noise, live partial path).
            val lang = language
            val am = getSystemService(AudioManager::class.java)
            val origVol = am.getStreamVolume(AudioManager.STREAM_MUSIC)
            am.setStreamVolume(AudioManager.STREAM_MUSIC, am.getStreamMaxVolume(AudioManager.STREAM_MUSIC), 0)
            var noise: AudioTrack? = null
            var record: AudioRecord? = null
            val pcmBuf = ShortArray(MAX_SAMPLES)
            var pcmLen = 0
            var sessionMs = 0L
            var partialEvents = 0
            var captureLatencyMs = -1L
            var recordError: String? = null
            var recordingStoppedAt = -1L
            var pssSessionPeak = 0
            var sessionJs = -1L
            var sessionJsTicks = -1L
            var sessionUi = -1L
            var sessionUiTicks = -1L
            try {
                var startErr = ""
                pssSessionPeak = peakPssDuring { startErr = AsrBridge.nativeStart(lang, 4) }
                if (startErr.isNotEmpty()) {
                    appendOut("JS_TEST session start error: $startErr")
                } else {
                    val minBuf = AudioRecord.getMinBufferSize(
                        SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
                    )
                    val bufSize = maxOf(minBuf, CHUNK * 2 * 4)
                    record = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize)
                    if (record.state != AudioRecord.STATE_INITIALIZED) {
                        appendOut("JS_TEST session AUDIO_INIT_FAILED")
                        record.release()
                        record = null
                        AsrBridge.nativeFreeSession()
                    } else {
                        noise = makeNoiseTrack()
                        val chunk = ShortArray(CHUNK)
                        uiReset()
                        jsReset()
                        val tS = System.currentTimeMillis()
                        val tCaptureStart = System.currentTimeMillis()
                        record.startRecording()
                        var firstRead = true
                        while (System.currentTimeMillis() - tS < 8000 && !cancelRequested.get()) {
                            val n = record.read(chunk, 0, CHUNK)
                            if (firstRead) {
                                firstRead = false
                                captureLatencyMs = System.currentTimeMillis() - tCaptureStart
                            }
                            if (n < 0) {
                                recordError = "READ_$n"
                                break
                            }
                            if (n == 0) continue
                            val room = MAX_SAMPLES - pcmLen
                            val take = minOf(n, room)
                            if (take > 0) {
                                System.arraycopy(chunk, 0, pcmBuf, pcmLen, take)
                                pcmLen += take
                                val ev = AsrBridge.nativePush(pcmBuf.copyOfRange(pcmLen - take, pcmLen), take)
                                if (ev.contains("\"partial\"")) partialEvents++
                            }
                        }
                        recordingStoppedAt = System.currentTimeMillis()
                        sessionMs = recordingStoppedAt - tS
                        val st = jsStats()
                        sessionJs = st.first
                        sessionJsTicks = st.second
                        sessionUi = uiMaxGapMs
                        sessionUiTicks = uiTicks
                    }
                }
            } catch (e: Exception) {
                appendOut("JS_TEST session error: ${e.javaClass.simpleName}")
            } finally {
                try { noise?.stop(); noise?.release() } catch (_: Exception) {}
                try { record?.stop(); record?.release() } catch (_: Exception) {}
                am.setStreamVolume(AudioManager.STREAM_MUSIC, origVol, 0)
            }
            appendOut("JS_TEST session durationMs=$sessionMs partials=$partialEvents captureLatencyMs=$captureLatencyMs sessionPssPeak=$pssSessionPeak jsMaxGapMs=$sessionJs jsTicks=$sessionJsTicks uiMaxGapMs=$sessionUi uiTicks=$sessionUiTicks recordError=${recordError ?: "-"}")
            if (recordError != null) {
                AsrBridge.nativeFreeSession()
                AsrBridge.nativeFreeModels()
                appendOut("JS_TEST ABORTED record error: $recordError")
                keepLog = false
                recording.set(false)
                setStatus("JS test aborted")
                return@post
            }
            if (cancelRequested.get()) {
                AsrBridge.nativeFreeSession()
                AsrBridge.nativeFreeModels()
                appendOut("JS_TEST ABORTED")
                keepLog = false
                recording.set(false)
                setStatus("JS test aborted")
                return@post
            }
            // Phase 3: stop -> final (finish session + file second pass).
            uiReset()
            jsReset()
            val tStop = System.currentTimeMillis()
            val stopPrepMs = if (recordingStoppedAt > 0) tStop - recordingStoppedAt else -1L
            AsrBridge.nativeFinishSession()
            val finishMs = System.currentTimeMillis() - tStop
            AsrBridge.nativeFreeSession()
            val fileOut = if (pcmLen > 0) AsrBridge.nativeFileTranscribe(lang, 4, pcmBuf, pcmLen) else ""
            val fileErr = fileTranscribeError(fileOut)
            val finalText = extractTexts(fileOut)
            val stopToFinalMs = System.currentTimeMillis() - tStop
            val (stopJs, stopJsTicks) = jsStats()
            val stopUi = uiMaxGapMs
            val stopUiTicks = uiTicks
            appendOut("JS_TEST stopToFinal finishMs=$finishMs stopToFinalMs=$stopToFinalMs stopPrepMs=$stopPrepMs fileErr=${fileErr ?: "-"} finalLen=${finalText.length} jsMaxGapMs=$stopJs jsTicks=$stopJsTicks uiMaxGapMs=$stopUi uiTicks=$stopUiTicks")
            AsrBridge.nativeFreeModels()
            appendOut("JS_TEST done")
            keepLog = false
            recording.set(false)
            setStatus("JS test done")
        }
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(uiTicker)
        stopRequested.set(true)
        cancelRequested.set(true)
        webViewDestroyed = true
        try {
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.stopLoading()
            webView.destroy()
        } catch (_: Exception) {
        }
        // TTS shutdown runs on the serial worker so it never races an active run.
        worker.post { ttsSpeaker.shutdown() }
        super.onDestroy()
    }

    companion object {
        private const val SAMPLE_RATE = 16000
        private const val CHUNK = 320 // 20 ms
        private const val MAX_SAMPLES = SAMPLE_RATE * 30
        private const val MAX_LOG_CHARS = 2000
        private const val SPEECH_ONSET_PEAK = 800
        private const val KEY_PENDING_AUDIO_ACTION = "pendingAudioActionId"
        private const val KEY_LANGUAGE = "language"
        private const val KEY_SOURCE = "audioSource"
        /** Unloaded process baseline captured before any ASR model load. */
        private val unloadedBaselineMb = AtomicInteger(-1)
        private val workerLock = Any()
        private var sharedThread: HandlerThread? = null
        private var sharedWorker: Handler? = null

        /** One process-wide serial worker: all native calls run in one queue. */
        private fun sharedWorker(): Handler = synchronized(workerLock) {
            sharedWorker ?: run {
                val t = HandlerThread("asr-worker")
                t.start()
                sharedThread = t
                Handler(t.looper).also { sharedWorker = it }
            }
        }
    }
}
