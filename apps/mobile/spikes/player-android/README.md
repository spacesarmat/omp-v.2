# Player spike - Android (S21), ADR-038 Verification Plan

Date: 2027-01-01. Device: Galaxy S21 (SM-G998B, Android 15/API 35), adb `192.168.1.218:5555`.
TorrServer: LAN `http://192.168.1.191:5665` (MatriX.153) for progressive; local
`TorrServer-gst-windows-amd64.exe` (MatriX.153) on `http://127.0.0.1:5666` with embedded
GStreamer 1.28.3 (`/gst/echo`: gstreamer, gst-discoverer, embedded runtime all work) for HLS.

## What was built (spike-only, not production)

- `apps/mobile/android/gradle/libs.versions.toml` - new version catalog, Media3 1.11.2.
- `OmpPlayerModule.kt` / `OmpPlayerPackage.kt` - TurboModule over ExoPlayer 1.11.2 with
  `OkHttpDataSource`; Media3 types stay in Kotlin. One player, main-thread calls.
- `OmpPlayerView.kt` / `OmpPlayerViewManager.kt` - Fabric view over SurfaceView.
- `apps/mobile/src/platform/player/` - engine-neutral Player API (`types.ts`, `index.ts`):
  state, source, tracks, subtitles, seek, pause/play, TLS config, capabilities, events
  `ready`/`started`/`paused`/`position`/`ended`/`stopped`, `getSnapshot()`.
- `apps/mobile/src/ui/PlayerSpikeScreen.tsx` - dev-only screen; opens automatically when
  MainActivity receives `ompPlayerUrl` (and optional extras below).
- `OmpTlsPin.kt` - shared pin check (SHA-256 SPKI fingerprint of the leaf, pin
  trust manager, OkHttp pin format). `OmpTlsModule` and `OmpPlayerModule` both use it;
  the player checks the pin in the handshake trust manager (the OkHttp
  `CertificatePinner` path failed with Media3, see below).

Intent extras for the spike screen:
`ompPlayerUrl`, `ompPlayerSubtitleUrl`, `ompPlayerSubtitleLabel`, `ompPlayerSubtitleLanguage`,
`ompPlayerSubtitleMimeType`, `ompPlayerTlsMode` (`validated` | `pinned`), `ompPlayerPin`,
`ompPlayerScenario` (`watch`: keeps playing and logs a snapshot every 2 s until released,
for manual focus/background checks).

## Results (observed on S21)

### Progressive HTTP `/stream`

Source: `http://192.168.1.191:5665/stream?link=cb923adb68da34e9c7a9cbf0ff02fc9f1054e93d&index=1&play=`
(Yaga S01E01 MKV, 2317664834 bytes), external subtitle SRT from torrent
`05bc27...` index 27 (`Spike English`, `application/x-subrip`).

Report `ok: true`. Observed:
- ready -> `state=playing, durationMs=1814592`; position advanced ~3.2 s during the window.
- pause: event `paused` reason `user`, position did not drift while paused.
- seek to 30000 ms: position 30000, `position` event emitted immediately.
- tracks: 7 audio tracks, 6 text tracks; selecting the second audio track worked;
  external subtitle `Spike English` appeared and was selected.
- resume played from 30 s; second pause and `stopped` reason `close`; player released
  (`getSnapshot` state `idle`).
- No JS-thread stall, no ANR and no crash in logcat across repeated runs.

### TLS trust (variant A)

Local HTTPS reverse proxy on the PC (`adb reverse tcp:9443 tcp:9443`, self-signed cert
with SAN IP 127.0.0.1, forwarded to TorrServer). Same stream over
`https://127.0.0.1:9443/stream?...`.

- `tlsMode=pinned` with correct SPKI SHA-256 pin: report `ok: true`, same event order
  (`ready` -> `started` -> `position` -> `paused` -> ... -> `stopped`).
- `tlsMode=pinned` with wrong pin: fails before media bytes with
  `SSLHandshakeException: pinned fingerprint mismatch`; no crash.
- `tlsMode=validated` with self-signed cert: fails with
  `CertPathValidatorException: Trust anchor for certification path not found`; no crash.
- LAN HTTP (no TLS): works as above.

The OmpTls `CertificatePinner` approach was tried first in the player and failed against
the proxy with an empty peer-chain message; the player now checks the leaf SPKI fingerprint
inside the `X509TrustManager` from the shared `OmpTlsPin` code, the same fingerprint and
pin format that OmpTls uses, and fails closed.

Re-checked on S21 with the shared `OmpTlsPin` code (HTTPS proxy to local TorrServer-gst,
HLS stream): correct pin -> report `ok: true`; wrong pin ->
`SSLHandshakeException: pinned fingerprint mismatch`; `validated` ->
`CertPathValidatorException: Trust anchor for certification path not found`; no crash, no ANR.

