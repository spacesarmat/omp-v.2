package com.omp.asrspike

/** JNI bridge to libomp_asr.so (TinyASR C API v10, Phase 0 spike). */
object AsrBridge {
    init {
        System.loadLibrary("omp_asr")
    }

    external fun nativeVersion(): Int
    external fun nativeLoad(asrPath: String, vadPath: String): String
    external fun nativeChunkMs(): Int
    external fun nativeLangCount(): Int
    external fun nativeLangAt(i: Int): String
    external fun nativePinAndSetThreads(threads: Int): Int
    external fun nativeStart(lang: String, beam: Int): String
    external fun nativePush(pcm: ShortArray, n: Int): String
    external fun nativeFinishSession(): String
    external fun nativeFreeSession()
    external fun nativeFileTranscribe(lang: String, beam: Int, pcm: ShortArray, n: Int): String
    external fun nativeFreeModels()
}
