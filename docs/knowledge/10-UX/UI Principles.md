---
type: ux-standard
status: proposed
tags: [ux, localization]
---

# UI/UX Principles

Единая дизайн-система адаптируется под TV, touch и desktop. Обязательны loading/empty/error/offline/restricted states, keyboard/screen-reader accessibility и focus management.

Splash-экран при запуске (ТЗ splash 2026-12-09): показывается до готовности первого интерактивного экрана. Слои: Android/iOS - нативный слой запуска (SplashScreen API / LaunchScreen) + shared in-UI splash; desktop и TV - только in-UI splash. Обязательные элементы: логотип, название «OMP», слоган, версия сборки, indeterminate-индикатор прогресса. Таймаут инициализации фазы 2 - 10 с, по истечении состояние ошибки с кнопкой «Повторить»; prefers-reduced-motion - мгновенное снятие без анимации. Никаких данных пользователя и сетевых запросов на splash (ADR-020). Реализация: apps/client (components/Splash.tsx, splash/phase.ts, styles .omp-splash*).

TV: remote-first navigation. Phone: touch-first. Desktop: mouse/keyboard.

Модульный UI подключается через extension points, а не прямое изменение глобального состояния.

Профили и семейный экран (ADR-020): переключение профиля доступно на всех платформах; семейный экран - read-only агрегат (только для взрослых профилей); «Продолжить как ...» - явное переключение; PIN запрашивается только если PIN настроен для kids-профиля (профиль без PIN переключается без запроса); kids-данные скрыты по умолчанию (`familyVisible=false`). QR-пейринг TV: TV показывает QR и userCode, телефон сканирует QR или вводит код на телефоне/десктопе (код не вводится на TV); на TV - фокус-навигация пультом для ручного URL.

Русский и английский — основные языки; English fallback. Пользовательские переводы — импорт/экспорт без пересборки, если это разрешено платформой. Локализация UTF-8.
