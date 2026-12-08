# Backend

Начальная архитектура — модульный монолит Go с доменными границами. Не выделять микросервисы заранее.

Домены-кандидаты: Account/Auth, Billing, Subscriptions/Entitlements, Gateway, Provisioning, Service Adapters, DHT coordination, Administration/Audit.

Физическая модель shared-инфраструктуры A/B/C не выбрана. Не принимать это решение без ADR и утверждения владельца.
