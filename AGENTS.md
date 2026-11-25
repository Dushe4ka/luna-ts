# AGENTS.md

Luna — CLI-агент для кода на TypeScript (Bun). Перенос Python-версии
`Luna_pi` по спецификации `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`.

## Команды

- Установка: `bun install`
- Всё сразу: `bun run check` (tsc + biome + тесты)
- Тесты: `bun test`; один файл: `bun test packages/core/test/workspace.test.ts`
- Сборка бинарника: `bun run build` → `dist/luna`

## Структура

- `packages/protocol` — zod-схемы сообщений и событий хода (протокол v1), JSON Schema
- `packages/core` — ядро: `platform/` (пути, процессы), `store/` (журнал), `tools/`, `providers/`, `loop.ts`
- `apps/luna` — CLI

## Соглашения

- Дочерние процессы только через `packages/core/src/platform/process.ts`.
- Тесты не ходят в сеть: `FakeProvider` и подменённый `fetch`.
- Каждый `switch` по событиям заканчивается `assertNever`.
- Пути агента — только через `Workspace` (типы `AbsPath`/`RelPath`).
