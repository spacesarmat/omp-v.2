# TinyASR Phase 0 spike (ADR-040)

Research spike only. Not part of the product build; `apps/mobile`, manifest,
dependencies and models are not changed.

## Layout

- `core/rust/vendor/tinyasr/` - vendored upstream sources at commit
  `82df8aaa266baacd80f54f80459028dd24e55b31` (see `PROVENANCE.md`).
- `core/rust/build-android-asr.ps1` - builds `libtinyasr.a` (aarch64-linux-android,
  API 24, NDK `28.2.13676358`), the JNI shim `libomp_asr.so`, and optionally
  copies model gz files into the spike assets.
- `core/rust/spikes/tinyasr-android/` - release APK smoke harness (Kotlin,
  no RN/JS): language `ru`/`en`, source `VOICE_RECOGNITION`/`MIC`, buttons
  `Load`, `Start`, `Stop`, `Cancel`, `Release`.

## Models (verified 2026-12-31, pinned commit)

| File | Compressed bytes | SHA-256 (gz) | Uncompressed bytes | SHA-256 |
|---|---|---|---|---|
| `en-ru-uk.tzf.gz` | 33 400 935 | `5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53` | 38 257 705 | `78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69` |
| `silero_vad.onnx.gz` | 1 936 861 | `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13` | 2 204 103 | `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31` |

Finding: aapt2 stores `.gz` assets decompressed in the APK (`assets/models/en-ru-uk.tzf`,
`assets/models/silero_vad.onnx`), so the harness checks SHA-256 of the raw assets
instead of gunzipping on device.

## Build and run

The harness needs the TinyASR sources and the build script from PR `#111`
(`core/rust/vendor/tinyasr/` and `core/rust/build-android-asr.ps1`); this PR
contains only the harness and Phase 0 docs. Merge PR `#111` first, or check out
its branch, then run:

```powershell
pwsh -File core/rust/build-android-asr.ps1 -ModelsDir <dir with the two .gz files>
cd core/rust/spikes/tinyasr-android
# One-time release key (gitignored; alias and passwords match app/build.gradle):
keytool -genkeypair -keystore spike.keystore -alias spike -keyalg RSA -keysize 2048 -validity 10000 -storepass android -keypass android -dname "CN=OMP Spike"
./gradlew assembleRelease
adb -s <S21> install -r app/build/outputs/apk/release/app-release.apk
```

`local.properties` (`sdk.dir`) and `spike.keystore` are local and gitignored. On a
clean checkout the `keytool` step above creates `spike.keystore` with alias `spike`
before `assembleRelease`.

## Measured on S21 (SM-G998B, Android 15, release APK, no Metro)

- `tinyasr_version() == 10`, `chunk_ms = 320`, languages `en,ru,uk`,
  pinned big cores = 1 (the header example counts only cores with capacity >= 90% of max).
- Asset copy + SHA-256 check: 195 ms; `tinyasr_load_file`: 200 ms;
  process PSS 169 MB before, 231 MB after load.
- 6.5 s of room audio (no speech), `VOICE_RECOGNITION`: first partial event at
  205 ms, `finish` 132 ms, file second pass 8 ms, empty text, no crash;
  PSS 237 / 231 / 235 MB (start / during / end).

## Honest measurement logging (follow-up Phase 0, added 2027-01-01)

The harness logs the timings and PSS values required by the follow-up plan;
the collected values are in the new pin section below.

- `stopToFinalMs`: time from the stop moment (record loop exits) to the ready
  final text (session `finish`, file second pass and recorder cleanup). Logged
  per phrase in `TTS`, `LIVE` and `LONG`, and in `Start`, `STRESS` and
  `JS_TEST`. `TTS SUMMARY`, `LIVE SUMMARY` and `LONG SUMMARY` print median,
  max and count.
- `captureLatencyMs`: time from audio start to the first returned
  `AudioRecord.read`. Logged in the same lines.
- `unloadedBaseline`: PSS captured once at app start before any ASR model load.
  `load` logs `peak` and `after` with `peakOverBaseline` and
  `afterOverBaseline`. Session creation logs `sessionPssPeak` (PSS sampled
  every 25 ms during `nativeStart`) with `sessionCreateOverBaseline`.
  `Release` logs `residualOverBaseline`; `MEMLOOP` logs loaded and free PSS
  over baseline.

## New pin 82df8aa: rebuild and checks on S21 (2027-01-01)

