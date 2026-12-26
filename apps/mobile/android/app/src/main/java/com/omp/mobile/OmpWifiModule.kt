package com.omp.mobile

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.wifi.WifiManager
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableMap
import com.omp.mobile.generated.NativeOmpWifiSpec

/**
 * TurboModule implementation for the native WiFi SSID provider (plan task
 * 14): exposes the current SSID ([WifiManager.getConnectionInfo]) and
 * forwards NETWORK_STATE_CHANGED events to JS, which maps denial /
 * "<unknown ssid>" onto `ssid === null` (apps/mobile/src/platform/wifi.ts).
 *
 * Permission: the JS wrapper (ensureWifiPermission) requests
 * NEARBY_WIFI_DEVICES (API 33+) or ACCESS_FINE_LOCATION (below 33, where
 * connectionInfo.ssid is location-sensitive) BEFORE getCurrentSsid /
 * startListening; a missing grant surfaces as a failed call, which the
 * wrapper already treats as "no SSID" (bindings off).
 *
 * Threading: receiver callbacks arrive on the main thread; every event
 * emission is hopped onto the React UI queue thread (same discipline as
 * OmpNsdModule). The receiver is registered on startListening and
 * unregistered on stopListening / invalidate (teardown, task 14 carry).
 */
class OmpWifiModule(reactContext: ReactApplicationContext) : NativeOmpWifiSpec(reactContext) {

    // Constructor parameters are only in scope in property initializers; keep
    // the context as a property so member functions can register/unregister
    // the receiver and hop events onto the React UI queue thread.
    private val reactContext = reactContext

    private val wifiManager: WifiManager =
        reactContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager

    private val lock = Any()
    private var receiver: BroadcastReceiver? = null

    private val ssidChangedReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != WifiManager.NETWORK_STATE_CHANGED_ACTION) return
            val ssid = currentSsid()
            val map: WritableMap = Arguments.createMap()
            if (ssid != null) map.putString("ssid", ssid)
            reactContext.runOnUiQueueThread { emitOnSsidChanged(map) }
        }
    }

    /** Current SSID (quotes stripped); resolves null when unavailable. */
    override fun getCurrentSsid(promise: Promise) {
        val ssid = currentSsid()
        if (ssid != null) {
            promise.resolve(ssid)
        } else {
            promise.resolve(null)
        }
    }

    /** Starts listening for network-state changes; no-op when already on. */
    override fun startListening() {
        synchronized(lock) {
            if (receiver != null) return
            val filter = IntentFilter(WifiManager.NETWORK_STATE_CHANGED_ACTION)
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    // System broadcast only: NOT_EXPORTED is safe and satisfies
                    // the API 34+ registration-flag requirement.
                    reactContext.registerReceiver(
                        ssidChangedReceiver,
                        filter,
                        Context.RECEIVER_NOT_EXPORTED,
                    )
                } else {
                    reactContext.registerReceiver(ssidChangedReceiver, filter)
                }
                receiver = ssidChangedReceiver
            } catch (_: RuntimeException) {
                // Defensive: SecurityException when the SSID permission is
                // missing. The JS wrapper requests it first, so this only
                // fires on a race; listening simply does not start.
                receiver = null
            }
        }
    }

    /** Stops listening; unregister best-effort. */
    override fun stopListening() {
        synchronized(lock) {
            val existing = receiver
            receiver = null
            if (existing != null) {
                try {
                    reactContext.unregisterReceiver(existing)
                } catch (_: RuntimeException) {
                    // Best-effort: the receiver may already be gone.
                }
            }
        }
    }

    /** Releases the receiver when React Native invalidates this module. */
    override fun invalidate() {
        stopListening()
        super.invalidate()
    }

    @Suppress("DEPRECATION") // getConnectionInfo: no replacement for SSID reads.
    private fun currentSsid(): String? {
        return try {
            normalizeSsid(wifiManager.connectionInfo?.ssid)
        } catch (_: SecurityException) {
            null
        }
    }

    companion object {
        /** JS-side mirror (src/services/ssid.ts): strip exactly ONE wrapper
         * quote pair, map the Android "<unknown ssid>" sentinel and blanks to
         * null. CodeRabbit PR #85: trim('"') removed EVERY leading/trailing
         * quote and could corrupt legitimate SSIDs; WifiManager wraps the
         * value in a single pair, so one pair is all that may go. */
        internal fun normalizeSsid(raw: String?): String? {
            if (raw == null) return null
            val trimmed = raw.trim()
            val unquoted =
                if (trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
                    trimmed.substring(1, trimmed.length - 1)
                } else {
                    trimmed
                }
            if (unquoted.isEmpty() || unquoted == "<unknown ssid>") return null
            return unquoted
        }
    }
}