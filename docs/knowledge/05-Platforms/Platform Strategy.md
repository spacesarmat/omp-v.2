---
type: platform-strategy
status: proposed
tags: [platforms]
---

# Platform Strategy

| Платформа | Host / UI | Нативная интеграция |
|---|---|---|
| Windows/macOS | Tauri 2 + Preact | Tauri APIs |
| Android Phone | React Native (ADR-022; bare `apps/mobile`, Hermes, New Architecture) | Нативный Kotlin-модуль RN (`NsdManager` mDNS, secure storage) |
| Android TV | Native Host + Kotlin bridge (ADR-022 не затрагивает) | Kotlin bridge |
| iOS | React Native (ADR-022; bare `apps/mobile`, Hermes, New Architecture) | Нативный Swift-модуль RN; AVFoundation (плеер — research открыт) |
| Samsung Tizen 4+ | Web App | Web platform APIs |
| LG webOS 4+ | Web App | webOS APIs |

Не предполагать одинаковую доступность browser APIs, фоновых процессов или динамической загрузки кода. Для каждой платформы фиксировать минимальную версию, ограничения, playback capabilities, store policy, remote/focus navigation и результаты тестирования на реальном устройстве.

## TorrServer и user data (заметки платформ, ADR-015/016/018)

- Windows/macOS (Tauri): on-device managed sidecar (форма B), mDNS через Rust `mdns-sd`, loopback probe; user data в IndexedDB WebView.
- Android Phone/TV: `NsdManager` для mDNS (нативный модуль RN/Kotlin + `MulticastLock`); Phone - on-device (форма A) только при наличии engine (spike); TV - только сетевой экземпляр.
- iOS: on-device только XCFramework после юрзаключения (iOS 18+, GPL derivative, App Store 5.2.3); в v1 iOS - только сетевой режим (ADR-015); mDNS через `NWBrowser`.
- Tizen 4+/webOS 4+: TorrServer не устанавливается; mDNS недоступен из браузерного контекста - нативный DNSSD/Luna-мост (spike на прошивках), иначе QR-пейринг/список URL/ручной URL.
- IndexedDB (`omp-userdata`) доступен в WebView TV/desktop; mobile (React Native) — SQLite/Storage за тем же интерфейсом `UserDataStore` (ADR-023).