Pin changed from `c2e03f26` to `82df8aaa266baacd80f54f80459028dd24e55b31`
(PR #169/#165 and later fixes; local patches kept, see `PROVENANCE.md`).
`cargo test --features c-api` in a temporary copy: 49 passed, 2 ignored;
doctests 2 passed. `libtinyasr.a` (28 MB), `libomp_asr.so` (6.4 MB) and the
release APK rebuilt and installed on S21 (release APK, no Metro, Android 15).
`tinyasr_version() == 10`, `chunk_ms == 320`, languages `en,ru,uk`.

TTS loop, exact keywords (refined rules in brackets), S21, RU/EN:

| Run | Source | Phrases | Empty | Exact kw | Refined kw | WER | CER |
|---|---|---|---|---|---|---|---|
| RU VR | VOICE_RECOGNITION | 20 clean (+5 mixed) | 0 (+0) | 13/20 (65%) [+0/5] | 14/20 (70%) [+2/5] | 0.234 [+0.467] | 0.112 [+0.514] |
| RU MIC | MIC | 20 clean (+5 mixed) | 0 (+0) | 13/20 (65%) [+1/5] | 15/20 (75%) [+4/5] | 0.188 [+0.333] | 0.110 [+0.403] |
| EN VR | VOICE_RECOGNITION | 20 | 0 | 16/20 (80%) | 18/20 (90%) | 0.049 | 0.021 |
| EN MIC | MIC | 20 | 0 | 13/20 (65%) | 15/20 (75%) | 0.134 | 0.064 |

- Empty gate passes on all 4 runs (0/20; #165 fix). Exact RU VR run is worse
  than before by acoustic variation («Маться.» for «Матрица»); refined RU VR
  still misses 6 clean phrases (real ASR errors: «шоушка», «ниля», «Аминь»;
  mixed: «старусь», «саппорт», lost «Harry»).
- Refined keyword gate: EN VR passes (18/20); EN MIC (15/20), RU VR (14/20)
  and RU MIC (15/20) do not.
- TTS `stopToFinalMs` median/max: RU VR 370/564, EN VR 236/522, EN MIC
  352/518, RU MIC 326/584 ms. `captureLatencyMs` 42-150 ms; session creation
  PSS peak up to 178 MB (baseline 44 MB -> 134 MB over baseline).
- Long 10 s: RU `stopToFinalMs` 810 ms (WER/CER 0.174/0.122, final == partial),
  EN 334 ms (WER/CER 0.045/0.026, final == partial). Gate final not worse than
  partial passes.
- Manual session (2 s silence): `stopToFinalMs` 211 ms, capture 158 ms.
- Load: 277 ms, PSS peak 131 MB (87 over unloaded baseline 44 MB); session
  create peak 134 MB (90 over). Release residual 91 MB (47 over baseline 44 MB,
  gate 40 MB - fail in one cycle; scudo retention).
- Second stress run after `am force-stop`: unloaded baseline 52 MB. Load/session
  peaks over baseline 90-102 MB. `MEMLOOP` 10 native load/free cycles: loaded
  151-153 MB flat, free 95 first then 120-121 MB flat (68-69 over baseline);
  no growth cycles 2-10, but free residual exceeds the 40 MB gate (scudo).
- 30 s stress (RU VR, baseline 52 MB): silence 30.0 s maxDuration, final text
  non-empty from room sound (83 chars, ambient speech); noise 30.0 s, empty;
  speech 30.3 s, 263 chars. Speech PSS peak 254 MB (202 over unloaded
  baseline; under 250 MB), file pass peak 254. `stopToFinalMs` on speech
  2040 ms (run 1, baseline 117 MB) and 3388 ms (run 2; finish 397 + file
  1448 + free/cleanup gap) - over 1.5 s gate on 30 s speech.
- Noise 30 s x2 after stress: both stopped at 30 s, empty, `stopToFinalMs`
  279/453 ms, peak 156/152 MB (104/100 over unloaded 52 MB). Total 4 noise
  repeats, no crash, no ANR.
- JS responsiveness: load 203 ms (JS max gap 20 ms), 8 s noise session
  (gap 21 ms), `stopToFinalMs` 156 ms (gap 20 ms); no JS or UI stall.
- Privacy after JS test: `filesDir` 2 model files only, 0 audio files, 0
  app-uid sockets (app cannot read `/proc/net` on Android 15); `cacheDir` has
  13 non-model files (WebView HTTP cache and Crash Reports/ANR Variations,
  33 KB) created by the JS test's hidden WebView - not ASR data, but the
  "models only" check needs a clean run or WebView cache removal.
- Live failed-phrase voice run was not repeated: it needs a person to speak
  the phrases into S21. `phrases/live-failed-results.json` is unchanged.
- Repeat full TTS run on the same APK (new app start, unloaded baseline 45 MB):
  RU VR 9/20 exact, 11/20 refined (WER/CER 0.312/0.123); RU MIC 14/20
  exact, 15/20 refined (0.172/0.078, mixed 4/5 refined); EN VR 15/20 exact,
  17/20 refined (0.061/0.023); EN MIC 10/20 exact, 12/20 refined
  (0.171/0.092); empty 0/20 in all runs. `stopToFinalMs` median/max:
  269/590, 393/620, 259/460, 359/555 ms. `captureLatencyMs` 42-153 ms;
  session PSS peak up to 189 MB (144 over baseline). JS on this run: load
  200 ms, max gap 20 ms; 8 s session gap 20 ms; `stopToFinalMs` 329 ms,
  gap 20 ms. TTS loop results vary strongly between runs (acoustic loop).

## Draft phrase set (W5)

`phrases/test-phrases.json`: 20 `ru` + 20 `en` phrases (short, mid, long) with
keywords, 5 mixed RU/EN phrases, and 3 scenarios (noise 30 s, silence 30 s,
speech 30 s). This is a draft: the clean-phrase definition, normalization and
keyword rules still need owner approval (ADR-040 «Что утвердить владельцу»).

## Extra S21 runs (2026-12-31, same release APK)

- One live RU utterance was captured from room audio (5.4 s, `VOICE_RECOGNITION`):
  first partial event 158 ms, 9 partial events, `finish` 246 ms, file second pass
  122 ms; PSS 231 / 251 / 254 MB (start / during / end).
  Live text: «Открой, пожалуйста, приложение OMP и найди Финтер Стеллар.»
  File second pass: «Открой, пожалуйста, приложение OMP и найди Finter Stellar.»
  The RU session rendered the last two words in Latin script - a real RU/EN
  code-switching case (risk #85); the utterance was not from the phrase set.
- Two short silent sessions (1.4 s and 1.6 s): no text, no crash;
  PSS 256 / 232 / 234 MB and 255 / 254 / 258 MB.
- After `Release` (models freed): PSS 200 MB, baseline before load 160 MB
  (residual 40 MB in one load/unload cycle).

## Error tests on S21 (2026-12-31, Button «Test errors»)

- Clean install (2027-01-01, APK from commit `8bd6215` plus the fixture/rotation
  fixes, no models unpacked): `Test errors` does not crash. Log:
  `ERR_TEST missing: [vad file: cannot read]`, `ERR_TEST corruptNativeLoad:
  [not a tinyasr model file (TZF1/TZF2/TZF3/TZF4/TZF5/TZF6/TZF7)]` (fixture has
  a corrupt `.tzf` and a SHA-256-verified VAD copied from assets), `ERR_TEST
  corrupt/repair/reload: [models not unpacked, skipped]`. PID stayed the same,
  no `FATAL EXCEPTION` in logcat.
- Permission across rotation (2027-01-01): after the permission dialog opened,
  the screen rotated to landscape and the permission was granted; the pending
  run started (`stress: silence`). `pendingAudioActionId` is saved in
  `onSaveInstanceState` and restored in `onCreate`.
- Missing files: `nativeLoad` with non-existent paths returns `vad file: cannot read` (no crash).
- Corrupt model: stored `.tzf` overwritten with garbage -> `ensureModels` returns
  `MODEL_CORRUPT`; native load of the corrupt file returns
  `not a tinyasr model file (TZF1/TZF2/TZF3/TZF4/TZF5/TZF6/TZF7)` (no crash).
- Repair: after deleting the corrupt file, `ensureModels` re-copied the asset
  (`unpackMs=449`) and native reload returned ok.
- Permission denied: permission dialog after `Start`, button «Запретить» ->
  status and log `PERMISSION_DENIED`; app stayed alive.
- Repeated `Start` while listening: second tap gives `BUSY` and is ignored
  (`BUSY: repeated start ignored`); only one session runs. `Cancel` ->
  `ABORTED at 4990 ms`.

## Model manifest draft (W3)

`models/model-manifest.draft.json`: `modelId`, `version`, `languages`,
`assetName`, `compressed/uncompressedBytes`, `compressed/uncompressedSha256`,
`license` and attribution for `en-ru-uk` (33 400 935 -> 38 257 705 B, Apache-2.0)
and `silero-vad` (1 936 861 -> 2 204 103 B, MIT); total 35 337 796 ->
40 461 808 B. No binaries in the repository.

## 10-cycle memory loop on S21 (2026-12-31, silence 1.2 s per cycle)

Each cycle: Load -> Start -> 1.2 s silence -> Stop -> Release (release APK,
no Metro, 10 sessions, no crash, no ANR).

**Correction (harness bug):** the first run of this loop printed `VmRSS` from
`/proc/self/status` under the label "PSS" (198 -> 213 MB after Release; start up
to 253 MB). That was RSS, which includes shared libraries and file-backed pages.
`pssMb()` now reads `Pss:` from `/proc/self/smaps_rollup`; the numbers below use
real PSS and are the valid ones.

Real PSS per session, start / during / end, MB:
93/87/90, 95/89/91, 95/89/92, 96/90/93, 97/91/93, 98/92/96, 98/92/95,
99/93/98, 100/100/98, 101/95/98.

- Peak PSS in the loop: 101 MB (gate 250 MB - pass by a wide margin).
- PSS after Release per cycle, MB: 54, 54, 55, 56, 57, 58, 58, 59, 60, 62.
  Growth +8 MB over 10 cycles; baseline (no model loaded) PSS 28 MB.
- `dumpsys meminfo` TOTAL PSS: 70.2 MB before load, 91.9 MB after 10 cycles.
- Dalvik Heap PSS: 1.3 MB before, 7.2 MB after 10 cycles (+5.9 MB).
  The harness `outView` appends every log line for all sessions; this Java heap
  growth accounts for most of the +8 MB in the release PSS.

### Native-only loop (no recording, 10 x nativeLoad + nativePinAndSetThreads + nativeFreeModels)

- `smaps_rollup` PSS, MB: start 28; loaded 90, 91, 91, 91, 91, 91, 91, 91, 91, 92;
  after free 59, 59, 59, 59, 60, 60, 60, 60, 60, 60. No growth across cycles.
- `dumpsys meminfo` Native Heap PSS: 14.4 MB before, 45.4 MB after the loop
  (scudo keeps freed native pages in its cache and reuses them).

### Verdict on the 15 MB growth and 253 MB peak

1. No native/JNI leak found by code review: `tinyasr_free` drops `Models`
   (weights, VAD, `exec` pool; `Pool::drop` joins worker threads), `session_free`,
   `file_free` and the JNI shim (`nativeFreeModels`, `nativeFreeSession`) free
   what they allocate; the upstream temporary buffer pool (`pool.rs`, cap 12 MiB)
   is cleared after each pass (`pool::clear()` in `Models::with_threads`).
2. The 253 MB peak was RSS, not PSS; real peak PSS is 101 MB.
3. The 15 MB growth (RSS) and +8 MB growth (PSS) in the UI loop are allocator
   and Java heap retention: native scudo keeps ~28-31 MB of freed pages but
   reuses them (flat across 10 native-only cycles); the harness TextView log
   grows the Dalvik heap. The product UI will not append an unbounded log, so
   this part is a harness artifact; the scudo retention is normal allocator
   behavior, not a defect.
4. Owner decision needed: gate text says "no growth over 10 cycles". Strictly,
   the release PSS still rises (+8 MB) because of the harness log. Re-measure
   with a bounded log or accept the native-only result (flat).

Battery: 68 % / 27.5 C before (last full reading) and 68 % / 27.5 C after;
the device was on the charger, so battery drain and temperature under load
were not measured.

## Automatic TTS run on S21 (2026-12-31)

Button «Auto TTS» runs the phrase set without a human voice: Android
`TextToSpeech` speaks each phrase, the harness records it acoustically through
`AudioRecord` (source from the Source button) and runs the same native session
plus file second pass. Media volume is raised to max for the run and restored
after; results are printed per phrase with `empty`, `kw` (all keywords match
after normalization), time and final/live text.

RU run (25 phrases = 20 `ru` + 5 `mixed`, `ru_RU` voice, 92 s, no crash):
- empty: 1 of 25 (`Интерстеллар`); keyword match: 16/25 in run 1, 12/25 in
  run 2 (acoustic variation).
- Examples of misses: «Побег из Шавшенко» (target «Шоушенка»), «Зелёная ниля»
  (target «миля»), «For example.» for «Форрест Гамп», «Найди Макс.» for
  «Найди Matrix», «Сериал про IT-саппорт» for «IT support», «Филм про космос»
  for «Film про космос», «Найди Харри Поттер» for «Harry Potter»,
  «во время» for «времени», «возвращения» for «возвращение».

EN run (20 phrases, `en_US` voice, 74 s, no crash):
- empty: 1 of 20 (`Matrix`); keyword match: 13/20.
- Examples of misses: «The Empire strikes back.» (no «Star wars»),
  «Back to the future part 2.» (keywords expect «two»), «Culp fiction.»,
  «Forest Gump.», «The dark night.» (target «knight»), «distancies» for
  «galaxies».

Notes:
- This is an acoustic loopback (speaker -> microphone), so it is close to a
  real voice path but not identical to a person speaking; the TTS voice and
  the model meet in the room, not as clean PCM.
- Keyword matching is exact after lowercasing, `ё` -> `е` and punctuation
  removal; it does not handle word forms or spelling variants, so the numbers
  above underestimate semantic correctness. This rule and the phrase set are
  still drafts for owner approval.
- Harness layout: the top Lang button is covered by the ActionBar, so a second
  Lang button was added below Auto TTS.
- `TtsSpeaker.kt` uses `TextToSpeech`; the harness manifest declares a
  `TTS_SERVICE` query for Android 11+ package visibility.

## Privacy checks on S21 (2026-12-31, release APK, uid 10348)

- Button «Privacy check» (app files) after model unpack:
  - `filesDir`: 2 files, 40 461 808 B: `asr/en-ru-uk/1/silero_vad.onnx`
    (2 204 103 B) and `asr/en-ru-uk/1/en-ru-uk.tzf` (38 257 705 B); only models.
  - `cacheDir`: 0 files; `codeCacheDir`: 0 files; `externalFilesDir`: 0 files.
  - audio files: 0; non-model files: 0. The recording buffer is a Kotlin
    `ShortArray` in memory (`pcm`/`pcmBuf`), nothing is written to disk.
- Logcat: cleared, then a full TTS run (25 RU phrases, 93 s) with `adb logcat -d`
  captured afterwards (14 780 lines). Search for recognized phrase words
  (Матрица, Титаник, Аватар, Начало, Гарри, Поттер, Властелин, космос, фильм,
  сериал, Star Wars, Форрест): 0 matches. App PIDs logged only system UI,
  nativeloader and TTS engine ApkAssets lines; the harness and JNI shim do not
  call any log function.
- Network: manifest has only `RECORD_AUDIO` permission, no `INTERNET` (checked
  with `dumpsys package`), so the OS blocks network sockets for the app. During
  an active TTS run and during a manual Start session, `/proc/net/tcp`, `tcp6`,
  `udp`, `udp6` (read as shell, field 8 = uid) had no sockets for uid 10348.
  The app itself cannot read `/proc/net/*` on Android 15 (EACCES); the check was
  done from adb shell.
- Note: `TextToSpeech` itself may use a system TTS engine (Google TTS/Samsung
  TTS are separate processes); that is unrelated to the app's network access.

## 30 s stress runs on S21 (2026-12-31, unplugged, VOICE_RECOGNITION, RU)

Button «30s stress (silence/noise/speech)» runs three 30 s sessions in a row.
Noise is white noise played through the speaker (`AudioTrack`, max media
volume) and recorded by the mic; speech is TTS phrases repeated for 30 s.

- Silence: duration 30 013 ms, `maxDuration=true`; firstPartial 152 ms, partial
  events 1; finish 301 ms, file pass 88 ms; PSS 92/89/97 MB; final text empty.
- Noise: duration 30 119 ms, `maxDuration=true`; firstPartial 105 ms, partial
  events 1; finish 124 ms, file pass 39 ms; PSS 99/93/98 MB; final text empty.
  Risk #127 (30 s noise): session ended at the 30 s limit, memory did not grow
  (93 MB during vs 99 MB at start, 98 MB after), no text, no crash.
- Noise repeats 2 and 3 (button «Noise 30s x2», unplugged, battery 61% -> 61%,
  29.0 -> 29.3 C): 30 015 ms, firstPartial 107 ms, finish 131 ms, file pass
  38 ms, PSS 92/89/94 MB, text empty; and 30 062 ms, firstPartial 45 ms,
  finish 127 ms, file pass 38 ms, PSS 95/93/96 MB, text empty. Both stopped by
  the 30 s limit, no crash, no ANR. All 3 noise repeats: no memory growth, empty
  text, session ends at 30 s.
- Speech 30 s: duration 30 253 ms, `maxDuration=true`; firstPartial 70 ms,
  partial events 78; finish 848 ms, file pass 1 099 ms; PSS snapshots 99/182/226 MB
  (before recording/after recording/after file pass), RSS 241/345/389 MB; final text 303 chars.
  226 MB is a snapshot after the workload. A 100 ms PSS sampler in the stress
  harness (see "PSS peak sampling") measured peaks above the 250 MB gate on
  30 s speech, highest during the file pass.

Note: the 30 s and 0.3 s limits are enforced by the harness loop
(`maxDurationMs = 30000`, `minDurationMs = 300`), not by the TinyASR C API:
upstream has no hard session sample limit (the EOU window is capped at 30 s).
The product must enforce the 30 s limit in its own layer.

Note: the `firstPartial` values above are from the old definition (measured
from recording start, any `partial` event, even empty). They are superseded by
the speech-onset measurement below.

## First partial latency from speech onset (S21, 2027-01-01, RU VOICE_RECOGNITION)

`firstPartialMs` is now the time from speech onset to the first `partial` event
with non-empty text (open/tail/words or `text` non-empty). Speech onset is the
first 20 ms chunk whose peak amplitude is at least `SPEECH_ONSET_PEAK = 800`
(16-bit PCM); `speechOnsetMs` (from recording start) is printed next to
`firstPartialMs`. Two full 30 s stress runs (silence/noise/speech) after
`am force-stop`, portrait locked during the runs (`wm user-rotation lock 0`,
then restored to free).

| Run | Silence onset / first partial | Noise onset / first partial | Speech onset (from start) | Speech first non-empty partial (from onset) |
|---|---|---|---|---|
| 1 | none / none | 171 ms / none (no text) | 377 ms | 518 ms |
| 2 | none / none | 163 ms / none (no text) | 374 ms | 1086 ms |

Result: in the speech run the first non-empty partial came 518 ms and 1086 ms
after speech onset; run 2 is over the 1 s gate. Noise has no text-bearing
partial, silence has no onset. The TTS-driven stress run gives one speech
onset per 30 s session.

Caveat: these runs timestamped `firstPartialMs` before `nativePush` returned.
The harness now captures it after inference returns.

### Re-measured after the timestamp fix (S21, 2027-01-01, RU VOICE_RECOGNITION)

Two full 30 s stress runs after `am force-stop`, portrait locked, AC powered
(level 32%), APK from `8bd6215` plus `baselinePss` logging:

| Run | Amplitude threshold on read return (from start) | Speech first non-empty partial (from threshold, after inference) |
|---|---|---|
| 1 | 383 ms | 561 ms |
| 2 | 373 ms | 559 ms |

Result: both runs are within the 1 s gate with inference time included, measured
from the moment `AudioRecord.read` returns the first chunk above the amplitude
threshold. Microphone capture delay is excluded (and the threshold also fires on
background sound, as the silence rows show); the pass holds only while capture
delay stays below about 420 ms. The harness does not record capture delay, so read
this row as "read return to partial", not speech onset. Silence had a spurious
threshold hit (4422 and 24528 ms, ambient sound) with no text partial; noise
threshold hit was 230 ms in both runs with no text partial.

## PSS peak sampling (S21, 2027-01-01, RU VOICE_RECOGNITION)

The stress harness now runs a PSS sampler thread every 100 ms during recording,
finish and the file pass, and prints `STRESS <kind> PSS_PEAK record/finish/file`
with sample counts. Two full runs after `am force-stop`, screen kept in portrait
(`wm user-rotation lock 0`, restored to free after the runs).

| Run | Silence peak (MB) rec/fin/file | Noise peak (MB) rec/fin/file | Speech record peak | Speech finish peak | Speech file peak | Speech overall peak | Speech snapshots pss start/after rec/after file |
|---|---|---|---|---|---|---|---|
| 1 | 144/150/148 | 153/162/no sample (38 ms pass) | 227 MB (258 samples) | 187 MB (3 samples) | 294 MB (11 samples) | 294 MB | 156/167/158 |
| 2 | 145/160/147 | 149/154/151 | 246 MB (262 samples) | 197 MB (16 samples) | 278 MB (11 samples) | 278 MB | 152/190/258 |

Conclusion: the sampled peak on 30 s speech is 294 MB and 278 MB and occurs in
the file pass (`tinyasr_file_*`), while single snapshots stay much lower.
Silence and noise peaks stay at 144-162 MB. ADR-040 compares peak minus the
unloaded process baseline with 250 MB; the baseline for these runs was not
recorded, so the gate is re-measured below with a baseline. The sampled peaks
stay unchanged.

### PSS peak with baseline (S21, 2027-01-01, RU VOICE_RECOGNITION)

Baseline is `pssMb()` before `ensureModels` in each run when no models are
loaded, printed as `STRESS baselinePss=<n> MB` or `NOISE baselinePss=<n> MB`;
when models are already loaded, the comparison is printed as `unavailable`.
Each `STRESS <kind> PSS_PEAK` line also prints `baseline` and `overBaseline`. Two full 30 s stress runs after `am force-stop`,
portrait locked, AC powered (level 32%), APK from `8bd6215` plus this logging:

| Run | Baseline | Silence peak (over baseline) | Noise peak (over baseline) | Speech record / finish / file peaks | Speech overall | Speech over baseline |
|---|---|---|---|---|---|---|
| 1 | 77 MB | 165 (88) | 173 (96) | 240 / 226 / 280 | 280 MB | 203 MB |
| 2 | 78 MB | 149 (71) | 171 (93) | 277 / 197 / 272 | 277 MB | 199 MB |

Result: `peak - baseline` is 203 MB and 199 MB for the sampled recognition phases
(record, finish, file pass) in both runs. The sampler starts after `nativeLoad`
and `nativeStart`, so model loading and session creation are not sampled; ADR-040
requires memory measurements during loading too. Keep the 203/199 MB results, but
the full PSS peak gate stays unconfirmed until loading is measured against the same
unloaded baseline. The peak is in the file pass in run 1 (280 MB) and in the record
phase in run 2 (277 MB); finish peaks are 226 and 197 MB.
Noise run 1 file pass took 38 ms, so the sampler got no sample in that phase.

## 10-second long phrase on S21 (2026-12-31, Button «Long 10s (partial/final)»)

TTS speaks one long sentence (text in `phrases/test-phrases.json`, array
`long10`), the harness records it, accumulates the live text from `commit` and
`partial` events up to Stop, then measures Stop -> `finish` and the file second
pass, and computes normalized WER/CER against the reference text (lowercase,
`ё` -> `е`, punctuation removed, spaces removed for CER).

| Run | Recorded | Stop -> final lower bound (finish + file, no nativeFreeSession gap) | File pass | WER partial -> final | CER partial -> final |
|---|---|---|---|---|---|
| RU run 1 | 11.30 s | 365 ms (79 + 286) | 286 ms | 0.348 -> 0.304 | 0.267 -> 0.176 |
| RU run 2 | 10.89 s | 850 ms (552 + 298) | 298 ms | 0.043 -> 0.000 | 0.008 -> 0.000 |
| EN run 1 | 8.97 s | 319 ms (88 + 231) | 231 ms | 0.000 -> 0.000 | 0.000 -> 0.000 |

- RU run 1: partial dropped «а также сериалы», «путешествия» -> «путешествие»,
  «далёкие» -> «далёкики»; final fixed «путешествие» but kept the rest.
- RU run 2: partial «недано» -> final «недавно» (WER/CER 0).
- EN: partial and final both match the reference exactly.
- Gate «final error not higher than partial» passes in all 3 runs. Stop -> final
  lower bound through the file pass that gives the evaluated final text is 365,
  850 and 319 ms (finish-only 79/552/88 ms + file 286/298/231 ms). These are sums,
  not the logged `stopToFinalMs` (it also covers the `nativeFreeSession` gap and
  excludes recorder cleanup before `tStop`), so the 1.5 s gate is unconfirmed
  until re-measured with the logged timer.
- Note: the EN phrase takes 8.97 s, the RU phrase 10.89-11.30 s (about 10 s,
  not exact 10.000 s).

## Refined keyword rules and re-score of saved texts (proposal)

Saved final texts from the 4 TTS runs are in `phrases/saved-results.json`;
the scorer is `phrases/evaluate_keywords.py`. RU VOICE_RECOGNITION run 2 texts
were not printed by the harness (summary only: empty=0/25, keywordOk=12/25),
so it is not re-scored.

Proposed rules (draft for owner approval):
1. Basic: lowercase, `ё` -> `е`, punctuation -> space.
2. Numbers: digits and number words (RU/EN, cardinal and ordinal 1-10) become
   one token `#N`: `part 2` = `part two` = `часть вторая`.
3. Word forms: light stemmer - RU strips common endings (`-ения`, `-ени`,
   `-ого`, `-ая`, `-ой`, ...); EN strips `-ies` -> `-y`, `-ing`, `-ed`, `-es`,
   `-s`, `-e`; double consonants collapse (`Форрест` = `Форест`, `Гарри` = `Хари`).
4. Spelling variants: Latin keywords also match their Cyrillic transliteration
   (`matrix` -> `матрикс`, `harry` -> `хари`/`гари`, `film` -> `филм`).
5. A phrase passes if the final text is not empty and ALL its keywords match.

Re-score on saved texts (all 25/20 phrases):

| Run | Old exact match | New rules | Real failures after new rules |
|---|---|---|---|
| RU VOICE_RECOGNITION 1 | 16/25 (64%) | 19/25 (76%) | Инт. #2 (empty), #6 «Шавшенко», #7 «ниля», #14 «For example», #21 «Макс» |
| RU MIC | 12/25 (48%) | 16/25 (64%) | #1, #4, #5, #13 empty; #2 «Интерстеллор»; #6, #7, #22 «старт-вот», #23 «IT-саппорт» |
| EN VOICE_RECOGNITION | 13/20 (65%) | 15/20 (75%) | #1 empty, #10 «The Empire strikes back» (no Star Wars), #12 «Culp fiction», #18 «dark night», #20 «distancies» |
| EN MIC | 15/20 (75%) | 17/20 (85%) | #9 «Harry Pot» (no Potter), #12 «Culp fiction», #18 «dark night» |

Relaxed by the new rules: `part 2` / `two`, «во время» / «времени»,
«путешествия», «возвращения», «Философский», «Форрест» / «Форест»,
«Харри» / «Harry», «Филм» / «Film», «Найди матрикс» / «Matrix».

Optional phrase-set allow-list (not automatic rules; owner decision): homophones
`knight`/`night`, loanword `support`/`саппорт`. With it: EN VOICE_RECOGNITION
16/20 (80%), EN MIC 18/20 (90%), RU VOICE_RECOGNITION 20/25 (80%),
RU MIC 17/25 (68%). Even with the allow-list, RU and EN VOICE_RECOGNITION stay
below the 90% gate because of genuine ASR errors: empty short phrases,
«Шавшенко», «ниля», «For example», «Макс» (Matrix), «Culp fiction»,
«distancies», «The Empire strikes back».

## MIC vs VOICE_RECOGNITION (TTS loop on S21, unplugged)

| Run | Source | Phrases | Empty | Keyword match |
|---|---|---|---|---|
| RU run 1 | VOICE_RECOGNITION | 25 | 1 | 16 |
| RU run 2 | VOICE_RECOGNITION | 25 | 0 | 12 |
| RU run 3 | MIC | 25 | 4 | 12 |
| EN run 1 | VOICE_RECOGNITION | 20 | 1 | 13 |
| EN run 2 | MIC | 20 | 0 | 15 |

Mixed result: VOICE_RECOGNITION gives fewer empty results on RU (1/25 and 0/25
vs 4/25 for MIC; MIC fails the "no more than 1 empty of 20" gate on RU), while
MIC is slightly better on EN (0/20 and 15/20 vs 1/20 and 13/20). Keyword
match is similar (12-16 of 25 RU, 13-15 of 20 EN). By the empty-result gate
VOICE_RECOGNITION is the safer pick; more samples are needed for a firm answer.

## CPU, temperature, battery without charger (S21, 2026-12-31)

`AC powered: false` for all runs below. `/sys/class/thermal/*` is not readable
from adb shell (empty); battery temperature is from `dumpsys battery`.

- CPU of the app process during a TTS recognition run: 129 ticks per 3 s
  (~43% of one core) in the RU MIC run and 128 ticks per 3 s (~43% of one
  core) in the EN MIC run (threads from `/proc/<pid>/stat`, 100 Hz).
- Stress 3 x 30 s: battery 63% -> 63%, 29.7 C -> 29.9 C.
- RU MIC 25 phrases (90 s): battery 63% -> 62%, 29.7 C -> 30.6 C.
- EN MIC 20 phrases (73 s): battery 62% -> 62%, 29.7 C -> 30.4 C.
- Battery current (`/sys/class/power_supply/battery/current_now`) is not
  readable on this device; drain is estimated from the level only.

## WER/CER on saved TTS texts (2026-12-31)

Script `phrases/evaluate_wer.py`; normalization: lowercase, `ё` -> `е`, punctuation removed
(spaces removed for CER). Corpus-level: total edits / total reference length; an empty
hypothesis counts as full deletion.

| Run | Part | Phrases | Empty | WER | CER |
|---|---|---|---|---|---|
| `ru_vr_1` (VOICE_RECOGNITION) | ru | 20 | 1 | 0.141 | 0.094 |
| | mixed | 5 | 0 | 0.333 | 0.389 |
| | total | 25 | 1 | 0.177 | 0.141 |
| `ru_mic` (MIC) | ru | 20 | 4 | 0.188 | 0.123 |
| | mixed | 5 | 0 | 0.467 | 0.514 |
| | total | 25 | 4 | 0.241 | 0.185 |
| `en_vr_1` (VOICE_RECOGNITION) | en | 20 | 1 | 0.134 | 0.077 |
| `en_mic` (MIC) | en | 20 | 0 | 0.110 | 0.046 |

`ru_vr_2` is absent from `saved-results.json`: the harness printed only its summary
(empty=0/25, keywordOk=12/25). Mixed phrases have the highest WER/CER (#85); MIC on RU
is worse because of 4 empty short phrases.

## Live human voice run on failed RU phrases (S21, 2026-12-31)

Harness button `Live failed x2 (lang)`: shows the phrase in a Toast, records 6.5 s with
`VOICE_RECOGNITION`, then runs the `tinyasr_file_*` second pass and prints the final text.
Six failed RU phrases x 2 repeats per run; two runs were captured. EN live phrases were
not recorded: the operator does not speak English.

Saved texts: `phrases/live-failed-results.json`; scorer: `phrases/evaluate_live.py`
(refined keyword rules).

| Run | Empty | Keyword match |
|---|---|---|
| `ru_live_1` | 8 of 12 | 2 of 12 (17%) |
| `ru_live_2` | 5 of 12 | 3 of 12 (25%) |

- «Интерстеллар»: empty in all 4 repeats (matches #165).
- «Зелёная миля»: correct in 2 of 4.
- «Найди Matrix»: «Найди матрикс.» in 2, «Найди мат.» and unrelated text in the rest.
- «Сериал про IT support»: «Сериал про IT Support.» in 2, one with an extra sentence, one empty.
- «Побег из Шоушенка»: «Побега Шаушенко.», «Побега с Совышенко.» - keyword never matched.
- «Форрест Гамп»: «Forest Gump.», «Гамп.» - keyword never matched.
- Caveat: many empty finals and one unrelated text are partly caused by Toast timing and
  the 6.5 s window. Repeat with a large on-screen prompt and more time per phrase.

## JS responsiveness test (S21, 2026-12-31)

Harness button `JS responsiveness`: a hidden WebView runs a JS timer every 20 ms and a
main-thread timer runs every 20 ms. Measured max gap between ticks during model load,
an 8 s noise session and `stop -> final`. This is WebView JS, not RN/Hermes (the harness
has no RN bridge).

| Phase | Time | JS max gap | JS ticks | UI max gap | UI ticks |
|---|---|---|---|---|---|
| Model load | 281 ms | 20 ms | 14 | 20 ms | 14 |
| Session (8 s noise) | 8019 ms, 1 partial | 25 ms | 401 | 21 ms | 395 |
| stop -> final | 159 ms (finish 149 ms) | 20 ms | 8 | 21 ms | 9 |

No JS or UI stall and no ANR: gaps stay at the 20 ms timer period. Caveat: the session
used white noise only (1 partial, empty final); repeat with TTS or live voice and a 30 s
session.

## UI memory loop with bounded log (S21, 2026-12-31)

`appendOut` now keeps only the last 2000 chars of `outView`. 10 UI sessions
(Load -> Start -> 1.5 s -> Stop -> Release), `dumpsys meminfo` PSS in MB:

- Baseline: total 71.9, native 15.1, Dalvik 1.5.
- Cycle 1: total 92.7, native 43.2, Dalvik 3.7.
- Cycles 2-3: total 101.0 and 99.2 (transient load peak).
- Cycles 4-10: total 92.0, 92.2, 92.2, 92.2, 92.3, 93.1, 94.4; native 44.1-44.9;
  Dalvik 2.9-4.6, no monotonic growth.
- Conclusion: the earlier +8 MB in the UI loop was Dalvik growth from the unbounded
  harness TextView log. The remaining ~20-29 MB over baseline is scudo retention after
  model free, reused, not a leak.

## W8 report

The full W8 gate comparison and owner questions are not in this repository
(`docs/superpowers/plans/2026-12-31-mobile-tinyasr-phase0-report.md` is not
committed); the available measurements are recorded in this README.

## Still open after follow-up measurements (2027-01-01)

- EN live-voice run: the RU operator does not speak English; EN live texts are missing;
- live failed-phrase run after the new pin (needs a person to speak into S21);
- 30 s speech `stopToFinalMs` is 2040/3388 ms, over the 1.5 s gate (file pass over
  30 s audio); TTS phrases, long10 and JS are within 1.5 s;
- residual PSS after `Release` is 47 MB and `MEMLOOP` free is 68-69 MB over the
  unloaded baseline (gate 40 MB; scudo retention, no growth cycles 2-10);
- privacy `cacheDir` non-model files from the JS WebView cache (clean run or clear
  cache before the check);
- JS responsiveness on speech / 30 s session (current run used 8 s noise, WebView JS);
- gzip unpack path of product variant A (`GZIPInputStream -> temp -> SHA-256 ->
  rename`) - harness copies raw assets because aapt2 stores `.gz` decompressed.
