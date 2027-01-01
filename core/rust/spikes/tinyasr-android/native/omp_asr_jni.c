/* JNI shim for the Phase 0 TinyASR spike (ADR-040). Not part of the product.
 * Wraps include/tinyasr.h (C API v10) for the spike Activity.
 * No audio or recognized text is logged here. */
#define _GNU_SOURCE
#include <jni.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "tinyasr.h"

static tinyasr_models *g_models = NULL;
static tinyasr_session *g_session = NULL;

static jstring new_str(JNIEnv *env, const char *s) {
    return (*env)->NewStringUTF(env, s ? s : "");
}

/* Pin the calling thread to the big cores, as recommended in tinyasr.h.
 * Returns the number of big cores (0: unknown, nothing pinned). */
static int pin_to_big_cores(void) {
    int cap[CPU_SETSIZE], n = 0, max = 0, big = 0;
    for (; n < CPU_SETSIZE; n++) {
        char path[64];
        snprintf(path, sizeof path, "/sys/devices/system/cpu/cpu%d/cpu_capacity", n);
        FILE *f = fopen(path, "r");
        if (f == NULL) break;
        if (fscanf(f, "%d", &cap[n]) != 1) cap[n] = 0;
        fclose(f);
        if (cap[n] > max) max = cap[n];
    }
    cpu_set_t set;
    CPU_ZERO(&set);
    for (int i = 0; i < n; i++) {
        if (max > 0 && cap[i] * 10 >= max * 9) {
            CPU_SET(i, &set);
            big++;
        }
    }
    if (big > 0) sched_setaffinity(0, sizeof set, &set);
    return big;
}

JNIEXPORT jint JNICALL
Java_com_omp_asrspike_AsrBridge_nativeVersion(JNIEnv *env, jobject thiz) {
    (void)env; (void)thiz;
    return (jint)tinyasr_version();
}

JNIEXPORT jstring JNICALL
Java_com_omp_asrspike_AsrBridge_nativeLoad(JNIEnv *env, jobject thiz, jstring asr, jstring vad) {
    (void)thiz;
    const char *asr_p = (*env)->GetStringUTFChars(env, asr, NULL);
    const char *vad_p = (*env)->GetStringUTFChars(env, vad, NULL);
    char err[512];
    err[0] = 0;
    if (g_session) { tinyasr_session_free(g_session); g_session = NULL; }
    if (g_models) { tinyasr_free(g_models); g_models = NULL; }
    tinyasr_models *m = tinyasr_load_file(asr_p, vad_p, err, sizeof err);
    (*env)->ReleaseStringUTFChars(env, asr, asr_p);
    (*env)->ReleaseStringUTFChars(env, vad, vad_p);
    if (m == NULL) return new_str(env, err[0] ? err : "load failed");
    g_models = m;
    return new_str(env, "");
}

JNIEXPORT jint JNICALL
Java_com_omp_asrspike_AsrBridge_nativeChunkMs(JNIEnv *env, jobject thiz) {
    (void)env; (void)thiz;
    return (jint)tinyasr_chunk_ms(g_models);
}

JNIEXPORT jint JNICALL
Java_com_omp_asrspike_AsrBridge_nativeLangCount(JNIEnv *env, jobject thiz) {
    (void)env; (void)thiz;
    return g_models ? (jint)tinyasr_lang_count(g_models) : 0;
}

JNIEXPORT jstring JNICALL
Java_com_omp_asrspike_AsrBridge_nativeLangAt(JNIEnv *env, jobject thiz, jint i) {
    (void)thiz;
    return new_str(env, g_models ? tinyasr_lang(g_models, (uint32_t)i) : NULL);
}

JNIEXPORT jint JNICALL
Java_com_omp_asrspike_AsrBridge_nativePinAndSetThreads(JNIEnv *env, jobject thiz, jint threads) {
    (void)env; (void)thiz;
    int big = pin_to_big_cores();
    if (g_models) tinyasr_set_threads(g_models, threads > 0 ? (uint32_t)threads : (big > 0 ? (uint32_t)big : 1u));
    return (jint)big;
}

JNIEXPORT jstring JNICALL
Java_com_omp_asrspike_AsrBridge_nativeStart(JNIEnv *env, jobject thiz, jstring lang, jint beam) {
    (void)thiz;
    char err[512];
    err[0] = 0;
    const char *lang_p = (*env)->GetStringUTFChars(env, lang, NULL);
    if (g_session) { tinyasr_session_free(g_session); g_session = NULL; }
    tinyasr_session *s = tinyasr_session_new(g_models, lang_p, NULL, (uint32_t)beam, 0, err, sizeof err);
    (*env)->ReleaseStringUTFChars(env, lang, lang_p);
    if (s == NULL) return new_str(env, err[0] ? err : "session failed");
    g_session = s;
    return new_str(env, "");
}

