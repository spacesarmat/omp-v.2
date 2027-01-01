package com.omp.asrspike

import android.content.Context
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest

/**
 * Copies model assets into app-private storage and verifies SHA-256.
 * Mirrors variant A of ADR-040; spike only.
 *
 * Note: aapt2 stores .gz assets decompressed in the APK (entries appear as
 * assets/models/en-ru-uk.tzf and assets/models/silero_vad.onnx), so the
 * harness reads the raw assets and checks SHA-256 instead of gunzipping.
 */
object ModelStore {
    const val MODEL_ID = "en-ru-uk"
    const val MODEL_VERSION = "1"

    data class Result(val asrPath: String, val vadPath: String, val unpackMs: Long, val error: String?)

    private val expected = mapOf(
        "en-ru-uk.tzf" to "78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69",
        "silero_vad.onnx" to "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31"
    )

    fun dir(context: Context): File = File(context.filesDir, "asr/$MODEL_ID/$MODEL_VERSION")

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(65536)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    /** Copies an asset to outFile and checks its SHA-256; returns null on success. */
    fun copyAndHash(context: Context, assetName: String, outFile: File): String? {
        val want = expected[outFile.name] ?: return "no expected hash"
        val tmp = File(outFile.parentFile, outFile.name + ".tmp")
        if (tmp.exists()) tmp.delete()
        val md = MessageDigest.getInstance("SHA-256")
        context.assets.open(assetName).use { input ->
            FileOutputStream(tmp).use { out ->
                val buf = ByteArray(65536)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    md.update(buf, 0, n)
                    out.write(buf, 0, n)
                }
            }
        }
        val got = md.digest().joinToString("") { "%02x".format(it) }
        if (got != want) {
            tmp.delete()
            return "MODEL_CORRUPT"
        }
        if (outFile.exists()) outFile.delete()
        if (!tmp.renameTo(outFile)) {
            tmp.delete()
            return "rename failed"
        }
        return null
    }

    fun ensureModels(context: Context): Result {
        val start = System.currentTimeMillis()
        val dir = dir(context)
        val asr = File(dir, "en-ru-uk.tzf")
        val vad = File(dir, "silero_vad.onnx")
        try {
            if (!dir.exists() && !dir.mkdirs()) {
                return Result("", "", System.currentTimeMillis() - start, "mkdir failed")
            }
            for ((file, asset) in listOf(asr to "models/en-ru-uk.tzf", vad to "models/silero_vad.onnx")) {
                if (file.exists()) {
                    val want = expected[file.name] ?: return Result("", "", System.currentTimeMillis() - start, "no expected hash")
                    if (sha256(file) != want) {
                        return Result("", "", System.currentTimeMillis() - start, "MODEL_CORRUPT")
                    }
                }
            }
            if (!asr.exists()) {
                copyAndHash(context, "models/en-ru-uk.tzf", asr)?.let {
                    return Result("", "", System.currentTimeMillis() - start, it)
                }
            }
            if (!vad.exists()) {
                copyAndHash(context, "models/silero_vad.onnx", vad)?.let {
                    return Result("", "", System.currentTimeMillis() - start, it)
                }
            }
            return Result(asr.absolutePath, vad.absolutePath, System.currentTimeMillis() - start, null)
        } catch (e: Exception) {
            // Missing asset, full storage or read error: remove partial temp files and report.
            File(dir, asr.name + ".tmp").delete()
            File(dir, vad.name + ".tmp").delete()
            return Result("", "", System.currentTimeMillis() - start, "storage error: ${e.javaClass.simpleName}")
        }
    }
}
