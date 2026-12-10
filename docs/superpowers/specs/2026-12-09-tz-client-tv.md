---
type: spec
status: draft (ожидает подтверждения владельца)
date: 2026-12-09
tags: [tz, client, tv, tizen, webos, styling]
---

# ТЗ: OMP клиент — TV (Samsung Tizen 4+ / LG webOS 4+)

## 1. Назначение

Техническое задание на TV-клиент OMP: Web App (Preact из `apps/client`) на Tizen 4+ и webOS 4+. TorrServer на TV НЕ устанавливается — только сетевой экземпляр (ADR-015). TV показывает QR для пейринга с мобильным/десктопным клиентом (ADR-021).

Основание: `docs/knowledge/05-Platforms/Platform Strategy.md`, `TV Platforms.md`, ADR-015/016/017/018/021, `07-Integrations/TorrServer Integration.md`, Roadmap (security-гейты: TV-only poll secret). Дизайн-источник: Penpot-файл «OMP» (макеты — mobile-baseline; TV-адаптация описана в разделе 5).

## 2. Платформа и runtime

- Tizen 4+ / webOS 4+: Web App в браузерном движке ТВ; `apps/tv` (скаффолд).
- mDNS: недоступен напрямую из браузерного контекста — нативный DNSSD (Tizen) / Luna-SSDP (webOS) мост, если доступен на прошивке (spike); иначе — QR-пейринг, список URL из аккаунта (без секретов), ручной URL.
- User data: IndexedDB `omp-userdata` в WebView (ADR-016); секреты — только secure storage платформы/аккаунта.
- Ограничения: CPU/RAM ТВ; динамические расширения на TV ограничены (открытый вопрос Dashboard); фоновые процессы не предполагаются.
- Baseline: 1920×1080, safe zone 5% (10-foot UI); remote: стрелки, OK/Enter, Back, цветные кнопки (не использовать без необходимости).

## 3. Объём v1

1. **Каталог** — экраны/состояния (макеты Penpot) в TV-адаптации: фокус-навигация, крупная типографика, без hover.
2. **QR-пейринг (ADR-021)** — TV показывает QR с URL пейринга; mobile/desktop сканирует; QR НЕ содержит секретов; device token revocable; TV-only poll secret (security-гейт Roadmap: до реализации исходный план должен получить poll secret + TLS-only credentials + политика пересылки кредов на редиректах).
3. **Сетевой TorrServer**: подключение к LAN-экземпляру (список URL из аккаунта / ручной URL / mDNS-мост если spike успешен); Cloud — только при активной подписке (entitlement через Backend).
4. **Аккаунт**: Email + Telegram — на ТВ ввод через on-screen keyboard; предпочтительный путь: пейринг с уже авторизованным mobile (код/QR), чтобы не вводить пароль пультом.

Вне объёма v1: установка TorrServer на TV (запрещено ADR-015); on-device режимы; mDNS без нативного моста.

## 4. Экраны и потоки

| Экран | База (Penpot) | TV-адаптация |
|---|---|---|
| Каталог | «Каталог — Главная» | фокус-карточки (ring `--omp-color-active` 3px), ряды с прокруткой стрелками, индикатор прокрутки |
| Состояния | «Загрузка/Пусто/Ошибка» | shimmer + empty/error с фокусом на «Повторить» |
| Детали | «Материал — Детали» | one-screen: постер/метаданные слева, действия справа («Смотреть» в фокусе по умолчанию) |
| Фильтры | «Каталог — Фильтры» | full-screen панель (не sheet): секции столбцом, навигация стрелками, «Применить» в фокусе |
| Пейринг | — | новый экран: крупный QR + код подтверждения + таймер жизни кода |
| Подключение TorrServer | «TorrServer — Поиск» | список URL из аккаунта + ручной ввод (on-screen keyboard) + предупреждение о доверии сети |

Навигация remote: D-pad (влево/вправо — ряды, вверх/вниз — строки/секции, OK — выбор, Back — назад/закрытие); focus-ring виден всегда; hover-состояния запрещены (нет курсора); автовосстановление фокуса после возврата.

Безопасность: автоподключение запрещено; предупреждение о доверии сети при подключении к не-loopback экземпляру; креды — только secure storage; TLS-only; QR без секретов, токен revocable; poll secret TV-only.

## 5. Шаблоны и стили — схема упрощённого редактирования

### 5.1 Структура файлов

```
apps/client/src/
  styles/
    tokens.css          # ВСЕ дизайн-токены как CSS-переменные — единственный источник значений
    styles.css          # ВСЕ базовые классы; @import './tokens.css'
    themes/light.css    # опционально (для ТВ вероятно не нужна — тёмная тема дефолт)
    tv.css              # TV-специфика: focus-ring, 10-foot типографика, remote-навигация
  components/           # шаблоны: разметка + классы, НОЛЬ инлайн-стилей
```

### 5.2 Правила (те же 6, что в mobile/desktop-ТЗ — клиент самодостаточен)

