---
type: platform-strategy
status: proposed
tags: [platforms]
---

# Platform Strategy

| Платформа | Host / UI | Нативная интеграция |
|---|---|---|
| Windows/macOS | Tauri 2 + Preact | Tauri APIs |
| Android Phone/TV | Native Host + shared UI (уточнить) | Kotlin bridge |
| iOS | Native Host + shared UI (уточнить) | Swift bridge / AVFoundation |
| Samsung Tizen 4+ | Web App | Web platform APIs |
| LG webOS 4+ | Web App | webOS APIs |

Не предполагать одинаковую доступность browser APIs, фоновых процессов или динамической загрузки кода. Для каждой платформы фиксировать минимальную версию, ограничения, playback capabilities, store policy, remote/focus navigation и результаты тестирования на реальном устройстве.
