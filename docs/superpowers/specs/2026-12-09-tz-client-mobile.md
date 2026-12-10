---
type: spec
status: draft (ожидает подтверждения владельца)
date: 2026-12-09
tags: [tz, client, mobile, android, ios, styling]
---

# ТЗ: OMP клиент — Mobile (Android Phone + iPhone)

## 1. Назначение

Техническое задание на мобильный клиент OMP: единый shared UI (Preact) для Android Phone и iOS, рендеримый в WebView нативного хоста. Один шаблон на обе платформы (подтверждено владельцем 2026-12-09; Platform Strategy: «Native Host + shared UI»).

Основание: `docs/knowledge/05-Platforms/Platform Strategy.md`, `Mobile and Desktop.md`, ADR-015/016/017/018/020/021, `07-Integrations/TorrServer Integration.md`, `06-Backend/Accounts Billing and Entitlements.md`. Дизайн-источник: Penpot-файл «OMP» (страницы «Каталог TMDB», «Начальная»), спек `2026-12-08-tmdb-catalog-android-design.md` (Extensions 1–4).

## 2. Платформа и runtime

- Хост: Android Native Host (Kotlin bridge, `apps/android`) / iOS Native Host (Swift bridge, `apps/ios`) — скаффолды, реализация Phase 2+.
- UI: `apps/client` — общий UI shell (Preact + TypeScript + Vite) в WebView.
- User data: IndexedDB `omp-userdata` (ADR-016); нативные БД-мосты не требуются в v1.
- Мосты нативного слоя: mDNS (Android `NsdManager` + `MulticastLock`; iOS `NWBrowser`), secure storage для кредов/токенов, playback (Android: 2160player — после spike API/лицензии; iOS: AVFoundation), background-режимы (только с разрешения ОС).
- Baseline вёрстки: 360×800 CSS px (= dp макета); viewport `width=device-width`; минимум 320 px.

## 3. Объём v1

1. **Онбординг** (страница «Начальная» в Penpot): «Вход», «TorrServer — Поиск», «TorrServer — Установка».
2. **Каталог** (страница «Каталог TMDB»): Главная, Загрузка, Пусто, Ошибка, 2 колонки, Список, Детали материала, Фильтры — 8 состояний/экранов по макетам.
3. **TorrServer — сетевой режим**: подключение к LAN-экземпляру (discovery + ручной URL), Cloud — только при активной подписке (entitlement проверяет Backend, ADR-004).
4. **Аккаунт**: Email + Telegram login, связка в одну учётную запись (Accounts Billing, status proposed — детали входа уточнить до реализации); гостевой режим «Продолжить без аккаунта» (макет).

Вне объёма v1: установка TorrServer на устройстве (форма A — только после spike engine; иначе только сетевой режим), форма C (встроенная библиотека — отложена до юрзаключения), фоновый сервер без разрешения ОС.

## 4. Экраны и потоки

| Экран | Макет (Penpot) | Ключевое поведение |
|---|---|---|
| Вход | «Вход» | email/пароль, «Войти через Telegram», «Продолжить без аккаунта», «Забыли пароль?» |
| TorrServer — Поиск | «TorrServer — Поиск» | список найденных экземпляров (mDNS), статусы ok/auth_required/unreachable, ручной URL, refresh без постоянного сканирования |
| TorrServer — Установка | «TorrServer — Установка» | инструкция; ссылка только на официальный GitHub (OMP не распространяет бинарник, GPL-3.0) |
| Каталог (4 вида плотности + состояния) | «Каталог — Главная/Загрузка/Пусто/Ошибка/2 колонки/Список» | табы Фильмы/Сериалы/Люди; пресет-ряд с прокруткой; даты выхода; бейджи рейтинга; статусы List в формате сайта TMDB |
| Детали материала | «Материал — Детали» | backdrop, источники изображений TMDb/OMDb/TheTVDB, каст, трейлеры, CTA «Смотреть»/«В избранное» |
| Фильтры | «Каталог — Фильтры» | bottom-sheet: handle-bar, 6 секций, switch «Только в библиотеке TorrServer» |
| Навигация | все экраны каталога | bottom bar 5 пунктов, FAB «МОЁ» с логотипом; активный пункт — МОЁ |

