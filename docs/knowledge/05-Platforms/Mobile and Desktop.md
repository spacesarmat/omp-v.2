---
type: platform
status: proposed
tags: [mobile, desktop]
---

# Mobile and Desktop Platforms

## Android
Native Host + Kotlin bridge. 2160player рассматривается как нативный playback component после проверки API, лицензии, packaging и lifecycle. Учитывать audio focus, аппаратное декодирование, фоновые ограничения и secure storage.

## iOS
Native Host + Swift bridge; AVFoundation. Проверить App Store compliance, background modes, AVAudioSession, форматы и subscription rules.

## Windows/macOS
Tauri 2 + shared UI. Учитывать подписанные сборки, безопасные обновления, локальные файлы/процессы и системное хранилище токенов.
