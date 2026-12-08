---
type: adr
id: ADR-003
status: approved
---

# ADR-003: TorrServer Local and Cloud

Локальный и облачный TorrServer — отдельные модели с `TorrServerLocalAdapter` и `TorrServerCloudAdapter`.

Local устанавливается отдельно на каждом устройстве, где это технически возможно, и работает независимо от подписки.

Cloud — отдельная серверная версия. Любой доступ, включая metadata и listing, требует активной подписки. Backend проверяет entitlement, клиентскому флагу доверять нельзя.
