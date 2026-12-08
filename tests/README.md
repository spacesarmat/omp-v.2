# Tests

Стратегия тестирования:
- unit tests для доменной логики и модулей;
- contract tests для публичных API;
- integration tests для адаптеров и backend;
- architecture tests для forbidden imports и циклов;
- end-to-end tests для ключевых пользовательских сценариев;
- platform acceptance tests на реальных устройствах.

Не добавлять фиктивные тесты, которые всегда проходят и не проверяют поведение.
