package com.omp.mobile

import androidx.annotation.OptIn
import androidx.annotation.VisibleForTesting
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.omp.mobile.generated.NativeOmpPlayerSpec
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient

/**
 * Player spike TurboModule (ADR-038, android first): owns one ExoPlayer
 * instance on the main thread, built on Media3 1.11.2 with an OkHttp data
 * source so the OmpTls pin rule (variant A) can be applied to the stream.
 *
 * Engine types never leave this file: JS receives plain maps/strings through
 * the codegen spec NativeOmpPlayer.
 */
class OmpPlayerModule(private val reactContext: ReactApplicationContext) :
    NativeOmpPlayerSpec(reactContext) {

    private var player: ExoPlayer? = null
    private var sessionId: String = ""
    private var pendingPauseReason: String = "user"
    private var listener: Player.Listener? = null
    private var trackMap: MutableMap<String, Pair<Tracks.Group, Int>> = mutableMapOf()
    private var startedOnce = false
    // Desired play state. play()/pause() only set this flag on the UI thread,
    // so setSource applies the last request and cannot overwrite an earlier pause.
    private var wantPlay = true
    private var testListener: Player.Listener? = null

    override fun invalidate() {
        super.invalidate()
        reactContext.runOnUiQueueThread { releaseInternal() }
    }

    override fun getCapabilities(promise: Promise) {
        val map = Arguments.createMap()
        map.putString("platform", "android")
        map.putBoolean("progressiveHttp", true)
        map.putBoolean("hls", true)
        map.putBoolean("audioTrackSelection", true)
        map.putBoolean("externalSubtitles", true)
        map.putBoolean("embeddedSubtitles", true)
        map.putBoolean("drm", false)
        map.putBoolean("backgroundAudio", false)
        map.putBoolean("pictureInPicture", false)
        promise.resolve(map)
    }

    override fun getLaunchConfig(promise: Promise) {
        reactContext.runOnUiQueueThread {
            val map = Arguments.createMap()
            val intent = reactContext.currentActivity?.intent
            fun extra(name: String, key: String) {
                intent?.getStringExtra(key)?.let { if (it.isNotEmpty()) map.putString(name, it) }
            }
            extra("url", "ompPlayerUrl")
            extra("subtitleUrl", "ompPlayerSubtitleUrl")
            extra("subtitleLabel", "ompPlayerSubtitleLabel")
            extra("subtitleLanguage", "ompPlayerSubtitleLanguage")
            extra("subtitleMimeType", "ompPlayerSubtitleMimeType")
            extra("tlsMode", "ompPlayerTlsMode")
            extra("pinFingerprint", "ompPlayerPin")
            extra("scenario", "ompPlayerScenario")
            promise.resolve(map)
        }
    }

    @OptIn(UnstableApi::class)
    override fun setSource(sessionId: String, config: ReadableMap, promise: Promise) {
        reactContext.runOnUiQueueThread {
            try {
                // A pause that arrived before the first source must be kept.
                // A switch from an active source starts playing again (spec 10.2),
                // unless the caller requests a paused start.
                val keepEarlierPause = player == null && !wantPlay
                releaseInternal()
                val url = config.getString("url")
                if (url.isNullOrEmpty()) {
                    promise.reject("PLAYER_BAD_SOURCE", "url is missing")
                    return@runOnUiQueueThread
                }
                val headers = mutableMapOf<String, String>()
                config.getArray("headers")?.let { array ->
                    for (i in 0 until array.size()) {
                        val header = array.getMap(i) ?: continue
                        val name = header.getString("name") ?: continue
                        val value = header.getString("value") ?: continue
                        headers[name] = value
                    }
                }
                val primaryUrl = url.toHttpUrlOrNull()
                if (headers.isNotEmpty() && (primaryUrl == null || !primaryUrl.isHttps)) {
                    promise.reject("PLAYER_INSECURE_HEADERS", "headers require an HTTPS source URL")
                    return@runOnUiQueueThread
                }
                val client = buildOkHttpClient(config, headers, primaryUrl)
                val dataSourceFactory = OkHttpDataSource.Factory(client)
                val mediaSourceFactory = DefaultMediaSourceFactory(reactContext)
                    .setDataSourceFactory(dataSourceFactory)

                val kind = if (config.hasKey("kind")) config.getString("kind") else null
                val startPositionMs = if (config.hasKey("startPositionMs")) {
                    config.getDouble("startPositionMs")
                } else {
                    0.0
                }
                val startPaused = config.hasKey("startPaused") && config.getBoolean("startPaused")
                val itemBuilder = MediaItem.Builder().setUri(url)
                if (kind == "hls") {
                    itemBuilder.setMimeType(MimeTypes.APPLICATION_M3U8)
                }
                val subtitles = mutableListOf<MediaItem.SubtitleConfiguration>()
                config.getArray("subtitles")?.let { array ->
                    for (i in 0 until array.size()) {
                        val sub = array.getMap(i) ?: continue
                        val subUrl = sub.getString("url") ?: continue
                        val label = sub.getString("label") ?: "Subtitle"
                        val language = sub.getString("language") ?: ""
                        val mime = sub.getString("mimeType") ?: "application/x-subrip"
                        subtitles.add(
                            MediaItem.SubtitleConfiguration.Builder(android.net.Uri.parse(subUrl))
                                .setMimeType(mime)
                                .setLabel(label)
                                .setLanguage(language)
                                .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
                                .build(),
                        )
                    }
                }
                if (subtitles.isNotEmpty()) {
                    itemBuilder.setSubtitleConfigurations(subtitles)
                }

                val attrs = AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                    .build()

                val exo = ExoPlayer.Builder(reactContext, mediaSourceFactory)
                    .setAudioAttributes(attrs, true)
                    .setHandleAudioBecomingNoisy(true)
                    .build()
                this.sessionId = sessionId
                startedOnce = true
                wantPlay = !(startPaused || keepEarlierPause)
                val l = buildListener()
                listener = l
                exo.addListener(l)
                testListener?.let { exo.addListener(it) }
                player = exo
                OmpPlayerViewHolder.attach(exo)
                trackMap.clear()
                if (config.hasKey("volume")) {
                    // Set before prepare/play so autoplay never starts at full volume.
                    exo.volume = config.getDouble("volume").coerceIn(0.0, 1.0).toFloat()
                }
                exo.setMediaItem(itemBuilder.build())
                if (startPositionMs > 0.0) {
                    exo.seekTo(startPositionMs.toLong().coerceAtLeast(0L))
                }
                exo.prepare()
                applyPlayWhenReady(exo)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("PLAYER_SET_SOURCE_FAILED", e.javaClass.simpleName)
            }
        }
    }

    override fun play() {
        reactContext.runOnUiQueueThread {
            wantPlay = true
            val exo = player ?: return@runOnUiQueueThread
            startedOnce = true
            applyPlayWhenReady(exo)
        }
    }

    override fun pause(reason: String) {
        reactContext.runOnUiQueueThread {
            pendingPauseReason = reason
            wantPlay = false
            player?.pause()
        }
    }

    private fun applyPlayWhenReady(exo: ExoPlayer) {
        if (wantPlay) {
            exo.play()
        } else {
            exo.pause()
        }
    }

    /** Test seam for the instrumentation tests in androidTest. */
    @VisibleForTesting
    internal fun setTestListenerForTest(listener: Player.Listener?) {
        testListener = listener
    }

    /** Test seam for the instrumentation tests in androidTest. */
    @VisibleForTesting
    internal fun isPlayWhenReadyForTest(): Boolean? = player?.playWhenReady

    /** Test seam for the instrumentation tests in androidTest. */
    @VisibleForTesting
    internal fun playerVolumeForTest(): Float? = player?.volume

    override fun seekTo(positionMs: Double) {
        reactContext.runOnUiQueueThread {
            player?.seekTo(positionMs.toLong().coerceAtLeast(0L))
        }
    }

    override fun setVolume(volume: Double) {
        reactContext.runOnUiQueueThread {
            player?.volume = volume.coerceIn(0.0, 1.0).toFloat()
        }
    }

    override fun selectAudioTrack(trackId: String) {
        reactContext.runOnUiQueueThread { selectTrack(trackId, C.TRACK_TYPE_AUDIO) }
    }

    override fun selectTextTrack(trackId: String) {
        reactContext.runOnUiQueueThread {
            val exo = player ?: return@runOnUiQueueThread
            if (trackId.isEmpty()) {
                exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
                    .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                    .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                    .build()
                emitEvent("tracks")
                return@runOnUiQueueThread
            }
            selectTrack(trackId, C.TRACK_TYPE_TEXT)
        }
    }

    private fun selectTrack(trackId: String, type: Int) {
        val exo = player ?: return
        refreshTracks()
        val entry = trackMap[trackId] ?: return
        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(type, false)
            .setOverrideForType(TrackSelectionOverride(entry.first.mediaTrackGroup, entry.second))
            .build()
        emitEvent("tracks")
    }

    override fun getSnapshot(promise: Promise) {
        reactContext.runOnUiQueueThread {
            val exo = player
            val map = Arguments.createMap()
            if (exo == null) {
                map.putString("state", "idle")
                map.putDouble("positionMs", 0.0)
                map.putDouble("durationMs", -1.0)
                promise.resolve(map)
                return@runOnUiQueueThread
            }
            map.putString("state", mapState(exo))
            map.putDouble("positionMs", exo.currentPosition.coerceAtLeast(0L).toDouble())
            val duration = exo.duration
            map.putDouble("durationMs", if (duration == C.TIME_UNSET) -1.0 else duration.toDouble())
            promise.resolve(map)
        }
    }

    override fun getTracks(promise: Promise) {
        reactContext.runOnUiQueueThread {
            val exo = player
            val array = Arguments.createArray()
            if (exo != null) {
                refreshTracks()
                for (group in exo.currentTracks.groups) {
                    if (group.type != C.TRACK_TYPE_AUDIO && group.type != C.TRACK_TYPE_TEXT) continue
                    val kind = if (group.type == C.TRACK_TYPE_AUDIO) "audio" else "text"
                    for (i in 0 until group.length) {
                        val format = group.getTrackFormat(i)
                        val id = trackId(kind, group, i)
                        val item = Arguments.createMap()
                        item.putString("id", id)
                        item.putString("kind", kind)
                        item.putString(
                            "label",
                            format.label ?: format.language ?: "$kind ${trackMap.size}",
                        )
                        format.language?.let { item.putString("language", it) }
                        item.putBoolean("selected", group.isTrackSelected(i))
                        array.pushMap(item)
                    }
                }
            }
            promise.resolve(array)
        }
    }

    override fun releasePlayer() {
        reactContext.runOnUiQueueThread {
            wantPlay = true
            releaseInternal()
        }
    }

    private fun releaseInternal() {
        val exo = player
        if (exo != null) {
            listener?.let { exo.removeListener(it) }
            testListener?.let { exo.removeListener(it) }
            OmpPlayerViewHolder.detachIf(exo)
            exo.release()
        }
        listener = null
        player = null
        trackMap.clear()
        sessionId = ""
        startedOnce = false
    }

    private fun buildListener(): Player.Listener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            val exo = player ?: return
            when (playbackState) {
                Player.STATE_BUFFERING -> emitEvent("state", state = "loading")
                Player.STATE_READY -> {
                    val state = mapState(exo)
                    emitEvent(
                        "state",
                        state = state,
                        reason = if (state == "paused") pendingPauseReason else null,
                    )
                }
                Player.STATE_ENDED -> emitEvent("state", state = "ended")
                Player.STATE_IDLE -> Unit
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            val exo = player ?: return
            if (exo.playbackState == Player.STATE_ENDED) return
            if (isPlaying) {
                emitEvent("state", state = "playing")
            } else if (exo.playbackState == Player.STATE_READY) {
                val transientFocusLoss = exo.playbackSuppressionReason ==
                    Player.PLAYBACK_SUPPRESSION_REASON_TRANSIENT_AUDIO_FOCUS_LOSS
                if (transientFocusLoss) {
                    pendingPauseReason = "audio-focus"
                    wantPlay = false
                    exo.pause()
                }
                val reason = if (transientFocusLoss) "audio-focus" else pendingPauseReason
                emitEvent("state", state = "paused", reason = reason)
            }
        }

        override fun onPlaybackSuppressionReasonChanged(playbackSuppressionReason: Int) {
            val transientFocusLoss = playbackSuppressionReason ==
                Player.PLAYBACK_SUPPRESSION_REASON_TRANSIENT_AUDIO_FOCUS_LOSS
            if (!transientFocusLoss) return
            pendingPauseReason = "audio-focus"
            wantPlay = false
            player?.pause()
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            if (!playWhenReady && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS) {
                pendingPauseReason = "audio-focus"
            }
            if (playWhenReady) pendingPauseReason = "user"
        }

        override fun onTracksChanged(tracks: Tracks) {
            emitEvent("tracks")
        }

        override fun onPlayerError(error: PlaybackException) {
            val code = error.errorCodeName
            val causeChain = generateSequence(error.cause) { it.cause }
                .take(4)
                .joinToString(" <-") { "${it.javaClass.simpleName}:${it.message ?: ""}" }
            val message = if (causeChain.isEmpty()) code else "$code ($causeChain)"
            emitEvent("error", state = "error", errorCode = code, errorMessage = message)
        }
    }

    private fun mapState(exo: ExoPlayer): String {
        return when (exo.playbackState) {
            Player.STATE_IDLE -> if (exo.playerError != null) "error" else "idle"
            Player.STATE_BUFFERING -> "loading"
            Player.STATE_ENDED -> "ended"
            Player.STATE_READY -> when {
                exo.isPlaying -> "playing"
                startedOnce -> "paused"
                else -> "ready"
            }
            else -> "idle"
        }
    }

    private fun refreshTracks() {
        val exo = player ?: return
        trackMap.clear()
        for (group in exo.currentTracks.groups) {
            val kind = when (group.type) {
                C.TRACK_TYPE_AUDIO -> "audio"
                C.TRACK_TYPE_TEXT -> "text"
                else -> continue
            }
            for (i in 0 until group.length) {
                trackMap[trackId(kind, group, i)] = Pair(group, i)
            }
        }
    }

    private fun trackId(kind: String, group: Tracks.Group, index: Int): String =
        "$kind:${System.identityHashCode(group.mediaTrackGroup)}:$index"

    private fun emitEvent(
        type: String,
        state: String? = null,
        reason: String? = null,
        errorCode: String? = null,
        errorMessage: String? = null,
    ) {
        reactContext.runOnUiQueueThread {
            val exo = player
            val map: WritableMap = Arguments.createMap()
            map.putString("type", type)
            map.putString("sessionId", sessionId)
            map.putDouble("at", System.currentTimeMillis().toDouble())
            state?.let { map.putString("state", it) }
            reason?.let { map.putString("reason", it) }
            errorCode?.let { map.putString("errorCode", it) }
            errorMessage?.let { map.putString("errorMessage", it) }
            if (exo != null) {
                map.putDouble("positionMs", exo.currentPosition.coerceAtLeast(0L).toDouble())
                val d = exo.duration
                map.putDouble("durationMs", if (d == C.TIME_UNSET) -1.0 else d.toDouble())
            }
            emitOnPlayerEvent(map)
        }
    }

    private fun buildOkHttpClient(
        config: ReadableMap,
        headers: Map<String, String>,
        primaryUrl: okhttp3.HttpUrl?,
    ): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
        if (headers.isNotEmpty() && primaryUrl != null) {
            // Media3 uses this client for the manifest, segments and subtitles.
            // Add source headers only to HTTPS requests on the media origin.
            builder.addInterceptor { chain ->
                val request = chain.request()
                val sameOrigin = request.url.scheme == primaryUrl.scheme &&
                    request.url.host == primaryUrl.host &&
                    request.url.port == primaryUrl.port
                if (!sameOrigin) {
                    chain.proceed(request)
                } else {
                    val rb = request.newBuilder()
                    for ((name, value) in headers) {
                        rb.header(name, value)
                    }
                    chain.proceed(rb.build())
                }
            }
        }
        val tlsMode = if (config.hasKey("tlsMode")) config.getString("tlsMode") else "validated"
        if (tlsMode == "pinned") {
            val pin = if (config.hasKey("pinFingerprint")) config.getString("pinFingerprint") else null
            if (pin.isNullOrEmpty()) {
                throw IllegalArgumentException("pinned mode requires pinFingerprint")
            }
            val (context, pinManager) = OmpTlsPin.pinnedSslContext(pin)
            builder.sslSocketFactory(context.socketFactory, pinManager)
        }
        return builder.build()
    }
}

