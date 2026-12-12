---
type: platform
status: proposed
tags: [mobile, desktop]
---

# Mobile and Desktop Platforms

## Android
React Native (ADR-022): bare-проект в `apps/mobile`, Hermes, New Architecture, portrait-only на телефонах (sw < 600dp; уточнение ADR-022 2026-12-12: планшеты на Android 16+ могут поворачиваться, ландшафтные раскладки не проектируются); нативные возможности — через Kotlin-модули RN за интерфейсами общих слоёв. Плеер: 2160player / Media3 / react-native-video — `15-Research/Media Player Candidates.md` (плеер-ADR не принят). Учитывать audio focus, аппаратное декодирование, фоновые ограничения и secure storage.

## iOS
React Native (ADR-022): тот же bare-проект `apps/mobile`; AVFoundation — кандидат плеера (research открыт). Проверить App Store compliance, background modes, AVAudioSession, форматы и subscription rules.

## Windows/macOS
Tauri 2 + shared UI. Учитывать подписанные сборки, безопасные обновления, локальные файлы/процессы и системное хранилище токенов.
