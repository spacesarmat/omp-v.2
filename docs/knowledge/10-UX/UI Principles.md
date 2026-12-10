---
type: ux-standard
status: proposed
tags: [ux, localization]
---

# UI/UX Principles

Единая дизайн-система адаптируется под TV, touch и desktop. Обязательны loading/empty/error/offline/restricted states, keyboard/screen-reader accessibility и focus management.

Splash-экран при запуске (ТЗ splash 2026-12-09): показывается до готовности первого интерактивного экрана. Слои: Android/iOS - нативный слой запуска (SplashScreen API / LaunchScreen) + shared in-UI splash; desktop и TV - только in-UI splash. Обязательные элементы: логотип, название «OMP», слоган, версия сборки, indeterminate-индикатор прогресса. Таймаут инициализации фазы 2 - 10 с, по истечении состояние ошибки с кнопкой «Повторить»; prefers-reduced-motion - мгновенное снятие без анимации. Никаких данных пользователя и сетевых запросов на splash (ADR-020). Реализация: apps/client (components/Splash.tsx, splash/phase.ts, styles .omp-splash*).

TV: remote-first navigation. Phone: touch-first. Desktop: mouse/keyboard.

## Навигация

Модель трёх платформ (решения 1-2 плана client-app-shell, 2026-12-10): mobile - нижний бар (bottom-bar) из пяти разделов (Каталог / Новинки / Моё / Пульт / Настройки) плюс плавающая кнопка «МОЁ» (FAB) для быстрого перехода в «Моё»; desktop - боковая панель (side-bar) шириной 220 px с клавиатурной навигацией (Tab/Shift+Tab, Enter/Space, Escape = назад); TV - верхний рельс (top-rail) с фокус-кольцом 3 px `--omp-color-active` на элементе, сфокусированном d-pad (стрелки влево/вправо с зацикливанием, Enter - переход, Escape - назад; на экране настроек стрелки вверх/вниз переключают язык ru/en; hover на TV запрещён). Порядок разделов едиен для всех платформ: `ROUTE_IDS` в apps/client/src/navigation/router.ts - единственный источник порядка nav-элементов; раскладка принадлежит CSS через селектор `[data-omp-platform]` (styles.css, desktop.css, tv.css).

Ввод описывается адаптером платформы (`PlatformAdapter.input`: touch / pointer-keyboard / d-pad; apps/client/src/platform/platform.ts). Фокус - чистая модель индекса (apps/client/src/navigation/focus.ts): компоненты применяют классы/data-атрибуты, DOM-фокус следует за активным пунктом при смене маршрута. Клавиши обрабатываются на window (фокус может находиться на <body>), d-pad-навигация исключительна: Enter на нав-элементе подавляет нативную активацию кнопки. Пока splash-оверлей примонтирован, Shell игнорирует все клавиши - нативная активация кнопки «Повторить» не подавляется. Компоненты: components/Shell.tsx, NavBar.tsx; экраны-заглушки Phase 3+ заменяются по своим ТЗ (каталог - отдельный workstream).

Модульный UI подключается через extension points, а не прямое изменение глобального состояния.

Профили и семейный экран (ADR-020): переключение профиля доступно на всех платформах; семейный экран - read-only агрегат (только для взрослых профилей); «Продолжить как ...» - явное переключение; PIN запрашивается только если PIN настроен для kids-профиля (профиль без PIN переключается без запроса); kids-данные скрыты по умолчанию (`familyVisible=false`). QR-пейринг TV: TV показывает QR и userCode, телефон сканирует QR или вводит код на телефоне/десктопе (код не вводится на TV); на TV - фокус-навигация пультом для ручного URL.

Русский и английский — основные языки; English fallback. Пользовательские переводы — импорт/экспорт без пересборки, если это разрешено платформой. Локализация UTF-8.

## Настройки и локализация

Язык приложения (ru/en) хранится в settings-store с внедрённым хранилищем (apps/client/src/settings/settings.ts): ядро чистое (тестируется без DOM), браузерная обёртка использует localStorage под версионированным ключом `omp.settings.v1`; повреждённое/недоступное хранилище деградирует до памяти без падения UI. Переводы — каталоги ru/en с паритетом ключей (проверяется тестом) и English fallback (apps/client/src/i18n/catalog.ts, i18n.ts); ключи — ASCII dot-notation, значения — единственная локализуемая текст-строка; интерполяции в v1 нет. Смена языка в Настройках мгновенно перерисовывает все метки (App пересоздаёт translator по подписке на store). Источники строк для skeleton-экранов и nav: каталог `nav.*`, `fab.mine`, `screen.stub`, `settings.language*`.
