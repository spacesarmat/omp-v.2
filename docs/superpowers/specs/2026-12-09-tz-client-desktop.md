---
type: spec
status: draft (ожидает подтверждения владельца)
date: 2026-12-09
tags: [tz, client, desktop, tauri, macos, linux, styling]
---

# ТЗ: OMP клиент — Desktop (Windows/macOS/Linux)

## 1. Назначение

Техническое задание на desktop-клиент OMP: Tauri 2 + shared UI (Preact из `apps/client`). Нативный слой — Tauri APIs; on-device TorrServer — управляемый sidecar (форма B, ADR-015).

Три платформы: Windows, macOS, Linux — единый Tauri runtime и один набор шаблонов. Linux добавлен 2026-12-09 по решению владельца; зависимости (enum Core, ADR) — раздел 8.

Основание: `docs/knowledge/05-Platforms/Platform Strategy.md`, `Mobile and Desktop.md`, ADR-015/016/017/018, `07-Integrations/TorrServer Integration.md`. Дизайн-источник: Penpot-файл «OMP» (макеты мобильной раскладки — база; desktop-адаптация описана в разделе 5).

## 2. Платформа и runtime

- Оболочка: Tauri 2 (`apps/desktop` — скаффолд); UI: `apps/client` (Preact + TypeScript + Vite) в WebView Tauri.
- mDNS: Rust-крипты `mdns-sd` в нативном слое; loopback probe диапазона `127.0.0.1:8090..8100` (managed engine фиксирует фактический порт в state-файле).
- User data: IndexedDB `omp-userdata` в WebView (ADR-016); секреты — системное хранилище ключей ОС (secure storage), не IndexedDB.
- Playback: через WebView/нативный плеер — решение за spike; 2160player не рассматривается для desktop.
- Платформенные требования: подписанные сборки, безопасные обновления (Tauri updater), локальные файлы/процессы sidecar.

**macOS-специфика** (покрыта с первой редакции ТЗ):
- Подпись кода + notarization (Gatekeeper); universal binary (arm64 + x86_64); обновления — Tauri updater (подписанный zip).
- Секреты — Keychain (системное хранилище macOS); данные WebView — каталог данных Tauri (~/Library/Application Support).

**Linux-специфика** (новая платформа; зависимости и риски — раздел 8):
- WebView: WebKitGTK (Tauri на Linux) — отличия от WebView2/WebKit; spike на реальном окружении (производительность, аппаратное ускорение в VM, поведение IndexedDB).
- Дистрибуция: .deb, .rpm, .AppImage (Flatpak — опционально, вторая волна); Tauri updater — в первую очередь AppImage, .deb/.rpm — через системный пакетный менеджер.
- User data: XDG Base Directory (данные — `~/.local/share`, конфиг — `~/.config`; каталог данных Tauri); IndexedDB `omp-userdata` — в WebView.
- Секреты: единого системного API уровня Windows/macOS нет — spike: Secret Service (libsecret) / kernel keyring (keyutils) / stronghold; до выбора — деградированный режим: секреты не персистентны (повторный вход при запуске) либо шифрование паролем пользователя (выбор за spike).
- Sidecar (форма B): нативный Linux-бинарник TorrServer (amd64/arm64/arm7/arm5/386/mips/riscv64 — research-док 2026-12-08); запуск `chmod +x` + sidecar-команда Tauri; юргейт (conveyance GPL-3.0) — общий для всех платформ.
- mDNS: Rust `mdns-sd` — кроссплатформенно, без специфики.

## 3. Объём v1

1. **Каталог** — все 8 экранов/состояний (макеты Penpot «Каталог TMDB») с desktop-адаптацией плотности (сетка колонок ≥3, hover-состояния).
2. **On-device TorrServer (форма B, managed sidecar)** — единственный платформенный on-device-режим desktop:
   - загрузка официального релиза с явного согласия пользователя;
   - проверка SHA-256; закреплённая версия; обновления с rollback;
   - запуск sidecar'ом Tauri; bind только `127.0.0.1`, порт 8090 (занят → 8091..8100 с проверкой bind);
   - запуск по требованию (перед playback) или вручную; остановка при выходе;
   - health: `GET /echo` + версия; restart с backoff; crash handling;
   - если на loopback уже есть экземпляр — второй не запускать;
   - предупреждение о CPU/RAM/батарее/трафике; ограничение одновременных раздач;
   - GPL-3.0 notice и ссылка на источник (OMP не распространяет бинарник до юрзаключения по conveyance — runtime download формы B требует отдельного юрвопроса; до получения заключения форма B НЕ активируется, доступен только сетевой режим);
   - Linux: нативный бинарник официального релиза TorrServer (amd64/arm64/arm7/arm5/386/mips/riscv64); тот же юргейт и те же правила (bind/health/rollback), что и для Windows/macOS.
