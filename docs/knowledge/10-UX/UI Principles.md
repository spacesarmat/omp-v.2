---
type: ux-standard
status: proposed
tags: [ux, localization]
---

# UI/UX Principles

Единая дизайн-система адаптируется под TV, touch и desktop. Обязательны loading/empty/error/offline/restricted states, keyboard/screen-reader accessibility и focus management.

TV: remote-first navigation. Phone: touch-first. Desktop: mouse/keyboard.

Модульный UI подключается через extension points, а не прямое изменение глобального состояния.

Профили и семейный экран (ADR-020): переключение профиля доступно на всех платформах; семейный экран - read-only агрегат (только для взрослых профилей); «Продолжить как ...» - явное переключение с PIN для kids-профиля; kids-данные скрыты по умолчанию (`familyVisible=false`). QR-пейринг TV: TV показывает QR, телефон сканирует; на TV - фокус-навигация пультом для ручного URL и кода.

Русский и английский — основные языки; English fallback. Пользовательские переводы — импорт/экспорт без пересборки, если это разрешено платформой. Локализация UTF-8.
