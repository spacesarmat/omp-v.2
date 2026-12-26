package com.omp.mobile

import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.omp.mobile.generated.NativeOmpTlsSpec
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.RequestBody.Companion.toRequestBody
import java.security.MessageDigest
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * TurboModule implementation for the native TLS fingerprint transport
 * (plan Task 10, design R2-Q3=b): peer-certificate access for self-signed LAN
 * TorrServer instances. No npm library in this stack exposes the peer cert
 * (see apps/mobile/src/platform/tlsFingerprint.ts Dependency Control table);
 * React Native 0.89 Android core bundles OkHttp 4.9.2 (`api(libs.okhttp3)` in
 * ReactAndroid/build.gradle.kts), so this module uses it directly — zero new
 * dependencies.
 *
 * Security model (mirrors modules/torrserver/src/auth.ts assertTransportSecurity):
 * - Self-signed dispatches ([trustMode] == "trustAll"): the handshake uses a
 *   trust-all [X509TrustManager] because LAN peers are typically self-signed,
 *   and the observed fingerprint is pinned via OkHttp [CertificatePinner] —
 *   a pin mismatch fails the handshake BEFORE any request bytes (including
 *   Authorization) are written (fail-closed). The trust DECISION lives in JS
 *   (FingerprintTrustStore), never here.
 * - CA-valid dispatches ([trustMode] == "validated", the default when the
 *   flag is absent): the platform default SSLContext performs real
 *   certificate-chain validation, so a forged/unknown-issuer certificate
 *   fails the handshake before any credentials are sent (review fix: the
 *   trust-all client is reserved for self-signed dispatches).
 * - Both clients disable redirects ([followRedirects]/[followSslRedirects]
 *   false), so every 3xx response reaches SecureTransport's redirect policy
 *   (assertSafeRedirect, auth-strip, hop cap) instead of OkHttp following a
 *   same-host HTTPS->HTTP downgrade with credentials attached (review fix).
 * - [getPeerFingerprint] opens one connection and reports the peer certificate
 *   (version, self-signed, SHA-256 hex fingerprint of the public key SPKI DER,
 *   colon-separated lowercase — the openssl `x509 -fingerprint -sha256` form
 *   shown to the user). Probes are unauthenticated, so the trust-all client
 *   is safe here; redirects disabled applies to the probe too (fail-closed).
 * - [request] performs the HTTP request and reports the negotiated TLS info
 *   back to JS (TlsInfo contract).
 *
 * Threading: all OkHttp work runs on OkHttp dispatcher threads via enqueue;
 * [Promise] resolution from those threads is dispatched onto the React queue
 * by React Native itself (no runOnUiQueueThread needed for promises).
 */
class OmpTlsModule(reactContext: ReactApplicationContext) : NativeOmpTlsSpec(reactContext) {