1. Все CSS-стили — в `styles.css`/`tv.css`/`themes/*.css`; в шаблонах запрещены `style=`, CSS-in-JS, `<style>`-блоки.
2. `tokens.css` — единственное место дизайн-значений; имена 1:1 с токенами Penpot.
3. В styles.css — только `var(--omp-*)`; исключения с комментарием.
4. Темы — переопределение переменных через `html[data-theme]`; классы не меняются.
5. Классы: `.omp-<block>__<element>--<modifier>`; TV-модификаторы: `--tv`, `--focus`, `--large`.
6. Цепочка: Penpot → токен → переменная → класс.

### 5.3 TV-специфика схемы (моё решение, владелец может поправить)

- **10-foot типографика**: токены шрифтов mobile-baseline (9–20px) рассчитаны на телефон; на ТВ вводится масштабирующий коэффициент `--omp-tv-font-scale: 1.75` (значения в tv.css), размеры TV-классов — `calc(var(--omp-font-base) * var(--omp-tv-font-scale))`. Единственный источник (tokens.css) не дублируется; масштаб правится одной строкой.
- **Focus-ring**: `.omp-focusable:focus` / `[data-focused]` — outline `3px solid var(--omp-color-active)`, offset `2px`; единый класс-модификатор, все фокусируемые элементы получают его автоматически.
- **Hover запрещён**: hover-правила в tv.css переопределяются в no-op (media/attribute), чтобы mobile-классы не «протекали» на ТВ.
- **Safe zone**: padding 5% через переменную `--omp-tv-safe: 5%` (tv.css).
- **Производительность**: анимации только transform/opacity; shimmer — CSS-анимация без JS-таймеров.

### 5.4 Токены → CSS-переменные (30 шт.)

Состав и значения идентичны mobile-ТЗ (раздел 5.4): 7 color (bg #101115, surface #181b22, text #eeeeee, muted #9aa1ab, active #3add83, important #f5b700, buttonText #101115), 8 radius (2–20px), 6 spacing (4–20px), 7 font-size (9–20px), 2 weight (400/600). Именование: `--omp-color-bg`, `--omp-radius-chip`, `--omp-spacing-3`, `--omp-font-md`, `--omp-weight-semibold`. TV-дополнение (не токены Penpot, а производные): `--omp-tv-font-scale`, `--omp-tv-safe` — в tv.css с комментарием.

Сценарии правки: палитра — 1 строка tokens.css; размер шрифтов ТВ — 1 строка tv.css (`--omp-tv-font-scale`); вид компонента — его блок в styles.css/tv.css; тема — themes/.

## 6. Состояния и доступность

- loading (shimmer без JS-таймеров), empty, error, offline, restricted (Cloud без подписки), pairing: waiting/expired/error.
- Контраст на 10 футов: muted #9aa1ab на #101115 — проверить; для TV-типографики ≥ scale 1.75 минимальный кегль 15px equivalent.
- Focus-visible всегда; Back не теряет позицию в списке.
- On-screen keyboard: системная клавиатура платформы; ввод URL валидировать (http/https; локальные адреса разрешены только как LAN-кандидат — SSRF-валидация).

## 7. Критерии приёмки

1. UI запускается из apps/client в браузерах Tizen 4+/webOS 4+ без форков шаблонов; специфика — в tv.css.
2. grep по components: ноль `style=`/inline-CSS; все стили — в styles.css/tv.css.
3. Ни одного hex вне tokens.css/tv.css (производные TV-переменные — только scale/safe с комментарием).
4. Смена `--omp-tv-font-scale` меняет типографику всех TV-экранов; смена 1 цветовой переменной — весь UI.
5. QR-пейринг: QR не содержит секретов; токен revocable; poll secret TV-only (security-гейт закрыт до релиза); код пейринга живёт ограниченное время.
6. TorrServer: только сетевой режим; установка на TV отсутствует в UI; предупреждение о доверии сети показано; автоподключение отсутствует.
7. Навигация: полная D-pad-навигация без мыши; focus-ring виден; hover-состояния не срабатывают.
8. Нативный mDNS-мост (если spike успешен): обнаружение `_torrserver._tcp`, дедуп (host, port), без постоянного сканирования.

## 8. Ограничения и риски

- apps/tv — скаффолд; Web App runtime не реализован.
- Нативные mDNS-мосты Tizen/webOS — spike на реальных прошивках (открытый вопрос Platform Strategy); без моста — только QR/список URL/ручной URL.
- Динамические расширения на TV ограничены (открытый вопрос Dashboard).
- Security-гейты CodeRabbit (PR #8/#5): TV-only poll secret, TLS-only credentials, политика пересылки кредов на редиректах — блокируют релиз пейринга.
- Дизайн-макеты — mobile-baseline; TV-адаптация (full-screen фильтры, one-screen детали, боковая/верхняя навигация) — проектное решение этого ТЗ, требует визуального подтверждения владельцем и spike на firmware.
- Accounts Billing — proposed: контракты не утверждены.

## Связанные документы

- Спек дизайна: `docs/superpowers/specs/2026-12-08-tmdb-catalog-android-design.md`
- ТЗ соседних клиентов: `2026-12-09-tz-client-mobile.md`, `2026-12-09-tz-client-desktop.md`
- ADR-015/016/017/018/021; `07-Integrations/TorrServer Integration.md`; `05-Platforms/TV Platforms.md`