Правила popups (из спеки): handle-bar сверху, свайп вниз = закрытие, тап по затемнению = закрытие, футер sticky.

Безопасность подключения (спека TorrServer Integration): автоподключение без действия пользователя запрещено; найденные экземпляры недоверенные; креды не отправляются автоматически; предупреждение о доверии сети показывается всегда при подключении к не-loopback экземпляру (в т.ч. для формы A — независимо от Basic auth на других эндпоинтах); self-signed TLS — только после явного подтверждения fingerprint; креды — только secure storage.

## 5. Шаблоны и стили — схема упрощённого редактирования

### 5.1 Структура файлов

```
apps/client/src/
  styles/
    tokens.css          # ВСЕ дизайн-токены как CSS-переменные — единственный источник значений
    styles.css          # ВСЕ классы компонентов; @import './tokens.css'
    themes/light.css    # (опция) светлая тема: переопределение только переменных
  components/           # шаблоны (Preact-компоненты): разметка + классы, НОЛЬ инлайн-стилей
```

### 5.2 Правила (обязательные)

1. **Все CSS-стили — в `styles.css`** (и `themes/*.css`). В шаблонах запрещены `style=`-атрибуты, CSS-in-JS, `<style>`-блоки.
2. **`tokens.css` — единственное место дизайн-значений**: цвета, радиусы, отступы, размеры шрифтов, начертания. Имена переменных — 1:1 с токенами Penpot (`color.bg` → `--omp-color-bg`).
3. **В `styles.css` не хардкодить** hex/px для токенизированных значений — только `var(--omp-*)`. Исключения (layout-размеры вне токенов) — с комментарием-обоснованием.
4. **Темы** — переопределение переменных в `themes/*.css` через `html[data-theme="..."]`; классы компонентов при смене темы не меняются. Тёмная тема — дефолт (значения из tokens.css).
5. **Именование классов**: `.omp-<block>__<element>--<modifier>`, kebab-case (`.omp-card__poster`, `.omp-badge--rating`). Префикс `omp-` исключает конфликты с WebView-хостом.
6. **Цепочка проверки**: макет Penpot → токен Penpot → переменная tokens.css → класс styles.css. Значение без токена в макете не появляется: сначала токен в Penpot и tokens.css, потом класс.

### 5.3 Сценарии правки (схема упрощённого редактирования)

| Задача | Действие | Строк кода |
|---|---|---|
| Сменить акцент/палитру | 1 строка в `tokens.css` (`--omp-color-active`) | 1 |
| Сменить радиус/отступ/шрифт | 1 строка в `tokens.css` или точечная правка класса в `styles.css` | 1–2 |
| Добавить светлую/брендовую тему | новый файл `themes/<name>.css` с переопределением 7 цветовых переменных | ~10 |
| Изменить вид компонента | только его блок классов в `styles.css` | локально |
| Новый экран/компонент | новый блок классов в `styles.css` + компонент с классами | по объёму |

Шаблон (Preact-компонент) при правках styles не троается — стилизация и разметка разведены жёстко.

### 5.4 Токены → CSS-переменные (30 шт., источник — Penpot «OMP», набор Global)

