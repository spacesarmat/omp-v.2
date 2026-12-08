---
type: domain
status: proposed
tags: [backend, auth, billing]
---

# Accounts, Billing and Entitlements

Планируются Email и Telegram login с возможностью связать способы входа с одной учётной записью.

Backend — источник истины для entitlement. Клиентские флаги не предоставляют доступ.

Рассматриваются YooMoney и криптовалютные платежи. До реализации обязательны юридическая проверка, анализ требований, возвратов, KYC/AML applicability и защита payment callbacks.

Платёжные провайдеры подключаются через adapters, не встраиваются в доменную логику подписок.
