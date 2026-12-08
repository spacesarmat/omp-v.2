# Applications

Здесь размещаются точки входа клиентских приложений. Не дублировать бизнес-логику между приложениями: выносить общую логику в shared packages/modules, а platform-specific behavior — в adapters.

Планируемые приложения:
- `apps/client/` — общий UI shell на Preact.
- `apps/desktop/` — Tauri host для Windows/macOS.
- `apps/android/` — Android native host.
- `apps/ios/` — iOS native host.
- `apps/tv/` — web app для Tizen/webOS.

Фактическое распределение сборок уточнить после технического аудита репозитория.