### Network error

- Unreachable URL `http://192.168.1.191:5999/stream?...`:
  `ERROR_CODE_IO_NETWORK_CONNECTION_FAILED` with
  `ConnectException: Failed to connect to /192.168.1.191:5999`; `state=error`;
  app stayed alive, subsequent stop/release worked.

### HLS fallback (local TorrServer-gst MatriX.153)

Start (port 5666, own DB dir):
`TorrServer-gst-windows-amd64.exe --port 5666 --path <db dir>`.
HLS route needs the file id: `GET /gst/<hash>/master.m3u8?index=<fileId>` (no `index` gives
`bad gstreamer source`). Only Matroska/WebM is accepted; MP4 gives
`unsupported container; only Matroska/WebM is supported`.

- Torrent `cb923...` (Yaga) added by magnet; file `index=1` (MKV) probed as Matroska,
  H.264 1920x960, duration 1814592 ms.
- `master.m3u8` -> 200, 5 embedded subtitle media entries, one variant 1920x960
  `avc1.640028,mp4a.40.2`; `init.mp4` -> 200 (7667059 bytes); `video.m3u8` -> 200 with
  2 s segments. All checked on the PC with curl.
- On S21 (`adb reverse tcp:5666 tcp:5666`), URL
  `http://127.0.0.1:5666/gst/cb923adb68da34e9c7a9cbf0ff02fc9f1054e93d/master.m3u8?index=1&seconds=0`:
  report `ok: true`, duration 1814592 ms, events
  `ready -> started -> position -> paused(user) -> position -> started -> position -> paused(user) -> stopped(close)`;
  pause, seek to 30000 ms, resume and release worked; tracks: 1 audio, 5 text;
  embedded subtitle `Forced` selected. Media3 log shows `media3.exoplayer.hls`.
  No crash, no ANR.

### Audio focus loss (HLS, `ompPlayerScenario=watch`)

- Chrome on S21 played a looping tone (`GAIN` focus shown in `dumpsys audio`), then the
  `watch` scenario started and took focus; Chrome entered `PAUSED` in
  `dumpsys media_session`.
- `adb shell input keyevent 126` (media play) resumed Chrome in the background; Chrome
  took focus again and the player emitted `paused` reason `audio-focus` at 8501 ms,
  state went `ready`, position stopped advancing. No crash, no ANR.

### Background transition (HLS, `ompPlayerScenario=watch`)

- While playing, `adb shell input keyevent KEYCODE_HOME` moved the app to background
  (`LauncherActivity` resumed). The player emitted `paused` reason `background` at 17447 ms;
  playback stopped (JS snapshots stop in background, no further position events).
  No crash, no ANR.

### Play/pause order and source switch (HLS, `ompPlayerScenario=watch`)

Checked on S21 on 2027-01-02 against the player debug build and TorrServer-gst
(`http://192.168.1.121:5666/gst/cb923adb68da34e9c7a9cbf0ff02fc9f1054e93d/master.m3u8?index=1&seconds=0`).
The watch screen ran a temporary scripted sequence (reverted after the check).

- Backgrounded `setSource` (AppState not active at source start): the source
  opened with `ready` then `paused` (`reason: background`), state stayed `paused`
  and no `started` event arrived.
- Foreground play/pause order: `play` -> `started` (`playing`), `pause` ->
  `paused` (`reason: user`), `play` -> `started`, `pause` -> `paused`.
- Source switch after pause: `stopped` (`reason: switch`) for the first session,
  then the new session emitted `ready` -> `started` and played (autoplay).
- No crash and no ANR in logcat.
- Note: on a fresh install the runtime permission dialog (location / nearby
  Wi-Fi) sits on top of the app; AppState reports `background`, so the source
  opens paused (`reason: background`). After granting the permissions, a cold
  start via `am start` with `ompPlayerUrl` opens active and plays
  (`ready` -> `started` -> `position`, `state=playing`). Wrapper behavior is
  correct; no cold-start change is needed.

### Not verified / blocked

- **Memory leak measurement**: releases were repeated without crash/ANR; no heap comparison was done.
- **iOS**: not in scope for Android-first spike.
- Thread/position event cadence: `position` is polled from JS every 2 s while playing
  (contract requires at least once per 10 s).

## Capabilities returned on S21

`platform=android, progressiveHttp=true, hls=true, audioTrackSelection=true,
externalSubtitles=true, embeddedSubtitles=true, drm=false, backgroundAudio=false,
pictureInPicture=false`. TS contract has no Media3 types; `platform` allows `android`/`ios`/`unknown`.
