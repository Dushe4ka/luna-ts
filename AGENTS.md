# AGENTS.md

Luna — CLI-агент для кода на TypeScript (Bun). Перенос Python-версии
`Luna_pi` по спецификации `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`.

## Команды

- Установка: `bun install`
- Всё сразу: `bun run check` (tsc + biome + тесты)
- Тесты: `bun test`; один файл: `bun test packages/core/test/workspace.test.ts`
- Сборка бинарника: `bun run build` → `dist/luna`

## Структура

- `packages/protocol` — zod-схемы сообщений и событий хода (протокол v1); JSON Schema — `schema/` в корне репозитория (не в `packages/protocol`), генерация `bun run gen:schema`
- `packages/core` — ядро: `platform/` (пути, процессы), `store/` (журнал), `tools/`, `loop.ts`
  - `providers/` — адаптеры (`anthropic`, `openai-chat`, `openai-responses`, `google`, `gigachat`), реестр пресетов `registry.ts`, `rategate.ts`, общий транспорт (`sse`, `retry`, `guard`)
  - `models/` — каталог моделей `catalog.ts` + `models.toml` (окна, цены; `lookup`, `cost`)
  - `roles.ts` — модели по ролям (`ModelRoles`)
- `apps/luna` — CLI (`luna run`); `src/config/*` — слоистый конфиг (`config.ts`), ключи (`credentials.ts`), провайдеры приложения (`providers.ts`: `buildProvider`, `mergeProviders`, `keyHint`), роли, запись `config.toml` без потери комментариев
- `scripts/` — `gen-schema.ts`, `python/` (экспорт эталонных данных из Python-версии)

## Соглашения

- Модели и пресеты провайдеров — только в `registry.ts` / `models.toml`, никогда в логике агента.
- Ключ API не попадает в ошибки, логи и `process.env` дочерних процессов; реальные `~/.config/luna/*` тесты не читают (`XDG_CONFIG_HOME` во временный каталог).
- Дочерние процессы только через `packages/core/src/platform/process.ts`.
- Тесты не ходят в сеть: `FakeProvider` и подменённый `fetch`.
- Каждый `switch` по событиям заканчивается `assertNever`.
- Пути агента — только через `Workspace` (типы `AbsPath`/`RelPath`); `\` в них — разделитель на любой ОС.
- `packages/protocol/test/fixtures/python-wire.json` генерируется Python-экспортёром и исключён из biome.
