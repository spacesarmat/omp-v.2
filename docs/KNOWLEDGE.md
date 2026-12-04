# База знаний: Obsidian, ADR и граф кода

Практическое руководство к решению
[ADR-0001](adr/0001-knowledge-base-and-skills.md). Источник правды —
`docs/`, точка входа — [INDEX](INDEX.md).

## Obsidian поверх docs/

Копировать документы не нужно: Obsidian открывает саму папку `docs/`.

1. Obsidian → **Open folder as vault** → выберите `docs/`.
2. Пользуйтесь графом связей и поиском: относительные ссылки между
   документами уже работают.
3. Настройки vault складываются в `docs/.obsidian/`; каталог исключён из
   git и не мешает сборке.

Правила:

- не переносите документы без обновления ссылок — на них завязаны
  `README.md`, `AGENTS.md` и INDEX;
- не создавайте копии документов в vault: правка должна быть одна;
- новые документы добавляйте в [INDEX](INDEX.md).

## ADR: как фиксировать решения

ADR (Architecture Decision Record) объясняет **почему** выбрано решение.
Шаблон — [adr/0000-template.md](adr/0000-template.md).

1. Скопируйте шаблон в `docs/adr/NNNN-kratkoe-nazvanie.md`
   (`NNNN` — следующий номер).
2. Заполните контекст, варианты, решение и последствия.
3. Поставьте статус `предложено`, после согласования — `принято`.
4. Добавьте строку в раздел «Решения» в [INDEX](INDEX.md).

Если решение заменено, не удаляйте старый ADR: поставьте статус
`заменено ADR-NNNN` и сошлитесь на новый.

## Граф кода graphify

Граф связей по коду: функции, классы, файлы и сообщества. Строится
локально по AST, без LLM и без расхода токенов.

### Требования

- Python 3.12 и пакет `graphify`.
- Проверка: `python -m graphify --help`.
- На Windows исполняемый файл `graphify.exe` может быть сломан —
  используйте `python -m graphify`.

### Сборка и обновление

```bash
# полная сборка по коду (без LLM, документы пропускаются)
python -m graphify extract . --code-only

# кластеризация и отчёты по уже собранному graph.json
python -m graphify cluster-only . --no-label

# инкрементально после правок кода
python -m graphify update .
```

Результат — в `graphify-out/`:

| Файл | Что это |
| --- | --- |
| `graph.html` | интерактивный граф, открывается в браузере |
| `GRAPH_REPORT.md` | отчёт: хабы, связи, сообщества |
| `graph.json` | машинный граф для запросов |

`graphify-out/` не коммитится: это локальный кэш. Свежесть сверяйте по
строке `Built from commit` в `GRAPH_REPORT.md` и `git rev-parse HEAD`.

### Запросы

```bash
python -m graphify query "FeatureHost Navigator" --budget 800
python -m graphify explain "FeatureHost"
python -m graphify path "AppContainer" "CatalogRepository"
python -m graphify affected "CatalogRepository"
python -m graphify god-nodes
```

`query` ищет по именам узлов, поэтому формулируйте запрос английскими
идентификаторами из кода, а не фразой на русском. Для точного ответа о
символе используйте `explain`, для связи двух символов — `path`.

Если имя встречается в нескольких файлах, `explain` попросит уточнить:
используйте `path::symbol`, например
`python -m graphify explain "apps/ios/OMP/Core/Navigator.swift::Navigator"`.

Имена сообществ в текущей сборке заданы вручную. При пересборке без LLM
graphify оставит нейтральные `Community N` — на запросы это не влияет.

Порядок работы с незнакомым кодом:

1. Прочитать [INDEX](INDEX.md) и нужный документ.
2. Спросить граф: `query` или `explain`.
3. Открыть исходники по ссылкам из ответа.
4. После правок обновить граф: `update`.

## Проектные скиллы

Лежат в `.opencode/skills/` и коммитятся вместе с проектом:

| Скилл | Когда применять |
| --- | --- |
| `omp-module` | новый экран или фича на любой платформе |
| `omp-verify` | что и в каком порядке проверять перед сдачей |
| `omp-platform-ui` | токены, CSS для Chromium 53, границы слоёв |
| `omp-i18n` | новые строки, каталоги en/ru, плюрализация |

Глобальные скиллы (graphify, GSD, browser и другие) настраиваются в
окружении OpenCode и в репозиторий не входят.
