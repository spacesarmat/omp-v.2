package com.omp.mobile

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableMap
import com.omp.mobile.generated.NativeOmpNsdSpec
import java.nio.charset.StandardCharsets

/**
 * TurboModule implementation for the native mDNS discovery provider
 * (plan Task 9, ADR-033): browses `_torrserver._tcp` with [NsdManager],
 * resolves every announcement to host/port and forwards the DNS-SD TXT
 * fields (`version=`, `path=`, `https=`) to JS, which maps them onto
 * DiscoveredInstance (apps/mobile/src/platform/nsd.ts).
 *
 * Permission: NEARBY_WIFI_DEVICES (Android 13+) is declared in the manifest
 * and requested by the JS wrapper (ensureNsdPermission) before startBrowse;
 * a missing grant surfaces as a failed discovery, which the wrapper already
 * treats as "no candidates" (provider no-op).
 *
 * Threading: NsdManager callbacks arrive on the thread that owns the manager;
 * every event emission is hopped onto the React UI queue thread. NsdManager
 * has no cancel-resolve API, so resolve callbacks of a stopped browsing
 * session are dropped via a generation counter (the same teardown discipline
 * as OmpTorrentEngineModule.invalidate).
 */
class OmpNsdModule(reactContext: ReactApplicationContext) : NativeOmpNsdSpec(reactContext) {

    // Constructor parameters are only in scope in property initializers; keep
    // the context as a property so member functions can hop events onto the
    // React UI queue thread.
    private val reactContext = reactContext

    private val nsdManager: NsdManager =
        reactContext.getSystemService(Context.NSD_SERVICE) as NsdManager

    private val lock = Any()
    private var discoveryListener: NsdManager.DiscoveryListener? = null

    /** Bumped on every stop/start-failure; resolve callbacks of older sessions drop. */
    @Volatile
    private var generation = 0L

    /** Starts browsing `_torrserver._tcp`; no-op when already browsing. */
    override fun startBrowse() {
        synchronized(lock) {
            if (discoveryListener != null) return
            val session = ++generation
            val listener = object : NsdManager.DiscoveryListener {
                override fun onDiscoveryStarted(regType: String) = Unit

                override fun onServiceFound(service: NsdServiceInfo) {
                    nsdManager.resolveService(
                        service,
                        object : NsdManager.ResolveListener {
                            // API names verified against android.jar: ResolveListener
                            // declares onServiceResolved/onResolveFailed (not onResolve/onFailure).
                            override fun onServiceResolved(resolved: NsdServiceInfo) {
                                if (session != generation) return // stale session
                                emitAnnouncement(resolved)
                            }

                            override fun onResolveFailed(resolved: NsdServiceInfo, errorCode: Int) = Unit
                        },
                    )
                }

                override fun onServiceLost(service: NsdServiceInfo) = Unit

                override fun onDiscoveryStopped(serviceType: String) = Unit

                override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                    synchronized(lock) {
                        if (generation == session) {
                            generation++
                            discoveryListener = null
                        }
                    }
                }

                override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
            }
            try {
                nsdManager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
                discoveryListener = listener
            } catch (_: RuntimeException) {
                // Defensive: SecurityException when NEARBY_WIFI_DEVICES is
                // missing (API 33+). The JS wrapper requests it first, so this
                // only fires on a race; browsing simply does not start.
                discoveryListener = null
            }
        }
    }

    /** Stops browsing and invalidates pending resolve callbacks. */
    override fun stopBrowse() {
        synchronized(lock) {
            generation++
            val listener = discoveryListener
            discoveryListener = null
            if (listener != null) {
                try {
                    nsdManager.stopServiceDiscovery(listener)
                } catch (_: RuntimeException) {
                    // Best-effort: the listener may already be gone.
                }
            }
        }
    }

    /** Releases discovery when React Native invalidates this module (JS reload). */
    override fun invalidate() {
        stopBrowse()
        super.invalidate()
    }

    private fun emitAnnouncement(info: NsdServiceInfo) {
        val host = info.host?.hostName ?: return
        val map: WritableMap = Arguments.createMap()
        map.putString("instanceName", info.serviceName ?: "")
        map.putString("host", host)
        map.putInt("port", info.port)
        for ((key, value) in parseTxt(info.attributes)) {
            when (key) {
                "version" -> map.putString("version", value)
                "path" -> map.putString("path", value)
                "https" -> map.putString("httpsPort", value)
            }
        }
        reactContext.runOnUiQueueThread { emitOnInstanceFound(map) }
    }

    companion object {
        /** DNS-SD service type announced by TorrServer with EnableBonjour (ADR-033). */
        private const val SERVICE_TYPE = "_torrserver._tcp"

        /**
         * Decodes DNS-SD TXT records (UTF-8) into a key -> value map.
         * Greptile PR #85 F10: NsdManager delivers TXT records as key -> value
         * pairs (rawKey = the TXT key, rawValue = its bytes), so the key comes
         * from rawKey; the old value-only parse required an embedded '=' and
         * dropped every normal record (e.g. "version" -> "2.60"). Defensive
         * fallback for a blank rawKey: parse the key from an embedded '='
         * record. Keys are trimmed + lower-cased; empty values are dropped
         * (mirrors backend/internal/mdnsbridge parseEntry + JSON omitempty;
         * keeps the JS `https := httpsPort announced` mapping exact for empty
         * `https=` records).
         */
        internal fun parseTxt(attributes: Map<String, ByteArray>?): Map<String, String> {
            val out = mutableMapOf<String, String>()
            for ((rawKey, rawValue) in attributes ?: emptyMap()) {
                val keySource = rawKey.trim()
                val key: String
                val value: String
                if (keySource.isNotEmpty()) {
                    key = keySource.lowercase()
                    value = String(rawValue, StandardCharsets.UTF_8)
                } else {
                    val record = String(rawValue, StandardCharsets.UTF_8)
                    val cut = record.indexOf('=')
                    if (cut < 0) continue
                    key = record.substring(0, cut).trim().lowercase()
                    value = record.substring(cut + 1)
                }
                if (value.isEmpty()) continue
                out[key] = value
            }
            return out
        }
    }
}