/** Connects the single spike ExoPlayer to the active RN view. */
object OmpPlayerViewHolder {
    private var player: ExoPlayer? = null
    private var activeView: OmpPlayerView? = null
    private var cueListener: Player.Listener? = null

    fun attach(player: ExoPlayer?) {
        val old = this.player
        if (old !== player) {
            activeView?.post { activeView?.setCueText("") }
        }
        if (old != null && old !== player) {
            cueListener?.let { old.removeListener(it) }
        }
        cueListener = null
        this.player = player
        if (player != null) {
            val listener = object : Player.Listener {
                @OptIn(UnstableApi::class)
                override fun onCues(cueGroup: androidx.media3.common.text.CueGroup) {
                    val text = cueGroup.cues
                        .mapNotNull { it.text?.toString() }
                        .joinToString("\n")
                        .trim()
                    val view = activeView
                    if (view != null && text.isNotEmpty()) {
                        view.post { view.setCueText(text) }
                    } else if (view != null) {
                        view.post { view.setCueText("") }
                    }
                }
            }
            cueListener = listener
            player.addListener(listener)
            activeView?.let { player.setVideoSurfaceView(it.videoSurface) }
        }
    }

    fun detachIf(player: ExoPlayer?) {
        if (this.player === player) attach(null)
    }

    fun setSurfaceView(view: OmpPlayerView?) {
        activeView = view
        if (player != null) {
            player?.setVideoSurfaceView(view?.videoSurface)
        }
    }
}
