package com.omp.mobile

import android.util.Base64
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * Shared TLS pin check (ADR-038 variant A): SHA-256 fingerprint of the leaf
 * public key SPKI DER, in the openssl `x509 -fingerprint -sha256` form
 * (lowercase hex, colon-separated). Used by OmpTlsModule (bridge requests)
 * and OmpPlayerModule (Media3 stream client), so both trust the same pin.
 */
object OmpTlsPin {
    /** SHA-256 hex (lowercase, colon-separated) of the public key SPKI DER. */
    fun sha256Fingerprint(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.publicKey.encoded)
        return digest.joinToString(":") { "%02x".format(it) }
    }

    /** Pin match is case-insensitive on the hex fingerprint. */
    fun matches(cert: X509Certificate, pinFingerprint: String): Boolean =
        sha256Fingerprint(cert).equals(pinFingerprint, ignoreCase = true)

    /**
     * Trust manager that accepts the peer leaf only when its SPKI fingerprint
     * equals [pinFingerprint]. The handshake fails on a mismatch, before any
     * request bytes or credentials leave the device.
     */
    fun pinnedTrustManager(pinFingerprint: String): X509TrustManager =
        object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) =
                Unit

            override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
                if (chain.isNullOrEmpty()) {
                    throw CertificateException("no peer certificate")
                }
                if (!matches(chain[0], pinFingerprint)) {
                    throw CertificateException("pinned fingerprint mismatch")
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

    /** TLS context and trust manager that enforce [pinFingerprint]. */
    fun pinnedSslContext(pinFingerprint: String): Pair<SSLContext, X509TrustManager> {
        val manager = pinnedTrustManager(pinFingerprint)
        val context = SSLContext.getInstance("TLS").apply {
            init(null, arrayOf<TrustManager>(manager), null)
        }
        return Pair(context, manager)
    }

    /** Converts the bridge hex fingerprint to OkHttp's `sha256/<base64>` pin. */
    fun okHttpPin(hexFingerprint: String): String {
        val hex = hexFingerprint.replace(":", "").lowercase()
        val digest = ByteArray(hex.length / 2) {
            hex.substring(it * 2, it * 2 + 2).toInt(16).toByte()
        }
        return "sha256/" + Base64.encodeToString(digest, Base64.NO_WRAP)
    }
}