| Токен Penpot | CSS-переменная | Значение |
|---|---|---|
| color.bg | `--omp-color-bg` | #101115 |
| color.surface | `--omp-color-surface` | #181b22 |
| color.text | `--omp-color-text` | #eeeeee |
| color.muted | `--omp-color-muted` | #9aa1ab |
| color.active | `--omp-color-active` | #3add83 |
| color.important | `--omp-color-important` | #f5b700 |
| color.buttonText | `--omp-color-button-text` | #101115 |
| radius.xs | `--omp-radius-xs` | 2px |
| radius.sm | `--omp-radius-sm` | 4px |
| radius.md | `--omp-radius-md` | 6px |
| radius.lg | `--omp-radius-lg` | 8px |
| radius.xl | `--omp-radius-xl` | 9px |
| radius.chip | `--omp-radius-chip` | 11px |
| radius.sheet | `--omp-radius-sheet` | 16px |
| radius.pill | `--omp-radius-pill` | 20px |
| spacing.1 | `--omp-spacing-1` | 4px |
| spacing.2 | `--omp-spacing-2` | 6px |
| spacing.3 | `--omp-spacing-3` | 8px |
| spacing.4 | `--omp-spacing-4` | 12px |
| spacing.5 | `--omp-spacing-5` | 16px |
| spacing.6 | `--omp-spacing-6` | 20px |
| font.xs | `--omp-font-xs` | 9px |
| font.sm | `--omp-font-sm` | 10px |
| font.md | `--omp-font-md` | 11px |
| font.base | `--omp-font-base` | 12px |
| font.lg | `--omp-font-lg` | 14px |
| font.xl | `--omp-font-xl` | 16px |
| font.2xl | `--omp-font-2xl` | 20px |
| weight.regular | `--omp-weight-regular` | 400 |
| weight.semibold | `--omp-weight-semibold` | 600 |

Пример tokens.css:

```css
:root {
  --omp-color-bg: #101115;
  --omp-color-surface: #181b22;
  --omp-color-text: #eeeeee;
  --omp-color-muted: #9aa1ab;
  --omp-color-active: #3add83;
  --omp-color-important: #f5b700;
  --omp-color-button-text: #101115;
  --omp-radius-xs: 2px; /* ... и остальные 23 переменные */
}
```

## 6. Состояния и доступность

- Обязательные состояния экранов (UI Principles): loading (shimmer), empty, error, offline, restricted (Cloud без подписки).
- Кнопки/поля/чипы: текст центрирован по обеим осям; горизонтальный отступ ≥ радиуса закругления.
- Контраст плейсхолдеров и muted-текста проверить на #101115/#181b22; touch-target ≥ 40px (макет: кнопки 40–48px).
- Семантическая разметка: кнопки — `<button>`, поля — `<input>` с label; alt/aria для иконочных элементов.

## 7. Критерии приёмки

1. Один и тот же UI-код (apps/client) запускается в WebView на Android и iOS без форков шаблонов; различия — только в хостах/мостах.
2. grep по `src/components` не находит `style=` и inline-CSS; все стили — в `styles.css`.
3. Все дизайн-значения в styles.css — через `var(--omp-*)`; ни одного hex вне tokens.css.
4. Смена `--omp-color-active` в tokens.css меняет акцент на всех экранах и в обеих темах без правки классов.
5. Экраны и состояния соответствуют макетам Penpot (структурная сверка: имена слоёв, размеры, палитра).
6. Подключение к TorrServer: только по действию пользователя; предупреждение о доверии сети показано; креды не попадают в IndexedDB/логи (ADR-016/017, спека Security).
7. Гостевой вход работает; аккаунт (email/Telegram) — согласно уточнённым требованиям Accounts (до реализации — блокирующий вопрос).

## 8. Ограничения и риски

- Apps/android и apps/ios — скаффолды: хосты и мосты не реализованы; ТЗ не считает их существующими.
- Форма A (on-device TorrServer на Android) — только после spike engine (ADR-015); до этого — только сетевой режим.
- iOS: App Store 5.2.3 (embedded TorrServer) — вне v1.
- Accounts Billing — status proposed: модель Email/Telegram login не утверждена до отдельного решения; экраны «Вход» в макетах — дизайн-цель, контракты входа уточнить.
- Привязка токенов Penpot к фигурам через plugin-API 2.20.0 не работает (applyTo* — заглушки): макет хранит сырые цвета; токены — источник для tokens.css (сверка вручную по таблице 5.4).

## Связанные документы

- Спек дизайна: `docs/superpowers/specs/2026-12-08-tmdb-catalog-android-design.md`
- План/ledger: `docs/superpowers/plans/2026-12-08-tmdb-catalog-extension.md`, `.superpowers/sdd/2026-12-08-tmdb-catalog-android/progress.md`
- ТЗ соседних клиентов: `2026-12-09-tz-client-desktop.md`, `2026-12-09-tz-client-tv.md`