JNIEXPORT jstring JNICALL
Java_com_omp_asrspike_AsrBridge_nativePush(JNIEnv *env, jobject thiz, jshortArray pcm, jint n) {
    (void)thiz;
    if (g_session == NULL || pcm == NULL || n <= 0) return new_str(env, "");
    jshort *samples = (*env)->GetShortArrayElements(env, pcm, NULL);
    if (samples == NULL) return new_str(env, "");
    float *buf = (float *)malloc((size_t)n * sizeof(float));
    if (buf == NULL) {
        (*env)->ReleaseShortArrayElements(env, pcm, samples, JNI_ABORT);
        return new_str(env, "");
    }
    for (jint i = 0; i < n; i++) buf[i] = (float)samples[i] / 32768.0f;
    (*env)->ReleaseShortArrayElements(env, pcm, samples, JNI_ABORT);
    const char *out = tinyasr_session_push(g_session, buf, (size_t)n);
    jstring res = new_str(env, out ? out : "");
    free(buf);
    return res;
}

JNIEXPORT jstring JNICALL
Java_com_omp_asrspike_AsrBridge_nativeFinishSession(JNIEnv *env, jobject thiz) {
    (void)thiz;
    if (g_session == NULL) return new_str(env, "");
    const char *out = tinyasr_session_finish(g_session);
    return new_str(env, out ? out : "");
}

JNIEXPORT void JNICALL
Java_com_omp_asrspike_AsrBridge_nativeFreeSession(JNIEnv *env, jobject thiz) {
    (void)env; (void)thiz;
    if (g_session) { tinyasr_session_free(g_session); g_session = NULL; }
}

/* Append one piece to the newline-separated accumulator. Returns 0 on success, -1 on OOM. */
static int append_piece(char **acc, size_t *cap, size_t *len, const char *piece) {
    size_t plen = strlen(piece);
    size_t need = *len + plen + 2;
    if (need > *cap) {
        size_t new_cap = *cap;
        while (new_cap < need) new_cap *= 2;
        char *tmp = (char *)realloc(*acc, new_cap);
        if (tmp == NULL) return -1;
        *acc = tmp;
        *cap = new_cap;
    }
    if (*len > 0) (*acc)[(*len)++] = '\n';
    memcpy(*acc + *len, piece, plen + 1);
    *len += plen;
    return 0;
}

/* Second pass over the recorded PCM (in memory): tinyasr_file_* with beam=4.
 * Returns newline-separated JSON arrays of {"text","start","end"} pieces,
 * or "OUT_OF_MEMORY" on allocation failure. */
JNIEXPORT jstring JNICALL
Java_com_omp_asrspike_AsrBridge_nativeFileTranscribe(JNIEnv *env, jobject thiz, jstring lang,
                                                       jint beam, jshortArray pcm, jint n) {
    (void)thiz;
    char err[512];
    err[0] = 0;
    if (g_models == NULL || pcm == NULL || n <= 0) return new_str(env, "");
    const char *lang_p = (*env)->GetStringUTFChars(env, lang, NULL);
    tinyasr_file *f = tinyasr_file_new(g_models, lang_p, (uint32_t)beam, err, sizeof err);
    (*env)->ReleaseStringUTFChars(env, lang, lang_p);
    if (f == NULL) return new_str(env, err[0] ? err : "file failed");
    jshort *samples = (*env)->GetShortArrayElements(env, pcm, NULL);
    if (samples == NULL) {
        tinyasr_file_free(f);
        return new_str(env, "");
    }
    /* Feed in 1 s blocks to keep the temporary float buffer small. */
    size_t cap = 4096, len = 0;
    char *acc = (char *)malloc(cap);
    if (acc == NULL) {
        (*env)->ReleaseShortArrayElements(env, pcm, samples, JNI_ABORT);
        tinyasr_file_free(f);
        return new_str(env, "OUT_OF_MEMORY");
    }
    acc[0] = 0;
    int oom = 0;
    const jint block = 16000;
    for (jint off = 0; off < n && !oom; off += block) {
        jint cnt = n - off < block ? n - off : block;
        float *buf = (float *)malloc((size_t)cnt * sizeof(float));
        if (buf == NULL) {
            oom = 1;
            break;
        }
        for (jint i = 0; i < cnt; i++) buf[i] = (float)samples[off + i] / 32768.0f;
        tinyasr_file_push(f, buf, (size_t)cnt);
        free(buf);
        const char *piece;
        while ((piece = tinyasr_file_next(f)) != NULL) {
            if (append_piece(&acc, &cap, &len, piece) != 0) {
                oom = 1;
                break;
            }
        }
    }
    (*env)->ReleaseShortArrayElements(env, pcm, samples, JNI_ABORT);
    if (!oom) {
        tinyasr_file_finish(f);
        const char *piece;
        while ((piece = tinyasr_file_next(f)) != NULL) {
            if (append_piece(&acc, &cap, &len, piece) != 0) {
                oom = 1;
                break;
            }
        }
    }
    tinyasr_file_free(f);
    if (oom) {
        free(acc);
        return new_str(env, "OUT_OF_MEMORY");
    }
    jstring res = new_str(env, acc);
    free(acc);
    return res;
}

JNIEXPORT void JNICALL
Java_com_omp_asrspike_AsrBridge_nativeFreeModels(JNIEnv *env, jobject thiz) {
    (void)env; (void)thiz;
    if (g_session) { tinyasr_session_free(g_session); g_session = NULL; }
    if (g_models) { tinyasr_free(g_models); g_models = NULL; }
}