    /**
     * Trust-all verifier: accepts every certificate so the handshake succeeds
     * against self-signed LAN peers. The trust decision is made in JS after the
     * probe; pinned dispatches add CertificatePinner on top (checked after the
     * handshake, before the request is sent).
     */
    private val trustAllManager = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) = Unit
        override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) = Unit
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    private val trustAllSslContext: SSLContext = SSLContext.getInstance("TLS").apply {
        init(null, arrayOf<TrustManager>(trustAllManager), null)
    }

    /**
     * Client for self-signed peers (trust mode "trustAll"): trust-all handshake
     * plus per-dispatch CertificatePinner (fail-closed). Redirects are disabled
     * so SecureTransport's redirect policy sees every 3xx. Used for probes and
     * trusted self-signed dispatches (connection pooling via newBuilder).
     */
    private val trustAllClient: OkHttpClient = OkHttpClient.Builder()
        .sslSocketFactory(trustAllSslContext.socketFactory, trustAllManager)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    /**
     * Client for CA-valid peers (trust mode "validated", the default): the
     * platform default SSLContext performs real certificate-chain validation,
     * so a forged/unknown-issuer certificate fails the handshake before any
     * credentials are sent. Redirects disabled (same policy reason as above).
     */
    private val validatedClient: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    /**
     * Opens one TLS connection to host:port and reports the peer certificate.
     * Rejects on handshake/connect failure (JS maps it to null / NETWORK).
     */
    override fun getPeerFingerprint(host: String, port: Double, timeoutMs: Double, promise: Promise) {
        // Probes are unauthenticated and must reach self-signed peers, so the
        // trust-all client is correct here; redirects disabled (fail-closed).
        // Codegen passes the port as a JS number -> double; URLs need an int.
        // CodeRabbit PR #85: validate before toInt() - NaN/fractional/
        // out-of-range ports would silently truncate and then throw
        // IllegalArgumentException inside OkHttp's URL parser; reject instead.
        if (!port.isFinite() || port % 1.0 != 0.0 || port < 1.0 || port > 65535.0) {
            promise.reject("TLS_PROBE_FAILED", "invalid port")
            return
        }
        val client = trustAllClient.newBuilder().timeouts(timeoutMs).build()
        val request = Request.Builder().url("https://$host:${port.toInt()}/").get().build()
        client.newCall(request).enqueue(object : okhttp3.Callback {
            override fun onFailure(call: okhttp3.Call, e: java.io.IOException) {
                promise.reject("TLS_PROBE_FAILED", "TLS probe failed: ${e.javaClass.simpleName}")
            }

            override fun onResponse(call: okhttp3.Call, response: Response) {
                response.use {
                    val handshake = it.handshake
                    val cert = handshake?.peerCertificates?.firstOrNull() as? X509Certificate
                    if (handshake == null || cert == null) {
                        promise.reject("TLS_PROBE_FAILED", "no peer certificate")
                        return
                    }
                    promise.resolve(tlsInfoMap(handshake.tlsVersion, cert))
                }
            }
        })
    }

    /**
     * Performs the HTTP request. `trustMode` selects the client: "trustAll"
     * keeps the trust-all handshake (self-signed peers) — pair it with
     * `pinFingerprint`, which the OkHttp CertificatePinner enforces so the
     * call fails before any request bytes go out on a mismatch. Any other
     * value (including absent) uses the platform-default validated client
     * (real chain validation). Redirects are disabled on both clients, so a
     * 3xx reaches SecureTransport's redirect policy instead of OkHttp
     * following it with credentials attached.
     */
    override fun request(options: ReadableMap, promise: Promise) {
        val method = options.getString("method") ?: "GET"
        val url = options.getString("url")
        if (url == null) {
            promise.reject("TLS_REQUEST_FAILED", "request url is missing")
            return
        }
        val timeoutMs = if (options.hasKey("timeoutMs")) options.getDouble("timeoutMs") else 0.0
        val trustMode = if (options.hasKey("trustMode")) options.getString("trustMode") else null
        // CodeRabbit PR #85: explicit opt-in plain-HTTP mode for LAN http
        // sources (JS fetchPlain). Only the http scheme skips the peer-cert
        // requirement; https stays fail-closed. Cleartext policy is the
        // platform's own (android:usesCleartextTraffic placeholder, set by the
        // RN gradle plugin: debug=true / release=false) - same policy the RN
        // fetch path inherits, so no manifest change.
        val allowPlainHttp =
            options.hasKey("allowPlainHttp") && options.getBoolean("allowPlainHttp")
        val plainHttp =
            allowPlainHttp &&
                runCatching { Request.Builder().url(url).build().url.scheme }.getOrNull() ==
                    "http"
        val base = if (trustMode == "trustAll") trustAllClient else validatedClient
        val client = base.newBuilder().apply {
            if (timeoutMs > 0.0) timeouts(timeoutMs)
            val pin = if (options.hasKey("pinFingerprint")) options.getString("pinFingerprint") else null
            if (!pin.isNullOrEmpty()) {
                // CertificatePinner is client-level: build a per-pin client so
                // only the pinned dispatch is restricted.
                // Greptile PR #85 F17: CertificatePinner matches OkHttp's own
                // host string - java.net.URI.getHost() returns the BRACKETED
                // form for IPv6 literals ("[::1]"), which never matches, so
                // pinning was silently skipped. HttpUrl.host (reached through
                // OkHttp's own parser; HttpUrl.parse is ERROR-deprecated in
                // the bundled OkHttp 4.9.2 and its toHttpUrlOrNull replacement
                // only exists in later OkHttp) is the unbracketed form OkHttp
                // pins against. Unparseable URL -> fall back to the raw string.
                val host =
                    runCatching { Request.Builder().url(url).build().url.host }.getOrNull()
                        ?: url
                certificatePinner(
                    okhttp3.CertificatePinner.Builder()
                        .add(host, okHttpPin(pin))
                        .build(),
                )
            }
        }.build()

        val builder = Request.Builder().url(url)
        options.getArray("headers")?.let { headers ->
            for (i in 0 until headers.size()) {
                val header = headers.getMap(i) ?: continue
                val name = header.getString("name") ?: continue
                val value = header.getString("value") ?: continue
                builder.addHeader(name, value)
            }
        }
        val body = if (options.hasKey("body")) options.getString("body") else null
        builder.method(method, body?.toRequestBody(null))
        // Note: no Content-Type override — TorrServer endpoints accept the
        // defaults; callers pass explicit headers when needed.

        client.newCall(builder.build()).enqueue(object : okhttp3.Callback {
            override fun onFailure(call: okhttp3.Call, e: java.io.IOException) {
                // Includes CertificatePinner mismatch (SSLPeerUnverifiedException):
                // the request never left the device, so no credentials leaked.
                promise.reject("TLS_REQUEST_FAILED", "request failed: ${e.javaClass.simpleName}")
            }

            override fun onResponse(call: okhttp3.Call, response: Response) {
                response.use {
                    // CodeRabbit PR #85: any processing failure (body read,
                    // bridge map building) must reject the promise instead of
                    // throwing on the OkHttp dispatcher thread (which would
                    // leave the JS promise pending forever).
                    try {
                        val handshake = it.handshake
                        val cert = handshake?.peerCertificates?.firstOrNull() as? X509Certificate
                        val map: WritableMap = Arguments.createMap()
                        map.putInt("status", it.code)
                        val headers = Arguments.createArray()
                        for (name in it.headers.names()) {
                            val header = Arguments.createMap()
                            header.putString("name", name)
                            header.putString("value", it.headers.values(name).joinToString(", "))
                            headers.pushMap(header)
                        }
                        map.putArray("headers", headers)
                        // Greptile PR #85 F15: ~2 MiB body cap - read cap+1 bytes
                        // and refuse when the extra byte proves the body is larger
                        // (a hostile/broken peer must not OOM the bridge).
                        val bodyText = readBodyCapped(it.body)
                        if (bodyText === null) {
                            promise.reject("TLS_REQUEST_FAILED", "response body too large")
                            return
                        }
                        map.putString("body", bodyText)
                        if (handshake != null && cert != null) {
                            map.putMap("tls", tlsInfoMap(handshake.tlsVersion, cert))
                        } else if (!plainHttp) {
                            // No peer certificate: only the explicit plain-HTTP
                            // opt-in may proceed without one (TLS maps stay
                            // absent -> JS TransportResponse.tls undefined).
                            promise.reject("TLS_REQUEST_FAILED", "no peer certificate")
                            return
                        }
                        promise.resolve(map)
                    } catch (e: Exception) {
                        promise.reject(
                            "TLS_REQUEST_FAILED",
                            "response processing failed: ${e.javaClass.simpleName}",
                        )
                    }
                }
            }
        })
    }

    // Returns the builder so callers can chain .build() (Unit would not chain).
    private fun OkHttpClient.Builder.timeouts(timeoutMs: Double): OkHttpClient.Builder = apply {
        val millis = timeoutMs.toLong().coerceAtLeast(1L)
        connectTimeout(millis, TimeUnit.MILLISECONDS)
        readTimeout(millis, TimeUnit.MILLISECONDS)
        writeTimeout(millis, TimeUnit.MILLISECONDS)
    }

    companion object {
        /** Greptile PR #85 F15: ~2 MiB native response body cap (parity JS). */
        private const val MAX_BODY_BYTES = 2L * 1024 * 1024

        /**
         * Reads the response body with a hard cap: accumulates reads until EOF
         * or until the accumulated size exceeds MAX_BODY_BYTES, then returns
         * null when the cap is exceeded. okio.Buffer is bundled with OkHttp
         * 4.9.2 (zero new dependencies). CodeRabbit PR #85 Doyj: a single
         * `source().read()` can return fewer bytes than requested without
         * reaching EOF, so we loop until the source is exhausted.
         */
        private fun readBodyCapped(body: ResponseBody?): String? {
            if (body === null) return ""
            val buffer = okio.Buffer()
            var total = 0L
            val limit = MAX_BODY_BYTES + 1
            while (total < limit) {
                val read = body.source().read(buffer, limit - total)
                if (read <= 0) break // -1 = EOF; 0 = no data available
                total += read
            }
            if (total > MAX_BODY_BYTES) return null
            return buffer.readString(Charsets.UTF_8)
        }

        /** Negotiated TLS details map (version, selfSigned, fingerprint). */
        private fun tlsInfoMap(version: okhttp3.TlsVersion, cert: X509Certificate): WritableMap {
            val map: WritableMap = Arguments.createMap()
            // OkHttp enum names are like "TLS_1_3"; the JS gate
            // (tlsVersionAtLeast) expects "TLS 1.3" and fails closed on
            // anything else (e.g. "SSL_3_0" -> rejected).
            val rawVersion = version.name
            val versionString =
                if (rawVersion.startsWith("TLS_")) "TLS " + rawVersion.substring(4).replace('_', '.')
                else rawVersion
            map.putString("version", versionString)
            map.putBoolean("selfSigned", cert.issuerX500Principal.name == cert.subjectX500Principal.name)
            map.putString("fingerprint", sha256Fingerprint(cert))
            return map
        }

        /** SHA-256 hex (lowercase, colon-separated) of the public key SPKI DER. */
        private fun sha256Fingerprint(cert: X509Certificate): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(cert.publicKey.encoded)
            return digest.joinToString(":") { "%02x".format(it) }
        }

        /** Converts the bridge hex fingerprint to OkHttp's `sha256/<base64>` pin. */
        private fun okHttpPin(hexFingerprint: String): String {
            val hex = hexFingerprint.replace(":", "").lowercase()
            val digest = ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
            return "sha256/" + Base64.encodeToString(digest, Base64.NO_WRAP)
        }
    }
}