3. **Сетевой режим**: LAN (mDNS + loopback probe + ручной URL; приоритет loopback → LAN → Cloud), Cloud — только при активной подписке.
4. **QR-пейринг с ТВ**: desktop сканирует QR с ТВ (ADR-021); QR без секретов, device token revocable.
5. **Аккаунт**: Email + Telegram (общий домен Accounts; статус proposed — контракты уточнить).

## 4. Экраны и потоки

| Экран | База (Penpot) | Desktop-адаптация |
|---|---|---|
| Каталог | «Каталог — Главная/2 колонки/Список» | сетка 4–6 колонок (зависит от ширины окна), hover вместо active-состояния, боковая панель фильтров вместо bottom-sheet (handle-bar не нужен; Esc = закрытие) |
| Состояния | «Загрузка/Пусто/Ошибка» | без изменений (shimmer, empty, error + retry) |
| Детали | «Материал — Детали» | two-column: инфопанель слева, постеры/трейлеры справа; Esc = назад |
| Фильтры | «Каталог — Фильтры» | боковая панель (drawer) или popover от «≡»; те же 6 секций и switch TorrServer |
| Онбординг TorrServer | «TorrServer — Поиск/Установка» | плюс карточка «Установить TorrServer на этот компьютер» (форма B — после юрзаключения; до тех пор — только ссылка на GitHub) |
| Настройки sidecar | — | новый экран: версия, порт, автозапуск, очистка кэша, GPL-notice |

Навигация: desktop-версия нижней навигации — левая боковая панель ( те же 5 пунктов, МОЁ активный); клавиатурная навигация обязательна (Tab/Enter/Esc, focus-ring по токенам).

Безопасность (спека TorrServer Integration): автоподключение запрещено; предупреждение о доверии сети при подключении к не-loopback экземпляру; для form A/B (user-installed/managed) — всегда; креды — только secure storage; TLS-only для credentials/tokens; запрет HTTPS-to-HTTP downgrade с кредами; SSRF-валидация пользовательских URL.

## 5. Шаблоны и стили — схема упрощённого редактирования

### 5.1 Структура файлов

```
apps/client/src/
  styles/
    tokens.css          # ВСЕ дизайн-токены как CSS-переменные — единственный источник значений
    styles.css          # ВСЕ классы; @import './tokens.css'
    themes/light.css    # опциональная светлая тема (переопределение переменных)
    desktop.css         # desktop-специфика: layout окон/панелей, hover, focus-ring
  components/           # шаблоны: разметка + классы, НОЛЬ инлайн-стилей
```

### 5.2 Правила (те же 6, что в mobile-ТЗ — каждый клиент самодостаточен)

1. Все CSS-стили — в `styles.css`/`desktop.css`/`themes/*.css`; в шаблонах запрещены `style=`, CSS-in-JS, `<style>`-блоки.
2. `tokens.css` — единственное место дизайн-значений; имена 1:1 с токенами Penpot.
3. В styles.css — только `var(--omp-*)` для токенизированных значений; исключения с комментарием.
4. Темы — переопределение переменных через `html[data-theme]`; классы не меняются.
5. Классы: `.omp-<block>__<element>--<modifier>`, kebab-case; desktop-модификаторы: `--hover`, `--focus`, `--sidebar`.
6. Цепочка: Penpot → токен → переменная → класс; значение без токена не вводится в вёрстку.

### 5.3 Desktop-специфика схемы

- **Hover/focus**: состояния описываются в `desktop.css` как отдельные классы/псевдоклассы (`.omp-card:hover`, `.omp-card:focus-visible`), значения — из переменных (hover = surface+оверхлей, focus-ring = `--omp-color-active` 2px).
- **Плотность**: колонки сетки — CSS grid с `--omp-spacing-*` в gap; количество колонок через `auto-fill/minmax` (без MEDIA-хардкода ширин).
- **Окно Tauri**: decorations — системные; заголовок/toolbar — классы `.omp-titlebar*` в styles.css.
- **Масштаб**: базовый k=1 (100%); пользовательский масштаб UI — через корневой `font-size` (переменные в px, layout в rem — решение: rem только для шрифтов, px для отступов; зафиксировать в tokens.css комментарием).

### 5.4 Токены → CSS-переменные (30 шт.)

Полная таблица — в mobile-ТЗ (раздел 5.4) и в specs Extension 2c дизайна; состав тот же: 7 color, 8 radius, 6 spacing, 7 font-size, 2 weight. Значения: bg #101115, surface #181b22, text #eeeeee, muted #9aa1ab, active #3add83, important #f5b700, buttonText #101115; radius 2/4/6/8/9/11/16/20; spacing 4/6/8/12/16/20; font 9/10/11/12/14/16/20; weight 400/600. Именование: `--omp-color-bg`, `--omp-radius-chip`, `--omp-spacing-3`, `--omp-font-md`, `--omp-weight-semibold`.

Сценарии правки (идентичны mobile-ТЗ 5.3): палитра — 1 строка tokens.css; вид компонента — его блок в styles.css/desktop.css; тема — файл themes/.

## 6. Состояния и доступность

- loading (shimmer), empty, error, offline, restricted (Cloud без подписки), sidecar: starting/unreachable/needs-auth/needs-consent.
- Клавиатурная навигация полностью: видимый focus-ring, Esc-закрытия, Tab-порядок.
- Touch не предполагается; hit-target ≥ 32px.
- Контраст: muted #9aa1ab на bg #101115 — проверить (отношение ~5.9:1 — ок для 12px+).

## 7. Критерии приёмки

1. UI запускается из apps/client в Tauri WebView без форков шаблонов.
2. grep по components: ноль `style=`/inline-CSS; все стили — в styles.css/desktop.css.
3. Ни одного hex вне tokens.css; все токенизированные значения — через var().
4. Смена 1 переменной tokens.css меняет акцент во всех экранах и темах.
5. Форма B: consent-экран до загрузки; SHA-256 проверяется; bind только loopback; при занятом 8090 — 8091..8100; GPL-notice показан; без юрзаключения форма B неактивна (feature-flag).
6. Discovery: loopback probe + mDNS (mdns-sd) + ручной URL; дедуп по (host, port); приоритет loopback → LAN → Cloud; refresh по событию/кнопке, без постоянного сканирования.
7. QR-пейринг: сканирование QR с ТВ, device token revocable, секреты не в QR.
8. Креды/tokens: только secure storage; TLS-only; нет HTTPS→HTTP downgrade с кредами.
9. Linux: сборки .deb/.AppImage запускаются; UI работает в WebKitGTK (включая IndexedDB `omp-userdata`); sidecar (после юргейта) запускает нативный Linux-бинарник TorrServer; стратегия secure storage реализована либо деградированный режим показан с предупреждением.

## 8. Ограничения и риски

- apps/desktop — скаффолд; Tauri runtime не реализован.
- Форма B заблокирована юрвопросом (conveyance GPL-3.0 runtime download) — до заключения доступен только сетевой режим; feature-flag обязателен.
- Accounts Billing — proposed: контракты входа не утверждены.
- Playback-решение desktop не выбрано (spike).
- Дизайн-макеты — mobile-baseline; desktop-адаптация (боковая навигация, drawer фильтров, two-column детали) — проектное решение этого ТЗ, требует визуального подтверждения владельцем.
- **Linux — новая платформа вне текущих контрактов**: merged-схема Core (`core/contracts/schemas/module-manifest.schema.json`) и спек Core Phase 1 содержат enum платформ `windows, macos, android-phone, android-tv, ios, tizen-4-plus, webos-4-plus, web` — значение `linux` отклоняется; Platform Strategy (proposed) Linux тоже не содержит. Расширение enum = изменение контракта: отдельное решение владельца + ADR + обновление Platform Strategy и спеков Core; до этого модули не могут декларировать платформу `linux` в манифесте.
- WebView на Linux = WebKitGTK: расхождения с WebView2/WebKit (производительность, аппаратное ускорение в VM, поведение IndexedDB) — spike на реальном окружении.
- Secure storage на Linux: единого системного API нет (ср. Windows DPAPI / macOS Keychain) — spike (Secret Service / keyutils / stronghold); до выбора sidecar и хранение tokens на Linux блокируются.
- Tauri updater на Linux ограничен (AppImage); .deb/.rpm — через системный пакетный менеджер (встроенного auto-update нет).

## Связанные документы

- Спек дизайна: `docs/superpowers/specs/2026-12-08-tmdb-catalog-android-design.md`
- ТЗ соседних клиентов: `2026-12-09-tz-client-mobile.md`, `2026-12-09-tz-client-tv.md`
- ADR-015/016/017/018/021; `07-Integrations/TorrServer Integration.md`
- Спек Core Phase 1 (enum платформ, манифест модулей): `docs/knowledge/02-Architecture/Core Phase 1 Specification.md`