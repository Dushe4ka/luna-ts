# Luna TS — фаза 0–1: фундамент. План реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Новый репозиторий `luna-ts` на Bun + TypeScript, в котором работает
`luna run --json "…"`: агент со своим циклом, файловыми инструментами,
`execute`, журналом сессий в SQLite и адаптером OpenAI-совместимых API.
Протокол событий совместим с Python-версией.

**Architecture:** Bun-монорепо: `@luna/protocol` (zod-схемы сообщений и
событий хода, общие для сервера и всех клиентов), `@luna/core` (ядро:
пути, процессы, журнал, инструменты, провайдеры, цикл), `apps/luna` (CLI).
Python-репозиторий `Luna_pi` — спецификация поведения: перед каждой
задачей читать указанный Python-модуль и его тесты.

**Tech Stack:** Bun 1.4.2, TypeScript (strict), zod 4, Biome, `bun:sqlite`,
`bun test`, smol-toml.

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`

## Global Constraints

- Рантайм: Bun **1.4.2** ровно (`.bun-version`, `packageManager: "bun@1.4.2"`).
- Зависимости ставятся с `--exact`; версии фиксирует `bun.lock`.
- TypeScript: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `noImplicitOverride`.
- Тесты не ходят в сеть. Провайдеры тестируются через подменённый `fetch`; цикл — через `FakeProvider`.
- Никаких автоматических циклов запросов к живым LLM. Единственная живая проверка фазы — один ручной запрос пользователя (задача 13).
- Все дочерние процессы — только через `packages/core/src/platform/process.ts` (`stdin` закрыт, UTF-8, скрытое окно). Тест-страж из задачи 5 следит за этим.
- Имена полей на проводе и в журнале — как в протоколе v1 (`snake_case`: `call_id`, `stop_reason`, `media_type`…). Внутренние TS-поля — `camelCase`.
- Файлы читаются и пишутся в UTF-8; переводы строк и BOM пользователя сохраняются.
- Каталог настроек тот же, что у Python-версии: `XDG_CONFIG_HOME/luna` → `%APPDATA%\luna` → `~/.config/luna`; журнал — новый файл `luna.db`.
- Документация и комментарии для пользователя — на русском; код, идентификаторы и сообщения об ошибках для модели — на английском.
- Каждый коммит заканчивается строкой `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Python-репозиторий: `/Users/pavelgolubinec/Desktop/MyProjects/Обучение/Luna_pi` (дальше `$PY`). Новый: `/Users/pavelgolubinec/Desktop/MyProjects/Обучение/luna-ts` (дальше `$TS`).

## Review Focus

1. **Кириллица в путях и выводе** (рабочий каталог пользователя — `…/Обучение/…`): `Workspace` и `runCommand` должны работать в каталоге с не-ASCII именем — тесты в задачах 4 и 5.
2. **CRLF и BOM** в файлах пользователя при `write_file`/`edit_file` на любой ОС — тесты в задаче 9.
3. **`$&`, `$1`, `$$` в `new_string`**: в JS `String.replace` подставляет их как шаблоны — правка должна вставить текст буквально (задача 9).
4. **Внук процесса держит pipe или ждёт stdin** (`sleep 30 &`, `cat`): `runCommand` возвращается быстро, не висит — задача 5 (+ Job Objects на Windows, задача 14).
5. **Отмена посреди хода**: журнал остаётся согласованным, следующий ход работает, висящие tool calls закрыты результатами «cancelled» — задачи 6 и 11.

---

### Task 1: Репозиторий, инструменты, CI

**Files:**
- Create: `$TS/package.json`, `$TS/.bun-version`, `$TS/tsconfig.json`, `$TS/biome.json`, `$TS/.gitignore`, `$TS/AGENTS.md`, `$TS/README.md`
- Create: `$TS/.github/workflows/ci.yml`
- Create: `$TS/packages/protocol/package.json`, `$TS/packages/protocol/src/index.ts`, `$TS/packages/protocol/test/smoke.test.ts`
- Copy: `$PY/docs/protocol.md` → `$TS/docs/protocol.md`; spec и этот план → `$TS/docs/superpowers/{specs,plans}/`

**Interfaces:**
- Produces: `PROTOCOL_VERSION = 1` из `@luna/protocol`; скрипты `bun run typecheck | lint | check | build`.

- [ ] **Step 1: Установить Bun 1.4.2**

```bash
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.2"
exec $SHELL -l
bun --version
```
Expected: `1.4.2`

- [ ] **Step 2: Создать репозиторий и корневые файлы**

```bash
mkdir -p "/Users/pavelgolubinec/Desktop/MyProjects/Обучение/luna-ts" && cd "$_"
git init -b main
echo "1.4.2" > .bun-version
mkdir -p docs/superpowers/specs docs/superpowers/plans packages/protocol/src packages/protocol/test .github/workflows
PY="/Users/pavelgolubinec/Desktop/MyProjects/Обучение/Luna_pi"
cp "$PY/docs/protocol.md" docs/protocol.md
cp "$PY/docs/superpowers/specs/2026-11-24-luna-ts-port-design.md" docs/superpowers/specs/
cp "$PY/docs/superpowers/plans/2026-11-24-luna-ts-phase1-foundation.md" docs/superpowers/plans/
```

`package.json`:
```json
{
  "name": "luna-ts",
  "private": true,
  "type": "module",
  "packageManager": "bun@1.4.2",
  "workspaces": ["packages/*", "apps/*"],
  "scripts": {
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "lint": "biome check .",
    "format": "biome check --write .",
    "test": "bun test",
    "check": "bun run typecheck && bun run lint && bun test",
    "build": "bun build apps/luna/src/cli.ts --compile --outfile dist/luna"
  }
}
```

`tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "Preserve",
    "moduleResolution": "bundler",
    "lib": ["ESNext"],
    "types": ["bun"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "resolveJsonModule": true,
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "skipLibCheck": true
  },
  "include": ["packages/*/src", "packages/*/test", "apps/*/src", "apps/*/test", "scripts"]
}
```

`.gitignore`:
```
node_modules/
dist/
*.db
*.db-wal
*.db-shm
.luna/
```

`AGENTS.md`:
```markdown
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
```

`README.md`:
```markdown
# Luna (TypeScript)

CLI-агент для кода. Идёт перенос с Python-версии, см. `docs/superpowers/specs/`.

    bun install
    bun run check
```

- [ ] **Step 3: Поставить инструменты и настроить Biome**

```bash
bun add -d --exact typescript @types/bun @biomejs/biome
bunx biome init
```
Заменить созданный `biome.json` на этот (поле `$schema` оставить то, что сгенерировал `biome init`):
```json
{
  "formatter": { "indentStyle": "space", "indentWidth": 2, "lineWidth": 100 },
  "linter": { "enabled": true, "rules": { "recommended": true } },
  "javascript": { "formatter": { "quoteStyle": "double", "semicolons": "always" } },
  "files": { "includes": ["**", "!**/node_modules", "!**/dist", "!**/schema/*.json"] }
}
```
Run: `bunx biome check .` — если Biome ругается на схему конфига, выполнить `bunx biome migrate --write` и повторить.

- [ ] **Step 4: Пакет `@luna/protocol` и падающий smoke-тест**

`packages/protocol/package.json`:
```json
{
  "name": "@luna/protocol",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" }
}
```

`packages/protocol/test/smoke.test.ts`:
```ts
import { expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@luna/protocol";

test("protocol version is 1", () => {
  expect(PROTOCOL_VERSION).toBe(1);
});
```

Run: `bun install && bun test`
Expected: FAIL — `PROTOCOL_VERSION` не экспортирован.

- [ ] **Step 5: Минимальная реализация**

`packages/protocol/src/index.ts`:
```ts
/** Версия проводного протокола (docs/protocol.md). */
export const PROTOCOL_VERSION = 1;
```

Run: `bun run check`
Expected: typecheck OK, biome OK, `1 pass`.

- [ ] **Step 6: CI на трёх ОС**

`.github/workflows/ci.yml`:
```yaml
name: ci
on:
  push:
    branches: [main]
  pull_request:
jobs:
  test:
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, macos-latest, windows-latest]
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: .bun-version
      - run: bun install --frozen-lockfile
      - run: bun run typecheck
      - run: bun run lint
      - run: bun test
      - run: bun run build
        if: hashFiles('apps/luna/src/cli.ts') != ''
```

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "chore: bootstrap luna-ts monorepo (bun, tsc strict, biome, CI)" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
Remote на GitHub **не создавать**: это делает пользователь после подтверждения (см. конец плана).

---

### Task 2: `@luna/protocol` — блоки, сообщения, usage

Python-источник: `$PY/packages/luna-core/src/luna_core/messages.py`, `usage.py`.

**Files:**
- Create: `packages/protocol/src/messages.ts`, `packages/protocol/src/usage.ts`, `packages/protocol/src/util.ts`
- Modify: `packages/protocol/src/index.ts`
- Test: `packages/protocol/test/messages.test.ts`

**Interfaces:**
- Produces (типы = `z.output` схем, имена совпадают со схемами):
  - `TextBlock {type:"text", text}`, `ThinkingBlock {type:"thinking", text, signature: string|null, provider: string|null}`, `ImageBlock {type:"image", media_type, data}`, `ToolCallBlock {type:"tool_call", id, name, args: Record<string,unknown>, extra: Record<string,unknown>}`, `ResultPart = TextBlock|ImageBlock`, `ToolResultBlock {type:"tool_result", call_id, content: ResultPart[], is_error, name}`, `Block`, `Role`, `Message {v:1, role, content: Block[]}`
  - функции `text(t): TextBlock`, `userMessage(text, images?): Message`, `assistantMessage(blocks): Message`, `toolResultsMessage(results): Message`, `messageText(m): string`, `toolCalls(m): ToolCallBlock[]`, `resultText(r): string`
  - `Usage {input, output, cache_read, cache_write, reasoning}`, `emptyUsage()`, `addUsage(a, b)`, `totalTokens(u)`
  - `JsonObject` (zod-схема `Record<string, unknown>`), `assertNever(x: never, what?: string): never`

- [ ] **Step 1: Поставить zod и написать падающие тесты**

```bash
cd packages/protocol && bun add --exact zod && cd ../..
```

`packages/protocol/test/messages.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import {
  Message,
  Usage,
  addUsage,
  assistantMessage,
  emptyUsage,
  messageText,
  toolCalls,
  toolResultsMessage,
  totalTokens,
  userMessage,
} from "@luna/protocol";

describe("messages", () => {
  test("user message with text and image", () => {
    const m = userMessage("hi", [{ type: "image", media_type: "image/png", data: "AAA=" }]);
    expect(m).toEqual({
      v: 1,
      role: "user",
      content: [
        { type: "text", text: "hi" },
        { type: "image", media_type: "image/png", data: "AAA=" },
      ],
    });
  });

  test("empty text adds no text block", () => {
    expect(userMessage("").content).toEqual([]);
  });

  test("parse fills defaults of a minimal Python-shaped dict", () => {
    const m = Message.parse({
      role: "assistant",
      content: [
        { type: "thinking", text: "t" },
        { type: "tool_call", id: "c1", name: "ls", args: {} },
      ],
    });
    expect(m.v).toBe(1);
    expect(m.content[0]).toEqual({ type: "thinking", text: "t", signature: null, provider: null });
    expect(m.content[1]).toEqual({ type: "tool_call", id: "c1", name: "ls", args: {}, extra: {} });
  });

  test("unknown block type is rejected", () => {
    expect(() => Message.parse({ role: "user", content: [{ type: "audio" }] })).toThrow();
  });

  test("helpers read text and tool calls", () => {
    const m = assistantMessage([
      { type: "text", text: "a" },
      { type: "tool_call", id: "c1", name: "ls", args: { path: "." }, extra: {} },
      { type: "text", text: "b" },
    ]);
    expect(messageText(m)).toBe("ab");
    expect(toolCalls(m).map((c) => c.id)).toEqual(["c1"]);
  });

  test("tool results message", () => {
    const m = toolResultsMessage([
      { type: "tool_result", call_id: "c1", content: [{ type: "text", text: "x" }], is_error: false, name: "ls" },
    ]);
    expect(m.role).toBe("tool");
  });
});

describe("usage", () => {
  test("defaults and unknown keys", () => {
    expect(Usage.parse({ input: 3, extra_field: 9 })).toEqual({
      input: 3,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
    });
  });

  test("add and total", () => {
    const a = { ...emptyUsage(), input: 10, output: 5 };
    const sum = addUsage(a, { ...emptyUsage(), input: 1, cache_read: 1 });
    expect(sum).toEqual({ input: 11, output: 5, cache_read: 1, cache_write: 0, reasoning: 0 });
    expect(totalTokens(sum)).toBe(16);
  });
});
```

Run: `bun test packages/protocol`
Expected: FAIL — экспортов нет.

- [ ] **Step 2: Реализация**

`packages/protocol/src/util.ts`:
```ts
import { z } from "zod";

/** JSON-объект с произвольными значениями (аргументы инструментов, extra). */
export const JsonObject = z.record(z.string(), z.unknown());

/** Делает `switch` исчерпывающим: новый вариант union без обработки не компилируется. */
export function assertNever(value: never, what = "value"): never {
  throw new Error(`unhandled ${what}: ${JSON.stringify(value)}`);
}
```

`packages/protocol/src/messages.ts`:
```ts
import { z } from "zod";
import { JsonObject } from "./util.ts";

/** Повышается при несовместимом изменении JSON-формы сообщений. */
export const MESSAGE_SCHEMA_VERSION = 1;

export const TextBlock = z.object({ type: z.literal("text"), text: z.string() });
export const ThinkingBlock = z.object({
  type: z.literal("thinking"),
  text: z.string(),
  signature: z.string().nullable().default(null),
  provider: z.string().nullable().default(null),
});
export const ImageBlock = z.object({
  type: z.literal("image"),
  media_type: z.string(),
  data: z.string(),
});
export const ToolCallBlock = z.object({
  type: z.literal("tool_call"),
  id: z.string(),
  name: z.string(),
  args: JsonObject,
  extra: JsonObject.default({}),
});
export const ResultPart = z.discriminatedUnion("type", [TextBlock, ImageBlock]);
export const ToolResultBlock = z.object({
  type: z.literal("tool_result"),
  call_id: z.string(),
  content: z.array(ResultPart),
  is_error: z.boolean().default(false),
  name: z.string().default(""),
});
export const Block = z.discriminatedUnion("type", [
  TextBlock,
  ThinkingBlock,
  ImageBlock,
  ToolCallBlock,
  ToolResultBlock,
]);
export const Role = z.enum(["user", "assistant", "tool"]);
export const Message = z.object({
  v: z.literal(MESSAGE_SCHEMA_VERSION).default(MESSAGE_SCHEMA_VERSION),
  role: Role,
  content: z.array(Block),
});

export type TextBlock = z.output<typeof TextBlock>;
export type ThinkingBlock = z.output<typeof ThinkingBlock>;
export type ImageBlock = z.output<typeof ImageBlock>;
export type ToolCallBlock = z.output<typeof ToolCallBlock>;
export type ResultPart = z.output<typeof ResultPart>;
export type ToolResultBlock = z.output<typeof ToolResultBlock>;
export type Block = z.output<typeof Block>;
export type Role = z.output<typeof Role>;
export type Message = z.output<typeof Message>;

export const text = (value: string): TextBlock => ({ type: "text", text: value });

export function userMessage(value: string, images: readonly ImageBlock[] = []): Message {
  const content: Block[] = value ? [text(value)] : [];
  content.push(...images);
  return { v: MESSAGE_SCHEMA_VERSION, role: "user", content };
}

export function assistantMessage(blocks: readonly Block[]): Message {
  return { v: MESSAGE_SCHEMA_VERSION, role: "assistant", content: [...blocks] };
}

export function toolResultsMessage(results: readonly ToolResultBlock[]): Message {
  return { v: MESSAGE_SCHEMA_VERSION, role: "tool", content: [...results] };
}

/** Текст сообщения без reasoning. */
export function messageText(message: Message): string {
  return message.content
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function toolCalls(message: Message): ToolCallBlock[] {
  return message.content.filter((b): b is ToolCallBlock => b.type === "tool_call");
}

export function resultText(result: ToolResultBlock): string {
  return result.content
    .filter((p): p is TextBlock => p.type === "text")
    .map((p) => p.text)
    .join("");
}
```

`packages/protocol/src/usage.ts`:
```ts
import { z } from "zod";

const count = z.number().int().nonnegative().default(0);

/**
 * Токены запроса, хода или сессии. `input` — весь промпт вместе с кэшем;
 * `cache_read`/`cache_write` — его части из кэша провайдера; `reasoning` — часть `output`.
 */
export const Usage = z.object({
  input: count,
  output: count,
  cache_read: count,
  cache_write: count,
  reasoning: count,
});
export type Usage = z.output<typeof Usage>;

export const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
});

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    reasoning: a.reasoning + b.reasoning,
  };
}

export const totalTokens = (u: Usage): number => u.input + u.output;
```

`packages/protocol/src/index.ts`:
```ts
/** Версия проводного протокола (docs/protocol.md). */
export const PROTOCOL_VERSION = 1;

export * from "./messages.ts";
export * from "./usage.ts";
export * from "./util.ts";
```

- [ ] **Step 3: Проверка**

Run: `bun run check`
Expected: все тесты PASS, typecheck и biome чистые.

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(protocol): message blocks, messages and usage as zod schemas" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: `@luna/protocol` — события хода, JSON Schema, совместимость с Python

Python-источник: `events.py` (`to_wire`), `protocol.py`, раздел «Event catalogue» в `docs/protocol.md`.

**Files:**
- Create: `packages/protocol/src/events.ts`, `packages/protocol/src/schema.ts`, `scripts/gen-schema.ts`, `scripts/python/export_wire_fixtures.py`, `schema/events.schema.json` (генерируется)
- Create: `packages/protocol/test/fixtures/python-wire.json` (генерируется Python-скриптом)
- Modify: `packages/protocol/src/index.ts`, `package.json` (скрипт `gen:schema`)
- Test: `packages/protocol/test/events.test.ts`

**Interfaces:**
- Consumes: `Usage`, `JsonObject` (задача 2).
- Produces: схема и тип `TurnEvent` (union по полю `event`), отдельные схемы `TurnStarted`, `TextDeltaEvent`, `ThinkingDeltaEvent`, `ToolStarted`, `ToolFinished`, `ApprovalNeeded`, `Todos`, `NoticeEvent`, `UsageDelta`, `CompactedEvent`, `BackgroundDone`, `ReloadRequested`, `TurnDone`, `ErrorEvent`, `CancelledEvent`; `ApprovalRequest`; `NOTICE_LEVELS`, `NoticeLevel`; `EVENT_NAMES: readonly string[]`; `EventName`; `parseEvent(raw: unknown): TurnEvent | null`; `ProtocolError`; `buildEventSchema(): Record<string, unknown>`.

- [ ] **Step 1: Выгрузить эталонные события из Python**

`scripts/python/export_wire_fixtures.py`:
```python
"""Печатает события хода и сообщения Python-ядра в JSON (эталон совместимости)."""

import json

from luna_core import events as e
from luna_core.messages import Message, Text, Thinking, ToolCall, ToolResult, message_to_dict
from luna_core.usage import Usage

usage = Usage(input=10, output=5, cache_read=2)
request = e.ApprovalRequest(
    "c2", "execute", {"command": "ls"}, "ls", "execute:ls *", ("execute:ls *",)
)
events = [
    e.TurnStarted("t1"),
    e.TextDelta("hi"),
    e.ThinkingDelta("hm"),
    e.ToolStarted("c1", "read_file", {"file_path": "a.py"}, "a.py"),
    e.ToolFinished("c1", "read_file", True, "a.py 1-3", 0.25),
    e.NeedsApproval(request),
    e.TodosUpdated([{"content": "x", "status": "pending"}]),
    e.Notice("warn", "careful"),
    e.UsageUpdate(usage),
    e.Compacted("summary", 4),
    e.BackgroundDone("h1", True, "done"),
    e.ReloadRequested(),
    e.TurnDone(usage, 0.0012, "end"),
    e.TurnError("boom", "server"),
    e.Cancelled(),
]
messages = [
    Message.user("привет"),
    Message.assistant(
        [
            Thinking("t", "sig", "anthropic"),
            Text("ok"),
            ToolCall("c1", "read_file", {"file_path": "a.py"}),
        ]
    ),
    Message.tool_results([ToolResult("c1", (Text("1\tx"),), False, "read_file")]),
]
print(
    json.dumps(
        {
            "events": [e.to_wire(x) for x in events],
            "messages": [message_to_dict(m) for m in messages],
        },
        ensure_ascii=False,
        indent=2,
    )
)
```

```bash
mkdir -p packages/protocol/test/fixtures
uv run --project "$PY" python scripts/python/export_wire_fixtures.py \
  > packages/protocol/test/fixtures/python-wire.json
head -5 packages/protocol/test/fixtures/python-wire.json
```
Expected: JSON с ключами `events` (15 штук) и `messages`.

- [ ] **Step 2: Падающие тесты**

`packages/protocol/test/events.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EVENT_NAMES,
  Message,
  ProtocolError,
  type TurnEvent,
  assertNever,
  buildEventSchema,
  parseEvent,
} from "@luna/protocol";

const root = join(import.meta.dir, "../../..");
const fixtures = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures/python-wire.json"), "utf8"),
) as { events: unknown[]; messages: unknown[] };

describe("python compatibility", () => {
  test("every Python wire event parses unchanged", () => {
    expect(fixtures.events).toHaveLength(15);
    for (const raw of fixtures.events) {
      expect(parseEvent(raw)).toEqual(raw as TurnEvent);
    }
  });

  test("every Python message parses unchanged", () => {
    for (const raw of fixtures.messages) {
      expect(Message.parse(raw)).toEqual(raw as Message);
    }
  });

  test("the fixture covers every event name", () => {
    const names = fixtures.events.map((e) => (e as { event: string }).event).sort();
    expect(names).toEqual([...EVENT_NAMES].sort());
  });
});

describe("parseEvent", () => {
  test("unknown event names are ignored (null), per protocol versioning", () => {
    expect(parseEvent({ event: "from_the_future", x: 1 })).toBeNull();
  });

  test("a known event with a bad field throws ProtocolError", () => {
    expect(() => parseEvent({ event: "text_delta", text: 5 })).toThrow(ProtocolError);
  });

  test("not an object throws", () => {
    expect(() => parseEvent("text_delta")).toThrow(ProtocolError);
  });

  test("unknown extra fields are kept", () => {
    expect(parseEvent({ event: "cancelled", reason: "x" })).toEqual({
      event: "cancelled",
      reason: "x",
    } as unknown as TurnEvent);
  });

  test("notice level is validated", () => {
    expect(() => parseEvent({ event: "notice", level: "loud", text: "x" })).toThrow(ProtocolError);
  });
});

describe("schema and docs", () => {
  test("schema/events.schema.json is up to date (run: bun run gen:schema)", () => {
    const onDisk = readFileSync(join(root, "schema/events.schema.json"), "utf8");
    expect(onDisk).toBe(`${JSON.stringify(buildEventSchema(), null, 2)}\n`);
  });

  test("docs/protocol.md lists exactly the events of the schema", () => {
    const doc = readFileSync(join(root, "docs/protocol.md"), "utf8");
    const section = doc.split("## Event catalogue")[1]?.split(/\n## /)[0] ?? "";
    const documented = [...section.matchAll(/^### `([a-z_]+)`$/gm)].map((m) => m[1]).sort();
    expect(documented).toEqual([...EVENT_NAMES].sort());
  });
});

// Проверка на уровне типов: если в TurnEvent появится новое событие,
// этот switch перестанет компилироваться (bun run typecheck).
export function describeEvent(e: TurnEvent): string {
  switch (e.event) {
    case "turn_started":
    case "text_delta":
    case "thinking_delta":
    case "tool_started":
    case "tool_finished":
    case "approval_needed":
    case "todos":
    case "notice":
    case "usage_delta":
    case "compacted":
    case "background_done":
    case "reload_requested":
    case "turn_done":
    case "error":
    case "cancelled":
      return e.event;
    default:
      return assertNever(e, "event");
  }
}
```

Run: `bun test packages/protocol`
Expected: FAIL — `parseEvent` и прочее не экспортированы.

- [ ] **Step 3: Реализация событий**

`packages/protocol/src/events.ts`:
```ts
import { z } from "zod";
import { Usage } from "./usage.ts";
import { JsonObject } from "./util.ts";

export const NOTICE_LEVELS = ["dim", "info", "ok", "warn", "error"] as const;
export type NoticeLevel = (typeof NOTICE_LEVELS)[number];

/** Событие на проводе: объект с полем `event`; лишние поля допускаются (additive changes). */
function wireEvent<N extends string, S extends z.ZodRawShape>(name: N, shape: S) {
  return z.looseObject({ event: z.literal(name), ...shape });
}

export const ApprovalRequest = z.looseObject({
  call_id: z.string(),
  name: z.string(),
  args: JsonObject,
  description: z.string().default(""),
  suggested_rule: z.string().default(""),
  suggested_rules: z.array(z.string()).optional(),
});
export type ApprovalRequest = z.output<typeof ApprovalRequest>;

export const TurnStarted = wireEvent("turn_started", { turn_id: z.string() });
export const TextDeltaEvent = wireEvent("text_delta", { text: z.string() });
export const ThinkingDeltaEvent = wireEvent("thinking_delta", { text: z.string() });
export const ToolStarted = wireEvent("tool_started", {
  call_id: z.string(),
  name: z.string(),
  args: JsonObject,
  args_preview: z.string(),
});
export const ToolFinished = wireEvent("tool_finished", {
  call_id: z.string(),
  name: z.string(),
  ok: z.boolean(),
  detail: z.string(),
  duration: z.number(),
});
export const ApprovalNeeded = wireEvent("approval_needed", {
  value: z.looseObject({ action_requests: z.array(ApprovalRequest) }),
});
export const Todos = wireEvent("todos", { todos: z.array(JsonObject) });
export const NoticeEvent = wireEvent("notice", { level: z.enum(NOTICE_LEVELS), text: z.string() });
export const UsageDelta = wireEvent("usage_delta", { usage: Usage });
export const CompactedEvent = wireEvent("compacted", {
  summary: z.string(),
  removed: z.number().int(),
});
export const BackgroundDone = wireEvent("background_done", {
  handle: z.string(),
  ok: z.boolean(),
  summary: z.string(),
});
export const ReloadRequested = wireEvent("reload_requested", {});
export const TurnDone = wireEvent("turn_done", {
  usage: Usage,
  cost: z.number().nullable(),
  stop_reason: z.string(),
});
export const ErrorEvent = wireEvent("error", { message: z.string(), kind: z.string() });
export const CancelledEvent = wireEvent("cancelled", {});

export const TurnEvent = z.discriminatedUnion("event", [
  TurnStarted,
  TextDeltaEvent,
  ThinkingDeltaEvent,
  ToolStarted,
  ToolFinished,
  ApprovalNeeded,
  Todos,
  NoticeEvent,
  UsageDelta,
  CompactedEvent,
  BackgroundDone,
  ReloadRequested,
  TurnDone,
  ErrorEvent,
  CancelledEvent,
]);
export type TurnEvent = z.output<typeof TurnEvent>;
export type EventName = TurnEvent["event"];

export const EVENT_NAMES: readonly EventName[] = TurnEvent.options.map(
  (option) => option.shape.event.value,
);
const KNOWN = new Set<string>(EVENT_NAMES);

export class ProtocolError extends Error {
  override name = "ProtocolError";
}

/**
 * Разбирает событие с провода. Неизвестное имя события — `null` (клиент
 * обязан игнорировать события новее себя); известное, но кривое — `ProtocolError`.
 */
export function parseEvent(raw: unknown): TurnEvent | null {
  if (typeof raw !== "object" || raw === null) {
    throw new ProtocolError("a wire event is an object with a string 'event' field");
  }
  const name = (raw as { event?: unknown }).event;
  if (typeof name !== "string") {
    throw new ProtocolError("a wire event is an object with a string 'event' field");
  }
  if (!KNOWN.has(name)) return null;
  const parsed = TurnEvent.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(`${name}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
```

`packages/protocol/src/schema.ts`:
```ts
import { z } from "zod";
import { TurnEvent } from "./events.ts";
import { PROTOCOL_VERSION } from "./version.ts";

/** JSON Schema одного события хода — генерируется из zod, руками не правится. */
export function buildEventSchema(): Record<string, unknown> {
  const { $schema: _drop, ...body } = z.toJSONSchema(TurnEvent, { io: "output" }) as Record<
    string,
    unknown
  >;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://github.com/Dushe4ka/luna-ts/schema/events.schema.json",
    title: `Luna turn event (protocol ${PROTOCOL_VERSION})`,
    ...body,
  };
}
```

Создать `packages/protocol/src/version.ts` и перенести константу туда (чтобы `schema.ts` не импортировал `index.ts` по кругу):
```ts
/** Версия проводного протокола (docs/protocol.md). */
export const PROTOCOL_VERSION = 1;
```

`packages/protocol/src/index.ts`:
```ts
export * from "./events.ts";
export * from "./messages.ts";
export * from "./schema.ts";
export * from "./usage.ts";
export * from "./util.ts";
export * from "./version.ts";
```

`scripts/gen-schema.ts`:
```ts
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildEventSchema } from "@luna/protocol";

const out = join(import.meta.dir, "../schema/events.schema.json");
mkdirSync(join(out, ".."), { recursive: true });
writeFileSync(out, `${JSON.stringify(buildEventSchema(), null, 2)}\n`);
console.log(`wrote ${out}`);
```

В корневой `package.json` добавить скрипт: `"gen:schema": "bun scripts/gen-schema.ts"`.

- [ ] **Step 4: Сгенерировать схему и проверить**

Run: `bun run gen:schema && bun run check`
Expected: все тесты PASS (15 Python-событий, сообщения, схема, docs), typecheck чистый (значит `describeEvent` исчерпывающий).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(protocol): turn events, parseEvent, generated JSON Schema, Python wire fixtures" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: `@luna/core` — ошибки, брендированные пути, `Workspace`

Python-источник: `errors.py`, `workspace.py`, `tests/test_workspace.py` в `$PY/packages/luna-core`.

**Files:**
- Create: `packages/core/package.json`, `packages/core/src/index.ts`, `packages/core/src/errors.ts`, `packages/core/src/platform/paths.ts`, `packages/core/src/workspace.ts`
- Test: `packages/core/test/workspace.test.ts`

**Interfaces:**
- Produces:
  - `LunaError`, `ToolError(message, kind: ToolErrorKind = "failed")`, `ToolErrorKind = "outside_workspace"|"invalid_path"|"invalid_args"|"failed"`, `ProviderError(message, kind, status = null, retryAfter = null)` с геттером `retryable`, `ProviderErrorKind = "auth"|"rate_limit"|"context_length"|"bad_request"|"server"|"network"|"unknown"`
  - `AbsPath`, `RelPath` (брендированные строки), `toAbsPath(p: string): AbsPath`, `realpathLoose(p: string): string`
  - `class Workspace { readonly root: AbsPath; resolve(path: string): AbsPath; rel(path: string): RelPath; static ignored(rel: string): boolean }`, `IGNORED_DIRS: ReadonlySet<string>`

- [ ] **Step 1: Пакет и падающие тесты**

`packages/core/package.json`:
```json
{
  "name": "@luna/core",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": { "@luna/protocol": "workspace:*" }
}
```
```bash
cd packages/core && bun add --exact zod && cd ../.. && bun install
```

`packages/core/test/workspace.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolError, Workspace } from "@luna/core";

const posix = process.platform !== "win32";
let dir: string;
let ws: Workspace;

beforeEach(() => {
  // Кириллица в пути — как у пользователя (…/Обучение/…).
  dir = mkdtempSync(join(tmpdir(), "луна-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.py"), "x = 1\n");
  ws = new Workspace(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function kindOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof ToolError ? err.kind : "other";
  }
  return "none";
}

describe("Workspace.resolve", () => {
  test("root forms", () => {
    for (const p of ["", ".", "/"]) expect(ws.resolve(p)).toBe(ws.root);
  });

  test("relative path inside", () => {
    expect(ws.rel(ws.resolve("src/a.py"))).toBe("src/a.py");
  });

  test("virtual root form /src/a.py maps into the project", () => {
    expect(ws.rel(ws.resolve("/src/a.py"))).toBe("src/a.py");
  });

  test("parent escapes are refused", () => {
    expect(kindOf(() => ws.resolve("../x"))).toBe("outside_workspace");
    expect(kindOf(() => ws.resolve("src/../../x"))).toBe("outside_workspace");
    expect(kindOf(() => ws.resolve("/../x"))).toBe("outside_workspace");
  });

  test("NUL byte is an invalid path", () => {
    expect(kindOf(() => ws.resolve("a\0b"))).toBe("invalid_path");
  });

  test.if(posix)("a real host path is outside", () => {
    expect(kindOf(() => ws.resolve("/etc/passwd"))).toBe("outside_workspace");
  });

  test.if(posix)("windows drive path is outside on POSIX", () => {
    expect(kindOf(() => ws.resolve("C:\\Windows\\x"))).toBe("outside_workspace");
  });

  test.if(posix)("symlink pointing outside is refused", () => {
    const outside = mkdtempSync(join(tmpdir(), "out-"));
    symlinkSync(outside, join(dir, "link"));
    expect(kindOf(() => ws.resolve("link/x"))).toBe("outside_workspace");
    rmSync(outside, { recursive: true, force: true });
  });

  test("not-yet-existing file resolves inside", () => {
    expect(ws.rel(ws.resolve("new/dir/file.ts"))).toBe("new/dir/file.ts");
  });
});

describe("Workspace helpers", () => {
  test("rel of root is '.'", () => {
    expect(ws.rel(ws.root)).toBe(".");
  });

  test("ignored dirs", () => {
    expect(Workspace.ignored("node_modules/x/y.js")).toBe(true);
    expect(Workspace.ignored("src/.luna/x")).toBe(true);
    expect(Workspace.ignored("src/a.py")).toBe(false);
  });
});
```

Run: `bun test packages/core`
Expected: FAIL — `Workspace` не найден.

- [ ] **Step 2: Ошибки**

`packages/core/src/errors.ts`:
```ts
export class LunaError extends Error {
  override name = "LunaError";
}

export type ToolErrorKind = "outside_workspace" | "invalid_path" | "invalid_args" | "failed";

/** Ошибка, которую модель увидит как результат инструмента (не исключение из цикла). */
export class ToolError extends LunaError {
  override name = "ToolError";
  constructor(
    message: string,
    readonly kind: ToolErrorKind = "failed",
  ) {
    super(message);
  }
}

export type ProviderErrorKind =
  | "auth"
  | "rate_limit"
  | "context_length"
  | "bad_request"
  | "server"
  | "network"
  | "unknown";

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(["rate_limit", "server", "network"]);

export class ProviderError extends LunaError {
  override name = "ProviderError";
  constructor(
    message: string,
    readonly kind: ProviderErrorKind,
    readonly status: number | null = null,
    /** Секунды из заголовка Retry-After. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}
```

- [ ] **Step 3: Брендированные пути**

`packages/core/src/platform/paths.ts`:
```ts
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { LunaError } from "../errors.ts";

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Абсолютный нормализованный путь на этой машине. Создаётся только здесь и в `Workspace`. */
export type AbsPath = Brand<string, "AbsPath">;
/** Путь относительно корня проекта, всегда с `/`; корень — `"."`. */
export type RelPath = Brand<string, "RelPath">;

export function toAbsPath(path: string): AbsPath {
  if (!isAbsolute(path)) throw new LunaError(`not an absolute path: ${path}`);
  return realpathLoose(path) as AbsPath;
}

/**
 * Как Python `Path.resolve()`: раскрывает симлинки существующей части пути,
 * а несуществующий хвост просто дописывает (realpath требует существования).
 */
export function realpathLoose(path: string): string {
  const absolute = resolve(path);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(basename(current));
      current = parent;
    }
  }
}
```

- [ ] **Step 4: Workspace**

`packages/core/src/workspace.ts`:
```ts
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { ToolError } from "./errors.ts";
import { type AbsPath, type RelPath, realpathLoose } from "./platform/paths.ts";

const IS_WIN = process.platform === "win32";
const DRIVE_LETTER = /^[A-Za-z]:[\\/]/;
const UNC = /^\\\\/;
/** Корневая форма без диска — «виртуальный корень» агента; `\` — разделитель только на Windows. */
const ROOTED: readonly string[] = IS_WIN ? ["/", "\\"] : ["/"];
const ROOT_FORMS: ReadonlySet<string> = new Set(["", ".", ...ROOTED]);

export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache",
  ".pytest_cache", ".ruff_cache", ".luna", "dist", "build", ".tox",
]);

/** Корень проекта и правила, по которым пути агента разрешаются внутрь него. */
export class Workspace {
  readonly root: AbsPath;

  constructor(root: string) {
    this.root = realpathLoose(root) as AbsPath;
  }

  /** Абсолютный путь для пути агента или `ToolError` (`outside_workspace` / `invalid_path`). */
  resolve(path: string): AbsPath {
    const raw = String(path ?? "").trim();
    if (raw.includes("\0")) {
      throw new ToolError(`invalid path: ${JSON.stringify(raw)} (embedded null byte)`, "invalid_path");
    }
    const foreign = DRIVE_LETTER.test(raw) || UNC.test(raw);
    if (foreign && !IS_WIN) throw this.outside(raw);
    if (ROOT_FORMS.has(raw)) return this.root;

    let candidate = expandHome(raw);
    if (foreign) {
      // настоящий абсолютный путь Windows: принимается внутри корня, не переназначается
    } else if (isAbsolute(candidate) || ROOTED.some((r) => raw.startsWith(r))) {
      if (!this.under(realpathLoose(candidate))) {
        const parts = raw.replaceAll("\\", "/").split("/").filter(Boolean);
        const first = parts[0] ?? "";
        const onHost = first !== "" && existsSync(join("/", first));
        const inProject = first !== "" && existsSync(join(this.root, first));
        if (onHost && !inProject) throw this.outside(raw);
        candidate = join(this.root, ...parts);
      }
    } else {
      candidate = join(this.root, candidate);
    }
    const resolved = realpathLoose(candidate);
    if (!this.under(resolved)) throw this.outside(raw);
    return resolved as AbsPath;
  }

  /** Путь относительно корня, с `/`. */
  rel(path: string): RelPath {
    const absolute = isAbsolute(path) ? realpathLoose(path) : this.resolve(path);
    if (!this.under(absolute)) throw this.outside(path);
    const rel = relative(this.root, absolute).split(sep).join("/");
    return (rel || ".") as RelPath;
  }

  static ignored(rel: string): boolean {
    return rel.split("/").some((part) => IGNORED_DIRS.has(part));
  }

  private under(path: string): boolean {
    const rel = relative(this.root, path);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  }

  private outside(raw: string): ToolError {
    return new ToolError(
      `outside the project: ${raw} (project root is ${this.root})`,
      "outside_workspace",
    );
  }
}

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}
```

`packages/core/src/index.ts`:
```ts
export * from "./errors.ts";
export * from "./platform/paths.ts";
export * from "./workspace.ts";
```

- [ ] **Step 5: Проверка**

Run: `bun run check`
Expected: PASS. Если `bunx biome check` переформатирует массив `IGNORED_DIRS` по одному элементу в строке — запустить `bun run format` и не спорить с форматтером.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(core): errors, branded AbsPath/RelPath, Workspace path confinement" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Запуск процессов (`platform/process.ts`) и тест-страж

Python-источник: `shell.py` (`find_shell`, `git_bash_candidates`, `kill_tree`), `sandbox.py` (`_run_process`, `_cap`). Уроки: ACP висел из-за унаследованного stdin; `run_sync` висел на выжившем потомке; cp1251 на Windows.

**Files:**
- Create: `packages/core/src/platform/process.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/process.test.ts`, `packages/core/test/guard.test.ts`

**Interfaces:**
- Consumes: `AbsPath`, `LunaError`.
- Produces:
  - `interface RunOptions { cwd: AbsPath; timeoutMs: number; signal?: AbortSignal | undefined; env?: Record<string, string | undefined> | undefined; maxOutput?: number | undefined }`
  - `interface RunResult { exitCode: number | null; output: string; timedOut: boolean; aborted: boolean }`
  - `runArgv(argv: readonly string[], opts: RunOptions): Promise<RunResult>`
  - `runCommand(command: string, opts: RunOptions): Promise<RunResult>` (через sh / Git Bash, stderr слит в stdout)
  - `findShell(opts?: ShellLookup): string[]` (префикс argv, например `["/bin/sh", "-c"]`), `gitBashCandidates(env, which): string[]`, `ShellNotFound`
  - `killTree(pid: number): void`, `capOutput(text: string, limit: number): string`, `DEFAULT_MAX_OUTPUT = 64_000`

- [ ] **Step 1: Падающие тесты**

`packages/core/test/process.test.ts`:
```ts
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ShellNotFound,
  capOutput,
  findShell,
  gitBashCandidates,
  runCommand,
  toAbsPath,
} from "@luna/core";

const cwd = toAbsPath(mkdtempSync(join(tmpdir(), "проц-")));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const run = (command: string, timeoutMs = 10_000, signal?: AbortSignal) =>
  runCommand(command, { cwd, timeoutMs, signal });

describe("runCommand", () => {
  test("stdout and exit code", async () => {
    const r = await run("echo hello");
    expect(r).toEqual({ exitCode: 0, output: "hello\n", timedOut: false, aborted: false });
  });

  test("stderr is merged in order", async () => {
    const r = await run("echo out; echo err 1>&2; echo out2");
    expect(r.output).toBe("out\nerr\nout2\n");
  });

  test("non-zero exit", async () => {
    expect((await run("exit 3")).exitCode).toBe(3);
  });

  test("cyrillic output and cwd", async () => {
    const r = await run("echo привет && pwd");
    expect(r.output).toContain("привет");
    expect(r.output).toContain("проц-");
  });

  test("stdin is closed: cat does not hang", async () => {
    const started = Date.now();
    const r = await run("cat", 5_000);
    expect(r.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test("timeout kills the command", async () => {
    const started = Date.now();
    const r = await run("sleep 20", 300);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("abort signal kills the command", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await run("sleep 20", 30_000, ac.signal);
    expect(r.aborted).toBe(true);
  });

  test("a background grandchild holding the pipe does not hang the call", async () => {
    const started = Date.now();
    const r = await run("sleep 30 & echo hi");
    expect(r.output).toContain("hi");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("capOutput", () => {
  test("keeps head and tail", () => {
    const out = capOutput("a".repeat(50) + "b".repeat(50), 20);
    expect(out.startsWith("a".repeat(10))).toBe(true);
    expect(out.endsWith("b".repeat(10))).toBe(true);
    expect(out).toContain("80 characters truncated");
  });

  test("short text untouched", () => {
    expect(capOutput("abc", 20)).toBe("abc");
  });
});

describe("findShell", () => {
  test("POSIX uses /bin/sh", () => {
    expect(findShell({ platform: "linux" })).toEqual(["/bin/sh", "-c"]);
  });

  test("Windows candidate order", () => {
    const env = {
      LUNA_GIT_BASH_PATH: "D:\\tools\\bash.exe",
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
      ProgramFiles: "C:\\Program Files",
    };
    expect(gitBashCandidates(env, () => "C:\\Git\\cmd\\git.exe")).toEqual([
      "D:\\tools\\bash.exe",
      "C:\\Users\\u\\AppData\\Local\\luna\\git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Git\\bin\\bash.exe",
    ]);
  });

  test("Windows skips the WSL launcher and picks the first existing", () => {
    const env = { LUNA_GIT_BASH_PATH: "C:\\Windows\\System32\\bash.exe", ProgramFiles: "C:\\PF" };
    const shell = findShell({
      platform: "win32",
      env,
      which: () => null,
      exists: (p) => p.endsWith("bash.exe"),
    });
    expect(shell).toEqual(["C:\\PF\\Git\\bin\\bash.exe", "-c"]);
  });

  test("Windows without Git Bash throws ShellNotFound", () => {
    expect(() =>
      findShell({ platform: "win32", env: {}, which: () => null, exists: () => false }),
    ).toThrow(ShellNotFound);
  });
});
```

`packages/core/test/guard.test.ts`:
```ts
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "../../..");
const ALLOWED = "packages/core/src/platform/process.ts";
const FORBIDDEN = /from\s+["']node:child_process["']|Bun\.spawn/;

test("child processes are spawned only in platform/process.ts", () => {
  const offenders: string[] = [];
  for (const file of new Bun.Glob("{packages,apps}/*/src/**/*.{ts,tsx}").scanSync({ cwd: repo })) {
    const rel = file.replaceAll("\\", "/");
    if (rel === ALLOWED) continue;
    if (FORBIDDEN.test(readFileSync(join(repo, file), "utf8"))) offenders.push(rel);
  }
  expect(offenders).toEqual([]);
});
```

Run: `bun test packages/core/test/process.test.ts packages/core/test/guard.test.ts`
Expected: FAIL — `runCommand` не экспортирован (страж пока проходит).

- [ ] **Step 2: Реализация**

`packages/core/src/platform/process.ts`:
```ts
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { LunaError } from "../errors.ts";
import type { AbsPath } from "./paths.ts";

const IS_WIN = process.platform === "win32";
export const DEFAULT_MAX_OUTPUT = 64_000;
/** Сколько ждать закрытия pipe после выхода процесса (внук мог унести pipe с собой). */
const PIPE_GRACE_MS = 300;

export interface RunOptions {
  cwd: AbsPath;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  env?: Record<string, string | undefined> | undefined;
  maxOutput?: number | undefined;
}

export interface RunResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
}

export class ShellNotFound extends LunaError {
  override name = "ShellNotFound";
}

/**
 * Единственное место, где запускаются дочерние процессы: stdin закрыт,
 * stdout+stderr собираются вместе, вывод декодируется как UTF-8, окно скрыто,
 * на POSIX процесс — лидер своей группы (убивается вместе с потомками).
 */
export function runArgv(argv: readonly string[], opts: RunOptions): Promise<RunResult> {
  const [command, ...args] = argv;
  if (command === undefined) throw new LunaError("empty argv");
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !IS_WIN,
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk));

    let timedOut = false;
    let aborted = false;
    let settled = false;
    const kill = () => {
      if (child.pid !== undefined) killTree(child.pid);
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);

    const finish = (exitCode: number | null, override?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      const text = override ?? new TextDecoder().decode(Buffer.concat(chunks));
      resolve({
        exitCode,
        output: capOutput(text, opts.maxOutput ?? DEFAULT_MAX_OUTPUT),
        timedOut,
        aborted,
      });
    };

    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => finish(127, `failed to start ${command}: ${err.message}`));
    child.on("close", (code) => finish(code));
    child.on("exit", (code) => {
      setTimeout(() => {
        if (settled) return;
        kill();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code);
      }, PIPE_GRACE_MS);
    });
  });
}

/** Командная строка через sh (POSIX) или Git Bash (Windows); stderr слит в stdout. */
export function runCommand(command: string, opts: RunOptions): Promise<RunResult> {
  return runArgv([...defaultShell(), `exec 2>&1\n${command}`], opts);
}

export function killTree(pid: number): void {
  if (IS_WIN) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // процесс уже завершился
    }
  }
}

export function capOutput(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half)}\n… [${text.length - limit} characters truncated] …\n${text.slice(-half)}`;
}

type Which = (bin: string) => string | null;

export interface ShellLookup {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  which?: Which;
  exists?: (path: string) => boolean;
}

export function gitBashCandidates(env: Record<string, string | undefined>, which: Which): string[] {
  const out: string[] = [];
  if (env.LUNA_GIT_BASH_PATH) out.push(env.LUNA_GIT_BASH_PATH);
  if (env.LOCALAPPDATA) out.push(win32.join(env.LOCALAPPDATA, "luna", "git", "bin", "bash.exe"));
  for (const base of [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]) {
    if (base) out.push(win32.join(base, "Git", "bin", "bash.exe"));
  }
  const git = which("git");
  if (git) out.push(win32.join(win32.dirname(win32.dirname(git)), "bin", "bash.exe"));
  return [...new Set(out)];
}

const WSL_LAUNCHER = /\\(System32|SysWOW64|Sysnative)\\bash\.exe$/i;

/** Префикс argv оболочки: `["/bin/sh", "-c"]` или `[<Git Bash>, "-c"]`. */
export function findShell(lookup: ShellLookup = {}): string[] {
  const platform = lookup.platform ?? process.platform;
  if (platform !== "win32") return ["/bin/sh", "-c"];
  const env = lookup.env ?? process.env;
  const which = lookup.which ?? ((bin: string) => Bun.which(bin));
  const exists = lookup.exists ?? existsSync;
  for (const candidate of gitBashCandidates(env, which)) {
    if (!WSL_LAUNCHER.test(candidate) && exists(candidate)) return [candidate, "-c"];
  }
  throw new ShellNotFound(
    "Git Bash not found. Install Git for Windows or set LUNA_GIT_BASH_PATH (luna doctor explains).",
  );
}

let cachedShell: string[] | undefined;
function defaultShell(): string[] {
  cachedShell ??= findShell();
  return cachedShell;
}
```

`packages/core/src/index.ts` — добавить строку:
```ts
export * from "./platform/process.ts";
```

- [ ] **Step 3: Проверка**

Run: `bun run check`
Expected: PASS на macOS. CI на Windows тоже должен пройти (Git Bash есть на раннерах); если тест «background grandchild» на Windows падает по времени — это ожидаемо до задачи 14, пометить его `test.skipIf(process.platform === "win32")` с комментарием `// TODO(task 14): Job Objects`.

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(core): single process runner (closed stdin, merged output, kill tree) + spawn guard" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Журнал событий на `bun:sqlite` и восстановление контекста

Python-источник: `session.py` (`EventLog`, `_scan`, `messages`, `patch_dangling`). Типы записей те же: `turn_started`, `user`, `assistant`, `tool_results`, `turn_done`, `turn_error`, `cancelled` — чтобы в фазе 8 можно было импортировать старые сессии.

**Files:**
- Create: `packages/core/src/store/eventlog.ts`, `packages/core/src/store/context.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/eventlog.test.ts`

**Interfaces:**
- Consumes: `AbsPath`, `LunaError`, `Message`, `ToolCallBlock`, `ToolResultBlock` из `@luna/protocol`.
- Produces:
  - `EVENT_SCHEMA_VERSION = 1`
  - `interface SessionInfo { id: string; workdir: AbsPath; title: string; created: number; updated: number; parentId: string | null; forkSeq: number | null }`
  - `interface EventRecord { seq: number; ts: number; type: RecordType; payload: Record<string, unknown> }`
  - `type RecordType = "turn_started" | "user" | "assistant" | "tool_results" | "turn_done" | "turn_error" | "cancelled"`
  - `class EventLog { constructor(path: string); create(workdir: AbsPath, opts?: { title?: string; parentId?: string; forkSeq?: number; id?: string }): string; info(id: string): SessionInfo | null; list(workdir: AbsPath): SessionInfo[]; append(sessionId: string, type: RecordType, payload: Record<string, unknown>): number; records(sessionId: string, afterSeq?: number): EventRecord[]; setTitle(id: string, title: string): void; close(): void }`
  - `buildContext(records: readonly EventRecord[]): Message[]`, `patchDangling(messages: readonly Message[]): Message[]`, `CANCELLED_RESULT_TEXT = "cancelled by the user"`

- [ ] **Step 1: Падающие тесты**

`packages/core/test/eventlog.test.ts`:
```ts
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, buildContext, patchDangling, toAbsPath } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";

const workdir = toAbsPath(tmpdir());
const call = (id: string) => ({ type: "tool_call" as const, id, name: "ls", args: {}, extra: {} });
const result = (id: string) => ({
  type: "tool_result" as const,
  call_id: id,
  content: [{ type: "text" as const, text: "ok" }],
  is_error: false,
  name: "ls",
});

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("EventLog", () => {
  test("append assigns increasing seq and records keep order", () => {
    const log = new EventLog(":memory:");
    const id = log.create(workdir, { title: "t" });
    expect(log.append(id, "turn_started", { turn_id: "a" })).toBe(1);
    expect(log.append(id, "user", { message: userMessage("hi") })).toBe(2);
    expect(log.records(id).map((r) => r.type)).toEqual(["turn_started", "user"]);
    expect(log.records(id, 1).map((r) => r.seq)).toEqual([2]);
    expect(log.info(id)?.title).toBe("t");
  });

  test("append to an unknown session throws", () => {
    const log = new EventLog(":memory:");
    expect(() => log.append("nope", "cancelled", {})).toThrow(/no session/);
  });

  test("two connections on one file never reuse a seq", () => {
    const dir = mkdtempSync(join(tmpdir(), "log-"));
    dirs.push(dir);
    const a = new EventLog(join(dir, "luna.db"));
    const b = new EventLog(join(dir, "luna.db"));
    const id = a.create(workdir);
    const seqs = [a.append(id, "cancelled", {}), b.append(id, "cancelled", {}), a.append(id, "cancelled", {})];
    expect(seqs).toEqual([1, 2, 3]);
    a.close();
    b.close();
  });

  test("list returns sessions of a workdir, newest first", async () => {
    const log = new EventLog(":memory:");
    const first = log.create(workdir);
    await Bun.sleep(5);
    const second = log.create(workdir);
    expect(log.list(workdir).map((s) => s.id)).toEqual([second, first]);
  });
});

describe("context", () => {
  test("buildContext keeps only message records, in order", () => {
    const log = new EventLog(":memory:");
    const id = log.create(workdir);
    log.append(id, "turn_started", { turn_id: "a" });
    log.append(id, "user", { message: userMessage("hi") });
    log.append(id, "assistant", { message: assistantMessage([{ type: "text", text: "yo" }]) });
    log.append(id, "turn_done", { turn_id: "a" });
    expect(buildContext(log.records(id)).map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("patchDangling inserts cancelled results after unanswered calls", () => {
    const out = patchDangling([userMessage("hi"), assistantMessage([call("c1")]), userMessage("next")]);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(out[2]?.content[0]).toMatchObject({ call_id: "c1", is_error: true });
  });

  test("patchDangling completes a partial tool message", () => {
    const out = patchDangling([
      assistantMessage([call("c1"), call("c2")]),
      toolResultsMessage([result("c1")]),
    ]);
    expect(out).toHaveLength(2);
    expect(out[1]?.content.map((b) => (b as { call_id: string }).call_id)).toEqual(["c1", "c2"]);
  });

  test("patchDangling leaves answered calls alone", () => {
    const msgs = [assistantMessage([call("c1")]), toolResultsMessage([result("c1")])];
    expect(patchDangling(msgs)).toEqual(msgs);
  });
});
```

Run: `bun test packages/core/test/eventlog.test.ts`
Expected: FAIL — `EventLog` не найден.

- [ ] **Step 2: Реализация журнала**

`packages/core/src/store/eventlog.ts`:
```ts
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LunaError } from "../errors.ts";
import type { AbsPath } from "../platform/paths.ts";

export const EVENT_SCHEMA_VERSION = 1;

export type RecordType =
  | "turn_started"
  | "user"
  | "assistant"
  | "tool_results"
  | "turn_done"
  | "turn_error"
  | "cancelled";

export interface SessionInfo {
  id: string;
  workdir: AbsPath;
  title: string;
  created: number;
  updated: number;
  parentId: string | null;
  forkSeq: number | null;
}

export interface EventRecord {
  seq: number;
  ts: number;
  type: RecordType;
  payload: Record<string, unknown>;
}

const DDL = [
  `CREATE TABLE IF NOT EXISTS sessions(
     id TEXT PRIMARY KEY, workdir TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
     created REAL NOT NULL, updated REAL NOT NULL, parent_id TEXT, fork_seq INTEGER,
     meta TEXT NOT NULL DEFAULT '{}')`,
  `CREATE TABLE IF NOT EXISTS events(
     session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts REAL NOT NULL, type TEXT NOT NULL,
     payload TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (session_id, seq))`,
  "CREATE INDEX IF NOT EXISTS sessions_by_workdir ON sessions(workdir, updated)",
];

interface SessionRow {
  id: string;
  workdir: string;
  title: string;
  created: number;
  updated: number;
  parent_id: string | null;
  fork_seq: number | null;
}

interface EventRow {
  seq: number;
  ts: number;
  type: string;
  payload: string;
}

const now = () => Date.now() / 1000;

/** Append-only журнал сессий в SQLite (WAL, одна транзакция IMMEDIATE на запись). */
export class EventLog {
  private readonly db: Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.run("PRAGMA busy_timeout=30000");
    for (const statement of DDL) this.db.run(statement);
  }

  create(
    workdir: AbsPath,
    opts: { title?: string; parentId?: string; forkSeq?: number; id?: string } = {},
  ): string {
    const id = opts.id ?? crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const ts = now();
    this.db
      .query(
        "INSERT INTO sessions(id, workdir, title, created, updated, parent_id, fork_seq, meta) VALUES (?, ?, ?, ?, ?, ?, ?, '{}')",
      )
      .run(id, workdir, opts.title ?? "", ts, ts, opts.parentId ?? null, opts.forkSeq ?? null);
    return id;
  }

  info(id: string): SessionInfo | null {
    const row = this.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    return row ? toInfo(row) : null;
  }

  list(workdir: AbsPath): SessionInfo[] {
    return this.db
      .query<SessionRow, [string]>(
        "SELECT * FROM sessions WHERE workdir = ? ORDER BY updated DESC, created DESC",
      )
      .all(workdir)
      .map(toInfo);
  }

  append(sessionId: string, type: RecordType, payload: Record<string, unknown>): number {
    const write = this.db.transaction(() => {
      const exists = this.db.query("SELECT 1 FROM sessions WHERE id = ?").get(sessionId);
      if (!exists) {
        throw new LunaError(`no session ${JSON.stringify(sessionId)} (it was deleted or never existed)`);
      }
      const row = this.db
        .query<{ next: number }, [string]>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE session_id = ?",
        )
        .get(sessionId);
      const seq = row?.next ?? 1;
      const ts = now();
      this.db
        .query("INSERT INTO events(session_id, seq, ts, type, payload, v) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sessionId, seq, ts, type, JSON.stringify(payload), EVENT_SCHEMA_VERSION);
      this.db.query("UPDATE sessions SET updated = ? WHERE id = ?").run(ts, sessionId);
      return seq;
    });
    return write.immediate();
  }

  records(sessionId: string, afterSeq = 0): EventRecord[] {
    return this.db
      .query<EventRow, [string, number]>(
        "SELECT seq, ts, type, payload FROM events WHERE session_id = ? AND seq > ? ORDER BY seq",
      )
      .all(sessionId, afterSeq)
      .map((row) => ({
        seq: row.seq,
        ts: row.ts,
        type: row.type as RecordType,
        payload: JSON.parse(row.payload) as Record<string, unknown>,
      }));
  }

  setTitle(id: string, title: string): void {
    this.db.query("UPDATE sessions SET title = ? WHERE id = ?").run(title, id);
  }

  close(): void {
    this.db.close();
  }
}

function toInfo(row: SessionRow): SessionInfo {
  return {
    id: row.id,
    workdir: row.workdir as AbsPath,
    title: row.title,
    created: row.created,
    updated: row.updated,
    parentId: row.parent_id,
    forkSeq: row.fork_seq,
  };
}
```

- [ ] **Step 3: Восстановление контекста**

`packages/core/src/store/context.ts`:
```ts
import {
  Message,
  type ToolCallBlock,
  type ToolResultBlock,
  toolCalls,
  toolResultsMessage,
} from "@luna/protocol";
import type { EventRecord } from "./eventlog.ts";

const MESSAGE_TYPES: ReadonlySet<string> = new Set(["user", "assistant", "tool_results"]);
export const CANCELLED_RESULT_TEXT = "cancelled by the user";

/** Контекст модели из журнала. Компакция и rewind добавятся в фазе 3. */
export function buildContext(records: readonly EventRecord[]): Message[] {
  const messages = records
    .filter((r) => MESSAGE_TYPES.has(r.type))
    .map((r) => Message.parse(r.payload.message));
  return patchDangling(messages);
}

/** Закрывает tool calls без результатов (краш или отмена) результатом «cancelled». */
export function patchDangling(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i] as Message;
    out.push(message);
    const calls = message.role === "assistant" ? toolCalls(message) : [];
    if (calls.length === 0) continue;
    const next = messages[i + 1];
    const answered = new Set(
      next?.role === "tool"
        ? next.content.flatMap((b) => (b.type === "tool_result" ? [b.call_id] : []))
        : [],
    );
    const missing = calls.filter((c) => !answered.has(c.id)).map(cancelledResult);
    if (missing.length === 0) continue;
    if (next?.role === "tool") {
      out.push({ ...next, content: [...next.content, ...missing] });
      i++;
    } else {
      out.push(toolResultsMessage(missing));
    }
  }
  return out;
}

export function cancelledResult(call: ToolCallBlock): ToolResultBlock {
  return {
    type: "tool_result",
    call_id: call.id,
    content: [{ type: "text", text: CANCELLED_RESULT_TEXT }],
    is_error: true,
    name: call.name,
  };
}
```

`packages/core/src/index.ts` — добавить:
```ts
export * from "./store/context.ts";
export * from "./store/eventlog.ts";
```

- [ ] **Step 4: Проверка**

Run: `bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(core): SQLite event log (WAL, IMMEDIATE appends) and context rebuild with dangling-call patch" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Система инструментов (`defineTool` на zod)

Python-источник: `tools/base.py` (`Tool.invoke` никогда не бросает, `ToolOutput`, `args_preview`). Улучшения: схема из zod (`io: "input"` — поля с default не обязательны), у мутирующего инструмента `describe` обязателен по типу.

**Files:**
- Create: `packages/core/src/tools/base.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/tools-base.test.ts`

**Interfaces:**
- Consumes: `Workspace`, `RelPath`, `ToolError`, `ResultPart`.
- Produces:
  - `interface ToolOutput { content: ResultPart[]; isError: boolean; detail: string }`, `ok(text, detail?)`, `fail(text)`
  - `interface ToolState { seen: Set<RelPath> }`, `newToolState(): ToolState`
  - `interface ToolContext { workspace: Workspace; signal: AbortSignal; sessionId: string; callId: string; state: ToolState }`
  - `interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }`
  - `type ToolDef<S extends z.ZodObject>` (общие поля + `mutating?: false, describe?` | `mutating: true, describe` обязателен)
  - `interface Tool { readonly name; readonly description; readonly mutating: boolean; readonly spec: ToolSpec; describe(args: Record<string, unknown>): string; invoke(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutput> }`
  - `defineTool<S>(def: ToolDef<S>): Tool`, `argsPreview(args, limit = 40): string`

- [ ] **Step 1: Падающие тесты**

`packages/core/test/tools-base.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { z } from "zod";
import { ToolError, Workspace, argsPreview, defineTool, newToolState, ok } from "@luna/core";
import type { ToolContext } from "@luna/core";

const ctx = (signal = new AbortController().signal): ToolContext => ({
  workspace: new Workspace(tmpdir()),
  signal,
  sessionId: "s",
  callId: "c",
  state: newToolState(),
});

const echo = defineTool({
  name: "echo",
  description: "Echo text.",
  params: z.object({
    text: z.string().describe("What to echo."),
    times: z.number().int().positive().default(1),
  }),
  async run(args) {
    return ok(args.text.repeat(args.times));
  },
});

describe("defineTool", () => {
  test("spec: JSON Schema with defaults optional and descriptions kept", () => {
    expect(echo.spec.parameters).toMatchObject({
      type: "object",
      required: ["text"],
      properties: { text: { type: "string", description: "What to echo." } },
    });
    expect(echo.spec.parameters).not.toHaveProperty("$schema");
  });

  test("runs with validated args and defaults", async () => {
    expect((await echo.invoke(ctx(), { text: "ab", times: 2 })).content).toEqual([
      { type: "text", text: "abab" },
    ]);
    expect((await echo.invoke(ctx(), { text: "x" })).isError).toBe(false);
  });

  test("invalid args become an error result, not an exception", async () => {
    const out = await echo.invoke(ctx(), { text: 5 });
    expect(out.isError).toBe(true);
    expect(out.content[0]).toMatchObject({ text: expect.stringContaining("invalid arguments for echo") });
  });

  test("exceptions become error results", async () => {
    const boom = defineTool({
      name: "boom",
      description: "Fails.",
      params: z.object({}),
      async run() {
        throw new ToolError("outside the project: /etc", "outside_workspace");
      },
    });
    const out = await boom.invoke(ctx(), {});
    expect(out).toMatchObject({ isError: true, detail: "boom: outside the project: /etc" });
  });

  test("timeout", async () => {
    const slow = defineTool({
      name: "slow",
      description: "Never ends.",
      params: z.object({}),
      timeoutMs: 50,
      run: () => new Promise(() => {}),
    });
    expect((await slow.invoke(ctx(), {})).detail).toBe("slow timed out after 0.05s");
  });

  test("user abort", async () => {
    const ac = new AbortController();
    const slow = defineTool({
      name: "slow",
      description: "Never ends.",
      params: z.object({}),
      run: () => new Promise(() => {}),
    });
    setTimeout(() => ac.abort(), 20);
    expect((await slow.invoke(ctx(ac.signal), {})).detail).toBe("slow cancelled by the user");
  });

  test("mutating tool must describe its action (compile-time)", () => {
    // @ts-expect-error — у мутирующего инструмента нет describe
    defineTool({ name: "w", description: "d", params: z.object({}), mutating: true, run: async () => ok("") });
    const w = defineTool({
      name: "w",
      description: "d",
      params: z.object({ file_path: z.string() }),
      mutating: true,
      describe: (a) => `write ${a.file_path}`,
      run: async () => ok(""),
    });
    expect(w.describe({ file_path: "a.ts" })).toBe("write a.ts");
    expect(w.mutating).toBe(true);
  });
});

test("argsPreview takes the first string value, first line, clipped", () => {
  expect(argsPreview({ command: "ls -la\necho 2" })).toBe("ls -la");
  expect(argsPreview({ n: 1, file_path: "x".repeat(60) })).toBe(`${"x".repeat(39)}…`);
  expect(argsPreview({})).toBe("");
});
```

Run: `bun test packages/core/test/tools-base.test.ts`
Expected: FAIL — `defineTool` не найден.

- [ ] **Step 2: Реализация**

`packages/core/src/tools/base.ts`:
```ts
import type { ResultPart } from "@luna/protocol";
import { z } from "zod";
import { ToolError } from "../errors.ts";
import type { RelPath } from "../platform/paths.ts";
import type { Workspace } from "../workspace.ts";

export interface ToolOutput {
  content: ResultPart[];
  isError: boolean;
  /** Короткая строка для интерфейса. */
  detail: string;
}

export const ok = (text: string, detail = ""): ToolOutput => ({
  content: [{ type: "text", text }],
  isError: false,
  detail,
});

export const fail = (text: string): ToolOutput => ({
  content: [{ type: "text", text }],
  isError: true,
  detail: (text.split("\n")[0] ?? "").slice(0, 120),
});

/** Состояние инструментов одной сессии. */
export interface ToolState {
  /** Файлы, которые агент прочитал или записал: перезаписывать можно только их. */
  seen: Set<RelPath>;
}

export const newToolState = (): ToolState => ({ seen: new Set() });

export interface ToolContext {
  workspace: Workspace;
  signal: AbortSignal;
  sessionId: string;
  callId: string;
  state: ToolState;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface CommonDef<S extends z.ZodObject> {
  name: string;
  description: string;
  params: S;
  timeoutMs?: number;
  run(args: z.output<S>, ctx: ToolContext): Promise<ToolOutput>;
}

/** Мутирующий инструмент обязан описать действие для диалога подтверждения. */
export type ToolDef<S extends z.ZodObject> = CommonDef<S> &
  (
    | { mutating?: false; describe?: (args: z.output<S>) => string }
    | { mutating: true; describe: (args: z.output<S>) => string }
  );

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly mutating: boolean;
  readonly spec: ToolSpec;
  describe(args: Record<string, unknown>): string;
  /** Никогда не бросает: любая ошибка — результат с `isError`. */
  invoke(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutput>;
}

export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): Tool {
  const { $schema: _drop, ...parameters } = z.toJSONSchema(def.params, {
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  return {
    name: def.name,
    description: def.description,
    mutating: def.mutating === true,
    spec: { name: def.name, description: def.description, parameters },
    describe(args) {
      const parsed = def.params.safeParse(args);
      return parsed.success && def.describe ? def.describe(parsed.data) : argsPreview(args);
    },
    async invoke(ctx, args) {
      const parsed = def.params.safeParse(args);
      if (!parsed.success) {
        return fail(`invalid arguments for ${def.name}: ${z.prettifyError(parsed.error)}`);
      }
      const signals = [ctx.signal];
      if (def.timeoutMs) signals.push(AbortSignal.timeout(def.timeoutMs));
      const signal = AbortSignal.any(signals);
      try {
        return await untilAborted(def.run(parsed.data, { ...ctx, signal }), signal);
      } catch (err) {
        if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
        if (signal.aborted && def.timeoutMs) {
          return fail(`${def.name} timed out after ${def.timeoutMs / 1000}s`);
        }
        if (err instanceof ToolError) return fail(`${def.name}: ${err.message}`);
        const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        return fail(`${def.name} failed: ${text}`);
      }
    },
  };
}

/** Инструмент мог проигнорировать signal — не ждём его дольше отмены. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Короткое превью аргументов для строки инструмента в интерфейсе. */
export function argsPreview(args: Record<string, unknown>, limit = 40): string {
  const first = Object.values(args).find((v): v is string => typeof v === "string");
  if (first === undefined) return "";
  const line = first.split("\n")[0] ?? "";
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
```

`packages/core/src/index.ts` — добавить:
```ts
export * from "./tools/base.ts";
```

- [ ] **Step 3: Проверка**

Run: `bun run check`
Expected: PASS; `@ts-expect-error` срабатывает (если бы описание не требовалось, tsc сообщил бы «Unused '@ts-expect-error' directive»).

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(core): zod-based tools that never throw; describe() required for mutating tools" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: Файловые инструменты для чтения (`ls`, `read_file`, `glob`, `grep`)

Python-источник: `tools/files.py`, `tests/test_tools_files.py`. В фазе 1 `grep` — только своя реализация на JS (детерминированно на всех ОС); ускорение через ripgrep — в фазе 3. Регулярные выражения — синтаксис JS (описано в description).

**Files:**
- Create: `packages/core/src/tools/files.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/tools-read.test.ts`

**Interfaces:**
- Consumes: `defineTool`, `ok`, `fail`, `Workspace`, `IGNORED_DIRS`.
- Produces: `ls`, `readFile` (имя `read_file`), `glob`, `grep`: `Tool`; константы `READ_LIMIT = 100`, `READ_BUDGET = 40_000`, `LINE_CLIP = 2_000`, `MAX_RESULTS = 200`; вспомогательные `splitLines(text): string[]`, `IMAGE_TYPES`.

- [ ] **Step 1: Падающие тесты**

`packages/core/test/tools-read.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Tool, Workspace, glob, grep, ls, newToolState, readFile } from "@luna/core";
import type { ToolContext } from "@luna/core";

let dir: string;
let ctx: ToolContext;
const textOf = async (tool: Tool, args: Record<string, unknown>) => {
  const out = await tool.invoke(ctx, args);
  return { ...out, text: out.content.map((p) => (p.type === "text" ? p.text : "")).join("") };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "файлы-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(dir, "src", "a.py"), "def main():\n    return 1\n");
  writeFileSync(join(dir, "src", "b.py"), "x = 1\ny = main()\n");
  writeFileSync(join(dir, "node_modules", "pkg", "i.js"), "main()\n");
  writeFileSync(join(dir, "bin.dat"), Buffer.from([1, 0, 2]));
  writeFileSync(join(dir, "img.png"), Buffer.from([137, 80, 78, 71]));
  ctx = {
    workspace: new Workspace(dir),
    signal: new AbortController().signal,
    sessionId: "s",
    callId: "c",
    state: newToolState(),
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ls", () => {
  test("dirs first with slash, project-relative", async () => {
    const out = await textOf(ls, { path: "src" });
    expect(out.text).toBe("src/a.py\nsrc/b.py");
    expect((await textOf(ls, {})).text.split("\n")[0]).toBe("node_modules/");
  });

  test("not a directory", async () => {
    expect((await textOf(ls, { path: "src/a.py" })).isError).toBe(true);
  });
});

describe("read_file", () => {
  test("numbered lines and marks the file as seen", async () => {
    const out = await textOf(readFile, { file_path: "src/a.py" });
    expect(out.text).toBe("     1\tdef main():\n     2\t    return 1");
    expect(ctx.state.seen.has(ctx.workspace.rel(ctx.workspace.resolve("src/a.py")))).toBe(true);
  });

  test("offset and limit with a continuation hint", async () => {
    writeFileSync(join(dir, "long.txt"), Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n"));
    const out = await textOf(readFile, { file_path: "long.txt", offset: 2, limit: 3 });
    expect(out.text).toBe("     3\tl2\n     4\tl3\n     5\tl4\n… 5 more lines; read again with offset=5");
  });

  test("offset past the end", async () => {
    const out = await textOf(readFile, { file_path: "src/a.py", offset: 9 });
    expect(out.text).toContain("past the end");
  });

  test("binary file refused, image returned as image", async () => {
    expect((await textOf(readFile, { file_path: "bin.dat" })).isError).toBe(true);
    const img = await readFile.invoke(ctx, { file_path: "img.png" });
    expect(img.content[0]).toMatchObject({ type: "image", media_type: "image/png" });
  });

  test("missing file and outside path are error results", async () => {
    expect((await textOf(readFile, { file_path: "nope.txt" })).text).toContain("file not found");
    expect((await textOf(readFile, { file_path: "../x" })).text).toContain("outside the project");
  });
});

describe("glob", () => {
  test("newest first, ignored dirs skipped", async () => {
    utimesSync(join(dir, "src", "a.py"), 1000, 1000);
    const out = await textOf(glob, { pattern: "**/*.py" });
    expect(out.text).toBe("src/b.py\nsrc/a.py");
  });

  test("no matches", async () => {
    expect((await textOf(glob, { pattern: "*.rs" })).text).toBe("no matches");
  });
});

describe("grep", () => {
  test("files_with_matches skips ignored dirs and binaries", async () => {
    expect((await textOf(grep, { pattern: "main" })).text).toBe("src/a.py\nsrc/b.py");
  });

  test("content mode with line numbers, sorted", async () => {
    const out = await textOf(grep, { pattern: "main", output_mode: "content" });
    expect(out.text).toBe("src/a.py:1:def main():\nsrc/b.py:2:y = main()");
  });

  test("count mode and glob filter", async () => {
    const out = await textOf(grep, { pattern: "=", output_mode: "count", glob: "b.*" });
    expect(out.text).toBe("src/b.py:2");
  });

  test("an explicitly named ignored dir is searched", async () => {
    expect((await textOf(grep, { pattern: "main", path: "node_modules" })).text).toBe(
      "node_modules/pkg/i.js",
    );
  });

  test("invalid regex", async () => {
    expect((await textOf(grep, { pattern: "(" })).text).toContain("invalid regex");
  });
});
```

Run: `bun test packages/core/test/tools-read.test.ts`
Expected: FAIL — инструменты не экспортированы.

- [ ] **Step 2: Реализация**

`packages/core/src/tools/files.ts`:
```ts
import { readFile as readBytes, readdir, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { z } from "zod";
import { Workspace } from "../workspace.ts";
import { defineTool, fail, ok } from "./base.ts";

export const READ_LIMIT = 100;
export const READ_BUDGET = 40_000;
export const LINE_CLIP = 2_000;
export const MAX_RESULTS = 200;
export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** Как Python `str.splitlines()` для \n, \r\n и \r. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const isBinary = (data: Uint8Array) => data.subarray(0, 8192).includes(0);
const extension = (path: string) => {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "" : path.slice(dot).toLowerCase();
};
const moreLine = (total: number) => (total > MAX_RESULTS ? `\n… ${total - MAX_RESULTS} more` : "");

export const ls = defineTool({
  name: "ls",
  description: "List a directory (directories end with /).",
  params: z.object({ path: z.string().default(".").describe("Directory relative to the project root.") }),
  async run({ path }, { workspace }) {
    const target = workspace.resolve(path);
    const info = await stat(target).catch(() => null);
    if (!info?.isDirectory()) return fail(`not a directory: ${path}`);
    const entries = await readdir(target, { withFileTypes: true });
    entries.sort(
      (a, b) =>
        Number(b.isDirectory()) - Number(a.isDirectory()) ||
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    );
    const rows = entries.map((e) => {
      const rel = workspace.rel(join(target, e.name));
      return e.isDirectory() ? `${rel}/` : rel;
    });
    return ok(rows.join("\n") || "(empty directory)", `${rows.length} entries`);
  },
});

export const readFile = defineTool({
  name: "read_file",
  description: "Read a text file with line numbers, or an image.",
  params: z.object({
    file_path: z.string().describe("File relative to the project root."),
    offset: z.number().int().min(0).default(0).describe("First line to read (0-based)."),
    limit: z.number().int().min(1).default(READ_LIMIT).describe("Maximum number of lines."),
  }),
  async run({ file_path, offset, limit }, { workspace, state }) {
    const target = workspace.resolve(file_path);
    const rel = workspace.rel(target);
    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) return fail(`file not found: ${rel}`);
    const data = await readBytes(target);
    const media = IMAGE_TYPES[extension(target)];
    if (media) {
      state.seen.add(rel);
      return {
        content: [{ type: "image", media_type: media, data: data.toString("base64") }],
        isError: false,
        detail: `image ${rel}`,
      };
    }
    if (isBinary(data)) return fail(`${rel} is a binary file`);
    const lines = splitLines(new TextDecoder().decode(data));
    state.seen.add(rel);
    if (lines.length === 0) return ok("(empty file)", rel);
    if (offset >= lines.length) {
      return ok(
        `(offset ${offset} is past the end: the file has only ${lines.length} lines)`,
        `${rel} (${lines.length} lines)`,
      );
    }
    const out: string[] = [];
    let used = 0;
    let end = offset;
    for (let n = offset; n < Math.min(lines.length, offset + limit); n++) {
      let line = lines[n] ?? "";
      if (line.length > LINE_CLIP) line = `${line.slice(0, LINE_CLIP)} … [line clipped]`;
      const row = `${String(n + 1).padStart(6)}\t${line}`;
      if (used + row.length > READ_BUDGET && out.length > 0) break;
      out.push(row);
      used += row.length + 1;
      end = n + 1;
    }
    if (end < lines.length) {
      out.push(`… ${lines.length - end} more lines; read again with offset=${end}`);
    }
    return ok(out.join("\n"), `${rel} ${offset + 1}-${end}`);
  },
});

export const glob = defineTool({
  name: "glob",
  description: "Find files by glob pattern, newest first.",
  params: z.object({
    pattern: z.string().describe('Glob such as "**/*.ts".'),
    path: z.string().default(".").describe("Directory to search from."),
  }),
  async run({ pattern, path }, { workspace }) {
    const base = workspace.resolve(path);
    const hits: Array<{ mtime: number; rel: string }> = [];
    for await (const found of new Bun.Glob(pattern).scan({ cwd: base, onlyFiles: true, dot: true })) {
      let rel: string;
      try {
        rel = workspace.rel(join(base, found));
      } catch {
        continue; // шаблон с ".." увёл наружу — молча пропускаем
      }
      if (Workspace.ignored(rel)) continue;
      const info = await stat(join(base, found));
      hits.push({ mtime: info.mtimeMs, rel });
    }
    hits.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
    const rows = hits.slice(0, MAX_RESULTS).map((h) => h.rel);
    return ok(rows.length ? rows.join("\n") + moreLine(hits.length) : "no matches", `${hits.length} files`);
  },
});

export const grep = defineTool({
  name: "grep",
  description: "Search file contents with a JavaScript regular expression.",
  params: z.object({
    pattern: z.string().describe("Regular expression (JavaScript syntax)."),
    path: z.string().default(".").describe("File or directory to search."),
    glob: z.string().optional().describe('Only files whose name matches this glob (e.g. "*.ts").'),
    output_mode: z
      .enum(["files_with_matches", "content", "count"])
      .default("files_with_matches")
      .describe("files_with_matches, content (path:line:text) or count."),
    max_count: z.number().int().positive().optional().describe("Maximum matches per file."),
  }),
  async run(args, { workspace }) {
    let regex: RegExp;
    try {
      regex = new RegExp(args.pattern);
    } catch (err) {
      return fail(`invalid regex: ${(err as Error).message}`);
    }
    const base = workspace.resolve(args.path);
    const info = await stat(base).catch(() => null);
    if (!info) return fail(`not found: ${args.path}`);
    const nameFilter = args.glob ? new Bun.Glob(args.glob) : null;
    const files = info.isFile() ? [base as string] : await walk(base);
    const rows: Array<{ rel: string; line: number; text: string }> = [];
    for (const file of files) {
      if (nameFilter && !nameFilter.match(basename(file))) continue;
      const data = await readBytes(file).catch(() => null);
      if (!data || isBinary(data)) continue;
      const rel = workspace.rel(file);
      let hits = 0;
      const lines = splitLines(new TextDecoder().decode(data));
      for (let n = 0; n < lines.length; n++) {
        const line = lines[n] ?? "";
        if (!regex.test(line)) continue;
        hits++;
        if (args.output_mode === "content") rows.push({ rel, line: n + 1, text: line.slice(0, LINE_CLIP) });
        if (args.max_count && hits >= args.max_count) break;
      }
      if (hits === 0) continue;
      if (args.output_mode === "files_with_matches") rows.push({ rel, line: 0, text: "" });
      if (args.output_mode === "count") rows.push({ rel, line: 0, text: String(hits) });
    }
    rows.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line);
    const lines = rows.map((r) =>
      args.output_mode === "content"
        ? `${r.rel}:${r.line}:${r.text}`
        : args.output_mode === "count"
          ? `${r.rel}:${r.text}`
          : r.rel,
    );
    const shown = lines.slice(0, MAX_RESULTS);
    return ok(shown.length ? shown.join("\n") + moreLine(lines.length) : "no matches", `${lines.length} results`);
  },
});

/**
 * Все файлы под `base`. Явно названный каталог ищется всегда; IGNORED_DIRS
 * отсекают только то, что найдено ниже него.
 */
async function walk(base: string): Promise<string[]> {
  const out: string[] = [];
  for await (const found of new Bun.Glob("**/*").scan({ cwd: base, onlyFiles: true, dot: true })) {
    const below = relative(base, join(base, found)).split(sep).join("/");
    if (Workspace.ignored(below)) continue;
    out.push(join(base, found));
  }
  return out.sort();
}
```

`packages/core/src/index.ts` — добавить:
```ts
export * from "./tools/files.ts";
```

- [ ] **Step 3: Проверка**

Run: `bun run check`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(core): read-only file tools ls, read_file, glob, grep" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Мутирующие инструменты (`write_file`, `edit_file`, `delete`) и `execute`

Python-источник: `tools/files.py` (CRLF), `tools/shell.py`. JS-ловушка: `String.prototype.replace` понимает `$&`, `$1`, `$$` в строке замены — заменять только через `split/join` или `slice`.

**Files:**
- Create: `packages/core/src/tools/write.ts`, `packages/core/src/tools/shell.ts`, `packages/core/src/tools/builtin.ts`
- Modify: `packages/core/src/index.ts`, `packages/core/src/workspace.ts` (+ `resolveEntry`)
- Test: `packages/core/test/tools-write.test.ts`, `packages/core/test/workspace.test.ts`

**Interfaces:**
- Consumes: `defineTool`, `ok`, `fail`, `runCommand`, `splitLines`.
- Produces: `Workspace.resolveEntry(path: string): AbsPath`; `writeFile` (`write_file`), `editFile` (`edit_file`), `deleteTool` (`delete`), `execute`: `Tool`; `builtinTools(): Tool[]` (ls, read_file, glob, grep, write_file, edit_file, delete, execute); `DEFAULT_EXEC_TIMEOUT_S = 120`, `MAX_EXEC_TIMEOUT_S = 600`.

- [ ] **Step 1: Падающие тесты**

`packages/core/test/tools-write.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Tool,
  type ToolContext,
  Workspace,
  deleteTool,
  editFile,
  execute,
  newToolState,
  readFile,
  writeFile,
} from "@luna/core";

let dir: string;
let ctx: ToolContext;
const run = async (tool: Tool, args: Record<string, unknown>) => {
  const out = await tool.invoke(ctx, args);
  return { ...out, text: out.content.map((p) => (p.type === "text" ? p.text : "")).join("") };
};
const read = (p: string) => readFileSync(join(dir, p), "utf8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "правки-"));
  ctx = {
    workspace: new Workspace(dir),
    signal: new AbortController().signal,
    sessionId: "s",
    callId: "c",
    state: newToolState(),
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("write_file", () => {
  test("creates a new file with parent dirs", async () => {
    expect((await run(writeFile, { file_path: "a/b/c.txt", content: "hi\n" })).isError).toBe(false);
    expect(read("a/b/c.txt")).toBe("hi\n");
  });

  test("refuses to overwrite a file it has not read", async () => {
    writeFileSync(join(dir, "x.txt"), "old");
    expect((await run(writeFile, { file_path: "x.txt", content: "new" })).text).toContain("read it first");
    await run(readFile, { file_path: "x.txt" });
    expect((await run(writeFile, { file_path: "x.txt", content: "new" })).isError).toBe(false);
  });

  test("keeps CRLF of an existing file", async () => {
    writeFileSync(join(dir, "w.txt"), "a\r\nb\r\n");
    await run(readFile, { file_path: "w.txt" });
    await run(writeFile, { file_path: "w.txt", content: "x\ny\n" });
    expect(read("w.txt")).toBe("x\r\ny\r\n");
  });

  test("describe names the file and line count", () => {
    expect(writeFile.describe({ file_path: "a.ts", content: "1\n2\n" })).toBe("write a.ts (2 lines)");
  });
});

describe("edit_file", () => {
  beforeEach(() => writeFileSync(join(dir, "e.py"), "a = 1\nb = 1\n"));

  test("unique replacement", async () => {
    expect((await run(editFile, { file_path: "e.py", old_string: "a = 1", new_string: "a = 2" })).text).toBe(
      "edited e.py (1 replacement)",
    );
    expect(read("e.py")).toBe("a = 2\nb = 1\n");
  });

  test("ambiguous without replace_all, all with it", async () => {
    expect((await run(editFile, { file_path: "e.py", old_string: "= 1", new_string: "= 3" })).text).toContain(
      "occurs 2 times",
    );
    await run(editFile, { file_path: "e.py", old_string: "= 1", new_string: "= 3", replace_all: true });
    expect(read("e.py")).toBe("a = 3\nb = 3\n");
  });

  test("not found and identical strings", async () => {
    expect((await run(editFile, { file_path: "e.py", old_string: "zzz", new_string: "y" })).text).toContain(
      "not found",
    );
    expect((await run(editFile, { file_path: "e.py", old_string: "a", new_string: "a" })).text).toContain(
      "identical",
    );
  });

  test("dollar patterns in new_string are inserted literally", async () => {
    await run(editFile, { file_path: "e.py", old_string: "a = 1", new_string: "a = '$&$1$$'" });
    await run(editFile, { file_path: "e.py", old_string: "b = 1", new_string: "b = '$&'", replace_all: true });
    expect(read("e.py")).toBe("a = '$&$1$$'\nb = '$&'\n");
  });

  test("multi-line edit in a CRLF file keeps CRLF", async () => {
    writeFileSync(join(dir, "c.txt"), "one\r\ntwo\r\nthree\r\n");
    await run(editFile, { file_path: "c.txt", old_string: "one\ntwo", new_string: "1\n2\n2.5" });
    expect(read("c.txt")).toBe("1\r\n2\r\n2.5\r\nthree\r\n");
  });

  test("BOM is preserved", async () => {
    writeFileSync(join(dir, "bom.txt"), "\uFEFFhello\n");
    await run(editFile, { file_path: "bom.txt", old_string: "hello", new_string: "привет" });
    expect(readFileSync(join(dir, "bom.txt"))[0]).toBe(0xef);
    expect(read("bom.txt")).toBe("\uFEFFпривет\n");
  });

  test("non-UTF-8 file is refused", async () => {
    writeFileSync(join(dir, "cp.txt"), Buffer.from([0xcf, 0xf0, 0xe8]));
    expect((await run(editFile, { file_path: "cp.txt", old_string: "x", new_string: "y" })).text).toContain(
      "not UTF-8",
    );
  });
});

describe("delete", () => {
  test("file, directory, root refused, missing", async () => {
    writeFileSync(join(dir, "f.txt"), "x");
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "g.txt"), "x");
    expect((await run(deleteTool, { file_path: "f.txt" })).isError).toBe(false);
    expect((await run(deleteTool, { file_path: "d" })).isError).toBe(false);
    expect(existsSync(join(dir, "d"))).toBe(false);
    expect((await run(deleteTool, { file_path: "." })).text).toContain("refusing");
    expect((await run(deleteTool, { file_path: "nope" })).text).toContain("not found");
  });

  test.if(process.platform !== "win32")("a symlink to a directory removes only the link", async () => {
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real", "k.txt"), "keep");
    symlinkSync(join(dir, "real"), join(dir, "link"));
    await run(deleteTool, { file_path: "link" });
    expect(existsSync(join(dir, "link"))).toBe(false);
    expect(existsSync(join(dir, "real", "k.txt"))).toBe(true);
  });
});

describe("execute", () => {
  test("output with exit code, cwd is the project root", async () => {
    writeFileSync(join(dir, "marker.txt"), "");
    const out = await run(execute, { command: "ls" });
    expect(out.text).toContain("marker.txt");
    expect(out.text).toEndWith("[exit code 0]");
    expect(out.detail).toBe("ran ls");
  });

  test("non-zero exit is an error result", async () => {
    const out = await run(execute, { command: "echo bad; exit 2" });
    expect(out).toMatchObject({ isError: true, detail: "exit 2: echo bad; exit 2" });
  });

  test("timeout must be positive; timed out command reported", async () => {
    expect((await run(execute, { command: "true", timeout: 0 })).text).toContain("invalid arguments");
    const out = await run(execute, { command: "sleep 10", timeout: 1 });
    expect(out.text).toContain("timed out after 1s");
  });

  test("describe shows the command", () => {
    expect(execute.describe({ command: "rm -rf build" })).toBe("$ rm -rf build");
  });
});
```

Run: `bun test packages/core/test/tools-write.test.ts`
Expected: FAIL.

- [ ] **Step 2: Реализация правок**

`packages/core/src/tools/write.ts`:
```ts
import { lstat, mkdir, readFile as readBytes, rm, stat, writeFile as writeBytes } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { defineTool, fail, ok } from "./base.ts";
import { splitLines } from "./files.ts";

const usesCrlf = (text: string) => text.includes("\r\n");
const toCrlf = (text: string) => text.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n");
const countOf = (text: string, part: string) => (part ? text.split(part).length - 1 : 0);
const encode = (text: string) => new TextEncoder().encode(text);
/** Строгое UTF-8, BOM остаётся в тексте и записывается обратно. */
const decodeStrict = (data: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);

/** Строка, где стоит первое совпадение `old`, заканчивается на CRLF? */
function matchLineIsCrlf(text: string, old: string): boolean {
  const pos = text.indexOf(old);
  if (pos < 0) return false;
  let after = text.indexOf("\n", pos + old.length);
  if (after === -1) after = text.lastIndexOf("\n", pos);
  return after > 0 && text[after - 1] === "\r";
}

export const writeFile = defineTool({
  name: "write_file",
  description: "Create a file, or overwrite one you have already read.",
  params: z.object({
    file_path: z.string().describe("File relative to the project root."),
    content: z.string().describe("Full new content."),
  }),
  mutating: true,
  describe: (a) => `write ${a.file_path} (${splitLines(a.content).length} lines)`,
  async run({ file_path, content }, { workspace, state }) {
    const target = workspace.resolve(file_path);
    const rel = workspace.rel(target);
    const info = await stat(target).catch(() => null);
    if (info?.isDirectory()) return fail(`${rel} is a directory`);
    if (info && !state.seen.has(rel)) {
      return fail(`${rel} already exists — read it first, then edit_file or write_file`);
    }
    let body = content;
    if (info?.isFile() && usesCrlf(new TextDecoder().decode(await readBytes(target)))) {
      body = toCrlf(content);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeBytes(target, encode(body));
    state.seen.add(rel);
    return ok(`wrote ${rel} (${splitLines(content).length} lines)`, `wrote ${rel}`);
  },
});

export const editFile = defineTool({
  name: "edit_file",
  description: "Replace exact text in a file.",
  params: z.object({
    file_path: z.string().describe("File relative to the project root."),
    old_string: z.string().describe("Exact text to replace; must be unique unless replace_all."),
    new_string: z.string().describe("Replacement text."),
    replace_all: z.boolean().default(false).describe("Replace every occurrence."),
  }),
  mutating: true,
  describe: (a) =>
    `edit ${a.file_path}: replace ${splitLines(a.old_string).length} line(s) with ${splitLines(a.new_string).length}${a.replace_all ? " (all occurrences)" : ""}\n--- old\n${a.old_string}\n+++ new\n${a.new_string}`,
  async run(args, { workspace, state }) {
    const target = workspace.resolve(args.file_path);
    const rel = workspace.rel(target);
    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) return fail(`file not found: ${rel}`);
    if (args.old_string === args.new_string) return fail("old_string and new_string are identical");
    let text: string;
    try {
      text = decodeStrict(await readBytes(target));
    } catch {
      return fail(`${rel} is not UTF-8 text; edit it with execute instead`);
    }
    let oldText = args.old_string;
    let newText = args.new_string;
    if (usesCrlf(text)) {
      if (oldText.includes("\n")) {
        if (countOf(text, toCrlf(oldText)) > 0) {
          oldText = toCrlf(oldText);
          newText = toCrlf(newText);
        }
      } else if (newText.includes("\n") && matchLineIsCrlf(text, oldText)) {
        newText = toCrlf(newText);
      }
    }
    const count = countOf(text, oldText);
    if (count === 0) return fail(`old_string not found in ${rel}`);
    if (count > 1 && !args.replace_all) {
      return fail(`old_string occurs ${count} times in ${rel}; add context to make it unique or set replace_all`);
    }
    // Без String.replace: в нём `$&`, `$1`, `$$` — шаблоны, а нам нужен буквальный текст.
    const updated = args.replace_all
      ? text.split(oldText).join(newText)
      : (() => {
          const at = text.indexOf(oldText);
          return text.slice(0, at) + newText + text.slice(at + oldText.length);
        })();
    await writeBytes(target, encode(updated));
    state.seen.add(rel);
    const n = args.replace_all ? count : 1;
    return ok(`edited ${rel} (${n} replacement${n > 1 ? "s" : ""})`, `edited ${rel}`);
  },
});

export const deleteTool = defineTool({
  name: "delete",
  description: "Delete a file or directory.",
  params: z.object({ file_path: z.string().describe("Path relative to the project root.") }),
  mutating: true,
  describe: (a) => `delete ${a.file_path}`,
  async run({ file_path }, { workspace, state }) {
    // resolveEntry: симлинк удаляется сам, а не каталог, на который он указывает
    const target = workspace.resolveEntry(file_path);
    if (target === workspace.root) return fail("refusing to delete the project root");
    const rel = workspace.rel(target);
    const info = await lstat(target).catch(() => null);
    if (!info) return fail(`not found: ${rel}`);
    await rm(target, { recursive: info.isDirectory() && !info.isSymbolicLink(), force: true });
    state.seen.delete(rel);
    return ok(`deleted ${rel}`, `deleted ${rel}`);
  },
});
```

`workspace.resolve("link")` раскрывает симлинк, поэтому `deleteTool` выше использует `resolveEntry` — путь **без** раскрытия последнего компонента. Добавить этот метод в `Workspace`:
```ts
  /** Как resolve, но последний компонент пути не раскрывается (для delete симлинка). */
  resolveEntry(path: string): AbsPath {
    const parent = this.resolve(join(path, ".."));
    const name = basename(path.replaceAll("\\", "/").replace(/\/+$/, ""));
    if (name === "" || name === "." || name === "..") return this.resolve(path);
    const entry = join(parent, name);
    if (!this.under(entry)) throw this.outside(path);
    return entry as AbsPath;
  }
```
(импортировать `basename` в `workspace.ts`; в **Produces** задачи 4 он появляется здесь, в задаче 9). В тест `workspace.test.ts` добавить:
```ts
  test.if(posix)("resolveEntry keeps a symlink unresolved", () => {
    symlinkSync(join(dir, "src"), join(dir, "lnk"));
    expect(ws.resolveEntry("lnk")).toBe(join(ws.root, "lnk") as never);
  });
```

- [ ] **Step 3: `execute` и набор встроенных инструментов**

`packages/core/src/tools/shell.ts`:
```ts
import { z } from "zod";
import { runCommand } from "../platform/process.ts";
import { defineTool } from "./base.ts";

export const DEFAULT_EXEC_TIMEOUT_S = 120;
export const MAX_EXEC_TIMEOUT_S = 600;

export const execute = defineTool({
  name: "execute",
  description: "Run a shell command in the project directory (sh; Git Bash on Windows).",
  params: z.object({
    command: z.string().min(1).describe("Shell command line."),
    timeout: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_EXEC_TIMEOUT_S)
      .describe(`Seconds before the command is killed (max ${MAX_EXEC_TIMEOUT_S}).`),
  }),
  mutating: true,
  describe: (a) => `$ ${a.command}`,
  async run({ command, timeout }, { workspace, signal }) {
    const seconds = Math.min(timeout, MAX_EXEC_TIMEOUT_S);
    const result = await runCommand(command, { cwd: workspace.root, timeoutMs: seconds * 1000, signal });
    let text = `${result.output.trimEnd()}\n[exit code ${result.exitCode ?? "none"}]`.trimStart();
    if (result.timedOut) text += `\n[timed out after ${seconds}s]`;
    if (result.aborted) text += "\n[cancelled by the user]";
    const first = (command.trim().split("\n")[0] ?? "").slice(0, 60);
    const failed = result.exitCode !== 0 || result.timedOut || result.aborted;
    return {
      content: [{ type: "text", text }],
      isError: failed,
      detail: failed ? `exit ${result.exitCode ?? "none"}: ${first}` : `ran ${first}`,
    };
  },
});
```

`packages/core/src/tools/builtin.ts`:
```ts
import type { Tool } from "./base.ts";
import { glob, grep, ls, readFile } from "./files.ts";
import { execute } from "./shell.ts";
import { deleteTool, editFile, writeFile } from "./write.ts";

export function builtinTools(): Tool[] {
  return [ls, readFile, glob, grep, writeFile, editFile, deleteTool, execute];
}
```

`packages/core/src/index.ts` — добавить:
```ts
export * from "./tools/builtin.ts";
export * from "./tools/shell.ts";
export * from "./tools/write.ts";
```

- [ ] **Step 4: Проверка**

Run: `bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(core): write_file/edit_file/delete (CRLF, BOM, literal \$ patterns) and execute" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 10: Поток модели — типы, `StreamAccumulator`, ретраи, `FakeProvider`

Python-источник: `providers/base.py` (`ModelRequest`, `with_retries`, `error_from_response`, `StreamAccumulator`), `providers/fake.py`, `loop.py::readable_error`.

**Files:**
- Create: `packages/core/src/providers/types.ts`, `packages/core/src/providers/accumulator.ts`, `packages/core/src/providers/retry.ts`, `packages/core/src/providers/fake.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/providers-base.test.ts`

**Interfaces:**
- Consumes: `ProviderError`, `Message`, `Usage`, `ToolSpec`, `assertNever`.
- Produces:
  - `type StopReason = "end" | "tool_use" | "max_tokens" | "refusal"`
  - `type ModelEvent = {type:"text_delta"; text} | {type:"thinking_delta"; text; signature?: string | undefined} | {type:"tool_call_start"; index; id; name; extra?: Record<string, unknown> | undefined} | {type:"tool_call_delta"; index; argsJson} | {type:"usage"; usage: Usage} | {type:"stop"; reason: StopReason}`
  - `interface ModelRequest { model; system; messages: Message[]; tools: ToolSpec[]; maxTokens?: number | undefined; temperature?: number | undefined; reasoning?: "low"|"medium"|"high" | undefined; cache: boolean; signal: AbortSignal }`
  - `interface Provider { readonly name: string; stream(request: ModelRequest): AsyncIterable<ModelEvent> }`
  - `class StreamAccumulator { constructor(providerName: string); usage: Usage; stopReason: StopReason; feed(e: ModelEvent): void; message(): Message }`
  - `interface RetryPolicy { attempts; baseDelayMs; maxDelayMs; rateLimit: boolean }`, `DEFAULT_RETRY`, `MAX_RETRY_AFTER_S = 300`, `type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>`, `withRetries(open, policy, sleep?, signal?)`, `errorFromResponse(status, body, headers: Headers): ProviderError`, `malformed(detail): ProviderError`, `readableError(err, providerName): string`
  - `class FakeProvider implements Provider { constructor(script: ScriptItem[]); requests: ModelRequest[]; static text(t): Message; static call(name, args, id?): Message }`, `type ScriptItem = Message | Array<ModelEvent | Error>`

- [ ] **Step 1: Падающие тесты**

`packages/core/test/providers-base.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import {
  FakeProvider,
  type ModelEvent,
  ProviderError,
  StreamAccumulator,
  errorFromResponse,
  readableError,
  withRetries,
} from "@luna/core";
import { emptyUsage } from "@luna/protocol";

async function collect(it: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const noSleep = async () => {};

describe("StreamAccumulator", () => {
  test("assembles text, thinking and tool calls in order", () => {
    const acc = new StreamAccumulator("anthropic");
    const events: ModelEvent[] = [
      { type: "thinking_delta", text: "hm" },
      { type: "thinking_delta", text: "m", signature: "sig" },
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      { type: "tool_call_start", index: 0, id: "c1", name: "ls" },
      { type: "tool_call_delta", index: 0, argsJson: '{"pa' },
      { type: "tool_call_delta", index: 0, argsJson: 'th":"."}' },
      { type: "usage", usage: { ...emptyUsage(), input: 3 } },
      { type: "usage", usage: { ...emptyUsage(), output: 2 } },
      { type: "stop", reason: "tool_use" },
    ];
    for (const e of events) acc.feed(e);
    expect(acc.message().content).toEqual([
      { type: "thinking", text: "hmm", signature: "sig", provider: "anthropic" },
      { type: "text", text: "Hello" },
      { type: "tool_call", id: "c1", name: "ls", args: { path: "." }, extra: {} },
    ]);
    expect(acc.usage).toMatchObject({ input: 3, output: 2 });
    expect(acc.stopReason).toBe("tool_use");
  });

  test("invalid JSON args are kept for the model to see", () => {
    const acc = new StreamAccumulator("x");
    acc.feed({ type: "tool_call_start", index: 0, id: "c", name: "ls" });
    acc.feed({ type: "tool_call_delta", index: 0, argsJson: "{oops" });
    expect(acc.message().content[0]).toMatchObject({ args: { __invalid_json__: "{oops" } });
  });

  test("args for a call that never started are malformed", () => {
    const acc = new StreamAccumulator("x");
    expect(() => acc.feed({ type: "tool_call_delta", index: 3, argsJson: "{}" })).toThrow(ProviderError);
  });
});

describe("withRetries", () => {
  test("retries a retryable error before the first event", async () => {
    let calls = 0;
    const open = async function* (): AsyncGenerator<ModelEvent> {
      calls++;
      if (calls === 1) throw new ProviderError("busy", "server", 503);
      yield { type: "text_delta", text: "ok" };
    };
    const events = await collect(withRetries(open, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, noSleep));
    expect(events).toEqual([{ type: "text_delta", text: "ok" }]);
    expect(calls).toBe(2);
  });

  test("never retries after output started", async () => {
    let calls = 0;
    const open = async function* (): AsyncGenerator<ModelEvent> {
      calls++;
      yield { type: "text_delta", text: "partial" };
      throw new ProviderError("cut", "network");
    };
    await expect(collect(withRetries(open, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, noSleep))).rejects.toThrow("cut");
    expect(calls).toBe(1);
  });

  test("rate limits go to the caller when rateLimit is false; Retry-After is honoured", async () => {
    const delays: number[] = [];
    const sleep = async (ms: number) => {
      delays.push(ms);
    };
    const failing = async function* (): AsyncGenerator<ModelEvent> {
      throw new ProviderError("slow down", "rate_limit", 429, 7);
    };
    await expect(collect(withRetries(failing, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: false }, sleep))).rejects.toThrow();
    expect(delays).toEqual([]);
    await expect(collect(withRetries(failing, { attempts: 2, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, sleep))).rejects.toThrow();
    expect(delays).toEqual([7000]);
  });

  test("auth errors are not retried", async () => {
    let calls = 0;
    const open = async function* (): AsyncGenerator<ModelEvent> {
      calls++;
      throw new ProviderError("bad key", "auth", 401);
    };
    await expect(collect(withRetries(open, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, noSleep))).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("errorFromResponse", () => {
  const h = (init: Record<string, string> = {}) => new Headers(init);
  test.each([
    [401, '{"error":{"message":"bad key"}}', "auth"],
    [429, "{}", "rate_limit"],
    [400, '{"error":{"message":"This model\'s maximum context length is 8k"}}', "context_length"],
    [400, '{"error":"nope"}', "bad_request"],
    [502, "gateway", "server"],
  ])("%i → %s", (status, body, kind) => {
    expect(errorFromResponse(status, body, h()).kind).toBe(kind as never);
  });

  test("message and Retry-After", () => {
    const err = errorFromResponse(429, '{"error":{"message":"slow"}}', h({ "retry-after": "12" }));
    expect(err.message).toBe("HTTP 429: slow");
    expect(err.retryAfter).toBe(12);
  });
});

test("readableError explains auth", () => {
  expect(readableError(new ProviderError("x", "auth"), "deepseek")).toContain("luna config set-key deepseek");
});

describe("FakeProvider", () => {
  test("replays the script and records requests", async () => {
    const fake = new FakeProvider([FakeProvider.call("ls", { path: "." }), FakeProvider.text("done")]);
    const req = { model: "m", system: "", messages: [], tools: [], cache: false, signal: new AbortController().signal };
    const first = await collect(fake.stream(req));
    expect(first.map((e) => e.type)).toEqual(["tool_call_start", "tool_call_delta", "usage", "stop"]);
    expect(first.at(-1)).toEqual({ type: "stop", reason: "tool_use" });
    const second = await collect(fake.stream(req));
    expect(second[0]).toEqual({ type: "text_delta", text: "done" });
    expect(fake.requests).toHaveLength(2);
  });

  test("raises scripted errors", async () => {
    const fake = new FakeProvider([[new ProviderError("down", "server")]]);
    const req = { model: "m", system: "", messages: [], tools: [], cache: false, signal: new AbortController().signal };
    await expect(collect(fake.stream(req))).rejects.toThrow("down");
  });
});
```

Run: `bun test packages/core/test/providers-base.test.ts`
Expected: FAIL.

- [ ] **Step 2: Типы и аккумулятор**

`packages/core/src/providers/types.ts`:
```ts
import type { Message, Usage } from "@luna/protocol";
import type { ToolSpec } from "../tools/base.ts";

export type StopReason = "end" | "tool_use" | "max_tokens" | "refusal";

/** Что адаптер провайдера отдаёт из потока модели. */
export type ModelEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string; signature?: string | undefined }
  | {
      type: "tool_call_start";
      index: number;
      id: string;
      name: string;
      extra?: Record<string, unknown> | undefined;
    }
  | { type: "tool_call_delta"; index: number; argsJson: string }
  | { type: "usage"; usage: Usage }
  | { type: "stop"; reason: StopReason };

export interface ModelRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  reasoning?: "low" | "medium" | "high" | undefined;
  cache: boolean;
  /** Отмена хода обрывает HTTP-запрос. */
  signal: AbortSignal;
}

export interface Provider {
  readonly name: string;
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
}
```

`packages/core/src/providers/accumulator.ts`:
```ts
import { type Block, type Message, type Usage, addUsage, assertNever, assistantMessage, emptyUsage } from "@luna/protocol";
import { malformed } from "./retry.ts";
import type { ModelEvent, StopReason } from "./types.ts";

type Segment =
  | { kind: "text"; parts: string[] }
  | { kind: "thinking"; parts: string[]; signature: string | null }
  | { kind: "call"; id: string; name: string; args: string[]; extra: Record<string, unknown> };

/** Собирает события модели в сообщение ассистента, сохраняя порядок блоков. */
export class StreamAccumulator {
  usage: Usage = emptyUsage();
  stopReason: StopReason = "end";
  private readonly segments: Segment[] = [];
  private readonly calls = new Map<number, Extract<Segment, { kind: "call" }>>();

  constructor(private readonly providerName: string) {}

  feed(event: ModelEvent): void {
    const last = this.segments.at(-1);
    switch (event.type) {
      case "text_delta":
        if (last?.kind === "text") last.parts.push(event.text);
        else this.segments.push({ kind: "text", parts: [event.text] });
        return;
      case "thinking_delta":
        if (last?.kind === "thinking" && last.signature === null) {
          last.parts.push(event.text);
          last.signature = event.signature ?? null;
        } else {
          this.segments.push({ kind: "thinking", parts: [event.text], signature: event.signature ?? null });
        }
        return;
      case "tool_call_start": {
        const call: Extract<Segment, { kind: "call" }> = {
          kind: "call",
          id: event.id,
          name: event.name,
          args: [],
          extra: { ...(event.extra ?? {}) },
        };
        this.calls.set(event.index, call);
        this.segments.push(call);
        return;
      }
      case "tool_call_delta": {
        const call = this.calls.get(event.index);
        if (!call) throw malformed(`arguments for tool call ${event.index}, which never started`);
        call.args.push(event.argsJson);
        return;
      }
      case "usage":
        this.usage = addUsage(this.usage, event.usage);
        return;
      case "stop":
        this.stopReason = event.reason;
        return;
      default:
        assertNever(event, "model event");
    }
  }

  message(): Message {
    const blocks: Block[] = this.segments.map((seg): Block => {
      switch (seg.kind) {
        case "text":
          return { type: "text", text: seg.parts.join("") };
        case "thinking":
          return { type: "thinking", text: seg.parts.join(""), signature: seg.signature, provider: this.providerName };
        case "call":
          return { type: "tool_call", id: seg.id, name: seg.name, args: parseArgs(seg.args.join("")), extra: seg.extra };
        default:
          return assertNever(seg, "segment");
      }
    });
    return assistantMessage(blocks);
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  const text = raw || "{}";
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // ниже вернём сырой текст
  }
  return { __invalid_json__: text };
}
```

- [ ] **Step 3: Ретраи, ошибки, FakeProvider**

`packages/core/src/providers/retry.ts`:
```ts
import { ProviderError, type ProviderErrorKind } from "../errors.ts";
import type { ModelEvent } from "./types.ts";

export interface RetryPolicy {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** false — 429 отдаются вызывающему (общий rate gate фазы 2 должен видеть каждую попытку). */
  rateLimit: boolean;
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 3, baseDelayMs: 1000, maxDelayMs: 30_000, rateLimit: true };
export const MAX_RETRY_AFTER_S = 300;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const defaultSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/** Повторяет только ошибки до первого события: потом повтор продублировал бы показанный текст. */
export async function* withRetries(
  open: () => AsyncIterable<ModelEvent>,
  policy: RetryPolicy = DEFAULT_RETRY,
  sleep: Sleep = defaultSleep,
  signal?: AbortSignal,
): AsyncGenerator<ModelEvent> {
  for (let attempt = 0; ; attempt++) {
    let started = false;
    try {
      for await (const event of open()) {
        started = true;
        yield event;
      }
      return;
    } catch (err) {
      if (!(err instanceof ProviderError) || started || !err.retryable) throw err;
      if (attempt + 1 >= policy.attempts) throw err;
      if (err.kind === "rate_limit" && !policy.rateLimit) throw err;
      const delay =
        err.retryAfter !== null
          ? Math.min(err.retryAfter, MAX_RETRY_AFTER_S) * 1000
          : Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
      await sleep(delay, signal);
    }
  }
}

const CONTEXT_MARKERS = [
  "context length",
  "context window",
  "prompt is too long",
  "too many tokens",
  "maximum context",
  "context_length_exceeded",
  "input is too long",
];

function errorMessage(body: string): string {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return body.trim().slice(0, 500) || "no response body";
  }
  if (typeof data === "object" && data !== null) {
    const record = data as Record<string, unknown>;
    const err = "error" in record ? record.error : record;
    if (typeof err === "object" && err !== null) {
      const e = err as Record<string, unknown>;
      return String(e.message ?? e.msg ?? JSON.stringify(e)).slice(0, 500);
    }
    return String(err).slice(0, 500);
  }
  return String(data).slice(0, 500);
}

export function errorFromResponse(status: number, body: string, headers: Headers): ProviderError {
  const message = errorMessage(body);
  const lowered = message.toLowerCase();
  const rawRetry = headers.get("retry-after");
  const retryAfter = rawRetry !== null && Number.isFinite(Number(rawRetry)) ? Number(rawRetry) : null;
  let kind: ProviderErrorKind;
  if (status === 401 || status === 403) kind = "auth";
  else if (status === 429) kind = "rate_limit";
  else if ([400, 413, 422].includes(status) && CONTEXT_MARKERS.some((m) => lowered.includes(m))) kind = "context_length";
  else if (status >= 400 && status < 500) kind = "bad_request";
  else if (status >= 500) kind = "server";
  else kind = "unknown";
  return new ProviderError(`HTTP ${status}: ${message}`, kind, status, retryAfter);
}

/** Поток неожиданной формы: шлёт провайдер или прокси, повтор до вывода может помочь. */
export const malformed = (detail: string) => new ProviderError(`malformed stream event (${detail})`, "server");

export function readableError(err: ProviderError, providerName: string): string {
  switch (err.kind) {
    case "auth":
      return `${providerName} rejected the API key (${err.message}). Set it with \`luna config set-key ${providerName}\` or the provider's env var.`;
    case "context_length":
      return `the conversation no longer fits the model's context window (${err.message}). Run /compact or start a new session.`;
    case "rate_limit":
      return `${providerName} is rate limiting requests (${err.message}). Wait a moment and retry.`;
    case "network":
      return `network problem talking to ${providerName}: ${err.message}`;
    default:
      return `${providerName}: ${err.message}`;
  }
}
```

`packages/core/src/providers/fake.ts`:
```ts
import { type Message, assistantMessage, emptyUsage, toolCalls } from "@luna/protocol";
import type { ModelEvent, ModelRequest, Provider } from "./types.ts";

export type ScriptItem = Message | Array<ModelEvent | Error>;

/** Провайдер для тестов: каждый stream() отдаёт следующий элемент сценария. */
export class FakeProvider implements Provider {
  readonly name = "fake";
  readonly requests: ModelRequest[] = [];
  private readonly script: ScriptItem[];

  constructor(script: ScriptItem[]) {
    this.script = [...script];
  }

  static text(text: string): Message {
    return assistantMessage([{ type: "text", text }]);
  }

  static call(name: string, args: Record<string, unknown>, id?: string): Message {
    return assistantMessage([{ type: "tool_call", id: id ?? `call_${name}`, name, args, extra: {} }]);
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    this.requests.push(request);
    const item = this.script.shift();
    if (item === undefined) throw new Error("FakeProvider script exhausted");
    const events = Array.isArray(item) ? item : eventsFor(item);
    for (const event of events) {
      if (event instanceof Error) throw event;
      if (request.signal.aborted) throw request.signal.reason;
      yield event;
    }
  }
}

function eventsFor(message: Message): ModelEvent[] {
  const events: ModelEvent[] = [];
  let index = 0;
  for (const block of message.content) {
    if (block.type === "text") events.push({ type: "text_delta", text: block.text });
    else if (block.type === "thinking") {
      events.push({ type: "thinking_delta", text: block.text, signature: block.signature ?? undefined });
    } else if (block.type === "tool_call") {
      events.push({ type: "tool_call_start", index, id: block.id, name: block.name, extra: block.extra });
      events.push({ type: "tool_call_delta", index, argsJson: JSON.stringify(block.args) });
      index++;
    }
  }
  events.push({ type: "usage", usage: { ...emptyUsage(), input: 10, output: 5 } });
  events.push({ type: "stop", reason: toolCalls(message).length ? "tool_use" : "end" });
  return events;
}
```

`packages/core/src/index.ts` — добавить:
```ts
export * from "./providers/accumulator.ts";
export * from "./providers/fake.ts";
export * from "./providers/retry.ts";
export * from "./providers/types.ts";
```

- [ ] **Step 4: Проверка**

Run: `bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(core): model stream types, accumulator, retries before first event, FakeProvider" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 11: Цикл агента

Python-источник: `loop.py` (`Agent._turn`, `_run_tools`, `PathLocks`, `_lock_keys`, `_fill_cancelled`, `_record_partial`). В фазе 1 нет политики и интерактивных подтверждений: решение принимает функция `authorize` (по умолчанию мутирующие инструменты отклоняются). Политика, `approval_needed`, хуки, компакция, бюджет — фаза 3.

**Files:**
- Create: `packages/core/src/util/channel.ts`, `packages/core/src/util/pathlocks.ts`, `packages/core/src/loop.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/loop.test.ts`

**Interfaces:**
- Consumes: всё из задач 2–10.
- Produces:
  - `type Decision = { type: "approve" } | { type: "reject"; message?: string }`
  - `type Authorize = (call: ToolCallBlock, tool: Tool) => Promise<Decision>`, `approveAll: Authorize`, `readOnlyOnly: Authorize`
  - `interface AgentOptions { provider: Provider; model: string; system: string; tools: Tool[]; workspace: Workspace; log: EventLog; authorize?: Authorize; maxSteps?: number }`
  - `interface TurnInput { text: string; images?: ImageBlock[] }`
  - `class Agent { constructor(opts: AgentOptions); run(sessionId: string, input: TurnInput, signal?: AbortSignal): AsyncGenerator<TurnEvent> }`
  - `class Channel<T>`, `class PathLocks { hold<T>(keys: string[], fn: () => Promise<T>): Promise<T> }`

- [ ] **Step 1: Падающие тесты**

`packages/core/test/loop.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  type AgentOptions,
  EventLog,
  FakeProvider,
  PathLocks,
  ProviderError,
  Workspace,
  approveAll,
  builtinTools,
  buildContext,
} from "@luna/core";
import { type TurnEvent, assistantMessage } from "@luna/protocol";

let dir: string;
let log: EventLog;
let ws: Workspace;
let sid: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "цикл-"));
  writeFileSync(join(dir, "a.txt"), "alpha\n");
  writeFileSync(join(dir, "b.txt"), "beta\n");
  ws = new Workspace(dir);
  log = new EventLog(":memory:");
  sid = log.create(ws.root);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function agent(provider: FakeProvider, extra: Partial<AgentOptions> = {}): Agent {
  return new Agent({ provider, model: "m", system: "sys", tools: builtinTools(), workspace: ws, log, ...extra });
}
async function turn(a: Agent, text: string, signal?: AbortSignal): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const e of a.run(sid, { text }, signal)) out.push(e);
  return out;
}
const names = (events: TurnEvent[]) => events.map((e) => e.event);

describe("Agent.run", () => {
  test("plain answer", async () => {
    const events = await turn(agent(new FakeProvider([FakeProvider.text("hi")])), "hello");
    expect(names(events)).toEqual(["turn_started", "text_delta", "usage_delta", "turn_done"]);
    expect(events.at(-1)).toMatchObject({ stop_reason: "end", cost: null, usage: { input: 10, output: 5 } });
    expect(log.records(sid).map((r) => r.type)).toEqual(["turn_started", "user", "assistant", "turn_done"]);
  });

  test("tool call, then the model sees the result", async () => {
    const fake = new FakeProvider([FakeProvider.call("read_file", { file_path: "a.txt" }), FakeProvider.text("done")]);
    const events = await turn(agent(fake), "read a");
    expect(names(events)).toContain("tool_started");
    expect(events.find((e) => e.event === "tool_finished")).toMatchObject({ ok: true, name: "read_file" });
    const second = fake.requests[1]?.messages.at(-1);
    expect(second?.role).toBe("tool");
    expect(JSON.stringify(second)).toContain("alpha");
    expect(fake.requests[0]?.tools.map((t) => t.name)).toContain("edit_file");
  });

  test("parallel calls run and results keep call order", async () => {
    const both = assistantMessage([
      { type: "tool_call", id: "c1", name: "read_file", args: { file_path: "a.txt" }, extra: {} },
      { type: "tool_call", id: "c2", name: "read_file", args: { file_path: "b.txt" }, extra: {} },
    ]);
    const fake = new FakeProvider([both, FakeProvider.text("ok")]);
    await turn(agent(fake), "read both");
    const results = fake.requests[1]?.messages.at(-1)?.content.map((b) => (b as { call_id: string }).call_id);
    expect(results).toEqual(["c1", "c2"]);
  });

  test("unknown tool and invalid JSON become error results; the turn goes on", async () => {
    const fake = new FakeProvider([
      FakeProvider.call("teleport", {}),
      [
        { type: "tool_call_start", index: 0, id: "c9", name: "ls" },
        { type: "tool_call_delta", index: 0, argsJson: "{bad" },
        { type: "stop", reason: "tool_use" },
      ],
      FakeProvider.text("sorry"),
    ]);
    const events = await turn(agent(fake), "go");
    const finished = events.filter((e) => e.event === "tool_finished");
    expect(finished.map((e) => (e as { ok: boolean }).ok)).toEqual([false, false]);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("mutating tools are rejected by default and run with approveAll", async () => {
    const script = () => [FakeProvider.call("write_file", { file_path: "n.txt", content: "x" }), FakeProvider.text("ok")];
    const rejected = await turn(agent(new FakeProvider(script())), "write");
    expect(rejected.find((e) => e.event === "tool_finished")).toMatchObject({ ok: false });
    expect(() => readFileSync(join(dir, "n.txt"))).toThrow();
    await turn(agent(new FakeProvider(script()), { authorize: approveAll }), "write");
    expect(readFileSync(join(dir, "n.txt"), "utf8")).toBe("x");
  });

  test("max steps", async () => {
    const fake = new FakeProvider([FakeProvider.call("ls", {}), FakeProvider.call("ls", {})]);
    const events = await turn(agent(fake, { maxSteps: 2 }), "loop");
    expect(events.some((e) => e.event === "notice" && e.level === "warn")).toBe(true);
    expect(events.at(-1)).toMatchObject({ event: "turn_done", stop_reason: "max_steps" });
  });

  test("provider error ends the turn consistently; the next turn works", async () => {
    const fake = new FakeProvider([[new ProviderError("bad key", "auth", 401)], FakeProvider.text("back")]);
    const a = agent(fake);
    const first = await turn(a, "one");
    expect(first.at(-1)).toMatchObject({ event: "error", kind: "auth" });
    expect(log.records(sid).at(-1)?.type).toBe("turn_error");
    expect((await turn(a, "two")).at(-1)?.event).toBe("turn_done");
  });

  test("cancel during a tool: cancelled event, patched context, next turn works", async () => {
    const fake = new FakeProvider([FakeProvider.call("execute", { command: "sleep 20" }), FakeProvider.text("again")]);
    const a = agent(fake, { authorize: approveAll });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    const events = await turn(a, "slow", ac.signal);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(events.at(-1)?.event).toBe("cancelled");
    const ctx = buildContext(log.records(sid));
    expect(ctx.at(-1)?.role).toBe("tool");
    expect((await turn(a, "next")).at(-1)?.event).toBe("turn_done");
  });
});

describe("PathLocks", () => {
  test("same key runs one at a time, other keys in parallel", async () => {
    const locks = new PathLocks();
    const order: string[] = [];
    const job = (name: string, ms: number) => async () => {
      order.push(`${name}+`);
      await Bun.sleep(ms);
      order.push(`${name}-`);
    };
    await Promise.all([locks.hold(["k"], job("a", 30)), locks.hold(["k"], job("b", 1)), locks.hold(["z"], job("c", 1))]);
    expect(order.indexOf("a-")).toBeLessThan(order.indexOf("b+"));
    expect(order.indexOf("c+")).toBeLessThan(order.indexOf("a-"));
  });
});
```

Run: `bun test packages/core/test/loop.test.ts`
Expected: FAIL.

- [ ] **Step 2: Канал и блокировки путей**

`packages/core/src/util/channel.ts`:
```ts
/** Асинхронная очередь: несколько задач пишут, один читатель итерирует до close(). */
export class Channel<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      if (this.items.length > 0) {
        yield this.items.shift() as T;
        continue;
      }
      if (this.closed) return;
      const next = await new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      if (next.done) return;
      yield next.value;
    }
  }
}
```

`packages/core/src/util/pathlocks.ts`:
```ts
/** Сериализует мутирующие вызовы по ключам; ключи берутся атомарно, поэтому без взаимоблокировок. */
export class PathLocks {
  private readonly tails = new Map<string, Promise<void>>();

  async hold<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)].sort();
    const previous = unique.map((k) => this.tails.get(k) ?? Promise.resolve());
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (const key of unique) this.tails.set(key, mine);
    await Promise.all(previous);
    try {
      return await fn();
    } finally {
      release();
      for (const key of unique) if (this.tails.get(key) === mine) this.tails.delete(key);
    }
  }
}
```

- [ ] **Step 3: Цикл**

`packages/core/src/loop.ts`:
```ts
import {
  type ImageBlock,
  type ToolCallBlock,
  type ToolResultBlock,
  type TurnEvent,
  addUsage,
  emptyUsage,
  toolCalls,
  toolResultsMessage,
  userMessage,
} from "@luna/protocol";
import { ProviderError, ToolError } from "./errors.ts";
import { StreamAccumulator } from "./providers/accumulator.ts";
import { readableError } from "./providers/retry.ts";
import type { ModelRequest, Provider, StopReason } from "./providers/types.ts";
import { buildContext, cancelledResult } from "./store/context.ts";
import type { EventLog } from "./store/eventlog.ts";
import { type Tool, type ToolState, argsPreview, newToolState } from "./tools/base.ts";
import { Channel } from "./util/channel.ts";
import { PathLocks } from "./util/pathlocks.ts";
import type { Workspace } from "./workspace.ts";

export type Decision = { type: "approve" } | { type: "reject"; message?: string };
export type Authorize = (call: ToolCallBlock, tool: Tool) => Promise<Decision>;

export const approveAll: Authorize = async () => ({ type: "approve" });
/** По умолчанию до фазы 3: читать можно, менять — нет. */
export const readOnlyOnly: Authorize = async (_call, tool) =>
  tool.mutating
    ? { type: "reject", message: `${tool.name} needs approval; rerun with --yes to allow changes` }
    : { type: "approve" };

export interface AgentOptions {
  provider: Provider;
  model: string;
  system: string;
  tools: Tool[];
  workspace: Workspace;
  log: EventLog;
  authorize?: Authorize;
  maxSteps?: number;
}

export interface TurnInput {
  text: string;
  images?: ImageBlock[];
}

const DEFAULT_MAX_STEPS = 50;
const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

export class Agent {
  private readonly tools: ReadonlyMap<string, Tool>;
  private readonly states = new Map<string, ToolState>();
  private readonly locks = new PathLocks();
  private readonly authorize: Authorize;
  private readonly maxSteps: number;

  constructor(private readonly opts: AgentOptions) {
    this.tools = new Map(opts.tools.map((t) => [t.name, t]));
    this.authorize = opts.authorize ?? readOnlyOnly;
    this.maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  }

  async *run(
    sessionId: string,
    input: TurnInput,
    signal: AbortSignal = new AbortController().signal,
  ): AsyncGenerator<TurnEvent> {
    const { log, provider } = this.opts;
    const turnId = newId();
    log.append(sessionId, "turn_started", { turn_id: turnId });
    yield { event: "turn_started", turn_id: turnId };
    log.append(sessionId, "user", { message: userMessage(input.text, input.images ?? []) });

    let total = emptyUsage();
    let steps = 0;
    let stopReason: StopReason | "max_steps" = "end";
    for (;;) {
      if (signal.aborted) {
        yield this.cancelled(sessionId, turnId);
        return;
      }
      if (steps >= this.maxSteps) {
        yield { event: "notice", level: "warn", text: `stopped after maxSteps=${this.maxSteps} model calls` };
        stopReason = "max_steps";
        break;
      }
      steps++;
      const acc = new StreamAccumulator(provider.name);
      try {
        for await (const event of provider.stream(this.request(sessionId, signal))) {
          acc.feed(event);
          if (event.type === "text_delta") yield { event: "text_delta", text: event.text };
          else if (event.type === "thinking_delta" && event.text) yield { event: "thinking_delta", text: event.text };
        }
      } catch (err) {
        this.recordPartial(sessionId, acc);
        if (signal.aborted) {
          yield this.cancelled(sessionId, turnId);
          return;
        }
        const error = err instanceof ProviderError ? err : new ProviderError(String(err), "unknown");
        const message = readableError(error, provider.name);
        log.append(sessionId, "turn_error", { turn_id: turnId, message, kind: error.kind });
        yield { event: "error", message, kind: error.kind };
        return;
      }
      const message = acc.message();
      log.append(sessionId, "assistant", { message, usage: acc.usage });
      total = addUsage(total, acc.usage);
      yield { event: "usage_delta", usage: acc.usage };
      const calls = toolCalls(message);
      if (calls.length === 0) {
        stopReason = acc.stopReason;
        if (stopReason === "max_tokens") yield { event: "notice", level: "warn", text: "the answer was cut off at max_tokens" };
        break;
      }
      const results: ToolResultBlock[] = [];
      yield* this.runTools(sessionId, calls, signal, results);
      log.append(sessionId, "tool_results", { message: toolResultsMessage(results) });
      if (signal.aborted) {
        yield this.cancelled(sessionId, turnId);
        return;
      }
    }
    log.append(sessionId, "turn_done", { turn_id: turnId, usage: total, cost: null, stop_reason: stopReason });
    yield { event: "turn_done", usage: total, cost: null, stop_reason: stopReason };
  }

  private request(sessionId: string, signal: AbortSignal): ModelRequest {
    return {
      model: this.opts.model,
      system: this.opts.system,
      messages: buildContext(this.opts.log.records(sessionId)),
      tools: [...this.tools.values()].map((t) => t.spec),
      cache: true,
      signal,
    };
  }

  private async *runTools(
    sessionId: string,
    calls: ToolCallBlock[],
    signal: AbortSignal,
    out: ToolResultBlock[],
  ): AsyncGenerator<TurnEvent> {
    const results = new Map<string, ToolResultBlock>();
    const refuse = (call: ToolCallBlock, text: string): TurnEvent => {
      results.set(call.id, {
        type: "tool_result",
        call_id: call.id,
        content: [{ type: "text", text }],
        is_error: true,
        name: call.name,
      });
      return { event: "tool_finished", call_id: call.id, name: call.name, ok: false, detail: text.slice(0, 120), duration: 0 };
    };

    const approved: Array<{ call: ToolCallBlock; tool: Tool }> = [];
    for (const call of calls) {
      const tool = this.tools.get(call.name);
      if (!tool) {
        yield refuse(call, `unknown tool: ${call.name}`);
        continue;
      }
      if ("__invalid_json__" in call.args) {
        yield refuse(call, `the arguments for ${call.name} were not valid JSON; send a JSON object`);
        continue;
      }
      const decision = await this.authorize(call, tool);
      if (decision.type === "reject") {
        yield refuse(call, `rejected${decision.message ? `: ${decision.message}` : ""}`);
        continue;
      }
      approved.push({ call, tool });
    }

    const state = this.stateFor(sessionId);
    const channel = new Channel<TurnEvent>();
    const tasks = approved.map(({ call, tool }) =>
      this.locks.hold(this.lockKeys(tool, call.args), async () => {
        if (signal.aborted) return;
        channel.push({ event: "tool_started", call_id: call.id, name: call.name, args: call.args, args_preview: argsPreview(call.args) });
        const started = performance.now();
        const output = await tool.invoke(
          { workspace: this.opts.workspace, signal, sessionId, callId: call.id, state },
          call.args,
        );
        results.set(call.id, {
          type: "tool_result",
          call_id: call.id,
          content: output.content,
          is_error: output.isError,
          name: call.name,
        });
        channel.push({
          event: "tool_finished",
          call_id: call.id,
          name: call.name,
          ok: !output.isError,
          detail: output.detail,
          duration: (performance.now() - started) / 1000,
        });
      }),
    );
    void Promise.allSettled(tasks).then(() => channel.close());
    yield* channel;

    out.length = 0;
    for (const call of calls) out.push(results.get(call.id) ?? cancelledResult(call));
  }

  private lockKeys(tool: Tool, args: Record<string, unknown>): string[] {
    const root = this.opts.workspace.root;
    if (tool.name === "execute") return [`${root}:shell`];
    if (!tool.mutating) return [];
    const raw = args.file_path ?? args.path;
    if (typeof raw !== "string" || raw === "") return [`${root}:*`];
    try {
      return [`${root}:${this.opts.workspace.rel(this.opts.workspace.resolve(raw))}`];
    } catch (err) {
      if (err instanceof ToolError) return [`${root}:${raw}`];
      throw err;
    }
  }

  private stateFor(sessionId: string): ToolState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = newToolState();
      this.states.set(sessionId, state);
    }
    return state;
  }

  /** Уже показанный пользователю текст сохраняем; незавершённые tool calls — нет. */
  private recordPartial(sessionId: string, acc: StreamAccumulator): void {
    const kept = acc.message().content.filter((b) => b.type !== "tool_call");
    if (kept.some((b) => b.type === "text" && b.text)) {
      this.opts.log.append(sessionId, "assistant", { message: { v: 1, role: "assistant", content: kept }, usage: acc.usage });
    }
  }

  private cancelled(sessionId: string, turnId: string): TurnEvent {
    this.opts.log.append(sessionId, "cancelled", { turn_id: turnId });
    return { event: "cancelled" };
  }
}
```

`packages/core/src/index.ts` — добавить:
```ts
export * from "./loop.ts";
export * from "./util/channel.ts";
export * from "./util/pathlocks.ts";
```

- [ ] **Step 4: Проверка**

Run: `bun run check`
Expected: PASS. Тест отмены на Windows может требовать задачу 14 — если он падает только там, пометить `test.skipIf(process.platform === "win32")` с `// TODO(task 14)`.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(core): agent loop with parallel tools, path locks, cancellation and consistent log" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: Разбор SSE и адаптер OpenAI-совместимых API

Python-источник: `providers/openai_chat.py`, `providers/base.py::post_sse`, тесты `test_openai_chat.py`. Адаптер получает `fetch` через зависимости (урок: таблицы вызовов при импорте нельзя подменить в тесте).

**Files:**
- Create: `packages/core/src/providers/sse.ts`, `packages/core/src/providers/openai-chat.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/openai-chat.test.ts`

**Interfaces:**
- Consumes: `ModelRequest`, `ModelEvent`, `Provider`, `withRetries`, `errorFromResponse`, `malformed`, `ProviderError`, `Usage`.
- Produces:
  - `interface SseMessage { event: string; data: string }`, `parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage>`
  - `type FetchLike = (url: string, init: RequestInit) => Promise<Response>`
  - `postSse(fetchFn: FetchLike, url: string, init: { headers: Record<string, string>; body: unknown; signal: AbortSignal }): AsyncGenerator<SseMessage>`
  - `interface OpenAIChatOptions { apiKey: string | null; baseUrl?: string; name?: string; fetch?: FetchLike; headers?: Record<string, string>; retry?: RetryPolicy; sleep?: Sleep; sendReasoning?: boolean; reasoningParam?: boolean; maxTokensField?: string }`
  - `class OpenAIChat implements Provider { constructor(opts: OpenAIChatOptions); buildPayload(request: ModelRequest): Record<string, unknown>; stream(request: ModelRequest): AsyncGenerator<ModelEvent> }`, `parseOpenAIUsage(raw: Record<string, unknown>): Usage`

- [ ] **Step 1: Падающие тесты**

`packages/core/test/openai-chat.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { type ModelEvent, type ModelRequest, OpenAIChat, ProviderError, parseSse } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";

function streamOf(...pieces: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of pieces) controller.enqueue(enc.encode(p));
      controller.close();
    },
  });
}
const sse = (chunks: unknown[]) => [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join("");
const req = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "deepseek-chat",
  system: "sys",
  messages: [userMessage("hi")],
  tools: [],
  cache: true,
  signal: new AbortController().signal,
  ...over,
});
async function collect(it: AsyncIterable<ModelEvent>) {
  const out: ModelEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
function fakeFetch(responses: Array<() => Response>, seen: RequestInit[] = []) {
  return async (_url: string, init: RequestInit) => {
    seen.push(init);
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return next();
  };
}
const ok = (body: string) => () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

describe("parseSse", () => {
  test("events split across chunk boundaries, CRLF, comments, multi-line data", async () => {
    const out = [];
    for await (const m of parseSse(streamOf(": ping\r", "\n", "event: a\r\ndata: 1\r\n", "data: 2\r", "\n\r\n", "data: x\n\n"))) out.push(m);
    expect(out).toEqual([
      { event: "a", data: "1\n2" },
      { event: "message", data: "x" },
    ]);
  });
});

describe("OpenAIChat", () => {
  test("text, usage incl. DeepSeek cache field, stop", async () => {
    const body = sse([
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 4 } },
    ]);
    const p = new OpenAIChat({ apiKey: "k", fetch: fakeFetch([ok(body)]) });
    expect(await collect(p.stream(req()))).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      { type: "usage", usage: { input: 10, output: 2, cache_read: 4, cache_write: 0, reasoning: 0 } },
      { type: "stop", reason: "end" },
    ]);
  });

  test("tool call fragments and reasoning", async () => {
    const body = sse([
      { choices: [{ delta: { reasoning_content: "think" } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "ls", arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"."}' } }] }, finish_reason: "tool_calls" }] },
    ]);
    const p = new OpenAIChat({ apiKey: "k", fetch: fakeFetch([ok(body)]) });
    expect(await collect(p.stream(req()))).toEqual([
      { type: "thinking_delta", text: "think" },
      { type: "tool_call_start", index: 0, id: "c1", name: "ls" },
      { type: "tool_call_delta", index: 0, argsJson: '{"pa' },
      { type: "tool_call_delta", index: 0, argsJson: 'th":"."}' },
      { type: "stop", reason: "tool_use" },
    ]);
  });

  test("payload: system, tools, assistant calls, tool results, images, reasoning only for own provider", () => {
    const p = new OpenAIChat({ apiKey: "k", name: "deepseek", sendReasoning: true });
    const payload = p.buildPayload(
      req({
        tools: [{ name: "ls", description: "List.", parameters: { type: "object" } }],
        maxTokens: 100,
        messages: [
          userMessage("look", [{ type: "image", media_type: "image/png", data: "AA==" }]),
          assistantMessage([
            { type: "thinking", text: "mine", signature: null, provider: "deepseek" },
            { type: "thinking", text: "foreign", signature: "s", provider: "anthropic" },
            { type: "tool_call", id: "c1", name: "ls", args: { path: "." }, extra: {} },
          ]),
          toolResultsMessage([{ type: "tool_result", call_id: "c1", content: [], is_error: false, name: "ls" }]),
        ],
      }),
    );
    expect(payload).toMatchObject({
      model: "deepseek-chat",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 100,
      tools: [{ type: "function", function: { name: "ls", description: "List.", parameters: { type: "object" } } }],
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
        { role: "assistant", content: null, reasoning_content: "mine", tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: '{"path":"."}' } }] },
        { role: "tool", tool_call_id: "c1", content: "(no output)" },
      ],
    });
  });

  test("HTTP errors are classified; 429 retried with Retry-After", async () => {
    const delays: number[] = [];
    const p = new OpenAIChat({
      apiKey: "k",
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetch: fakeFetch([
        () => new Response('{"error":{"message":"slow"}}', { status: 429, headers: { "retry-after": "2" } }),
        ok(sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }])),
      ]),
    });
    expect((await collect(p.stream(req())))[0]).toEqual({ type: "text_delta", text: "ok" });
    expect(delays).toEqual([2000]);

    const bad = new OpenAIChat({ apiKey: "k", fetch: fakeFetch([() => new Response("{}", { status: 401 })]) });
    await expect(collect(bad.stream(req()))).rejects.toMatchObject({ kind: "auth" });
  });

  test("malformed chunk becomes a server ProviderError", async () => {
    const p = new OpenAIChat({ apiKey: "k", retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, fetch: fakeFetch([ok("data: {not json\n\n")]) });
    await expect(collect(p.stream(req()))).rejects.toBeInstanceOf(ProviderError);
  });

  test("the request carries the abort signal and the bearer key", async () => {
    const seen: RequestInit[] = [];
    const p = new OpenAIChat({ apiKey: "secret", fetch: fakeFetch([ok(sse([]))], seen) });
    const ac = new AbortController();
    await collect(p.stream(req({ signal: ac.signal })));
    expect(seen[0]?.signal).toBe(ac.signal);
    expect((seen[0]?.headers as Record<string, string>).Authorization).toBe("Bearer secret");
  });
});
```

Run: `bun test packages/core/test/openai-chat.test.ts`
Expected: FAIL.

- [ ] **Step 2: SSE**

`packages/core/src/providers/sse.ts`:
```ts
import { ProviderError } from "../errors.ts";
import { errorFromResponse } from "./retry.ts";

export interface SseMessage {
  event: string;
  data: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Разбор text/event-stream: \n, \r\n и \r; разрыв \r|\n между чанками не создаёт лишнюю пустую строку. */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  const dispatch = (): SseMessage | null => {
    const message = data.length ? { event: event || "message", data: data.join("\n") } : null;
    event = "";
    data = [];
    return message;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      for (;;) {
        const match = /\r\n|\n|\r/.exec(buffer);
        if (!match) break;
        if (match[0] === "\r" && match.index === buffer.length - 1 && !done) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (line === "") {
          const message = dispatch();
          if (message) yield message;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let fieldValue = colon < 0 ? "" : line.slice(colon + 1);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
        if (field === "data") data.push(fieldValue);
        else if (field === "event") event = fieldValue;
      }
      if (done) {
        const message = dispatch();
        if (message) yield message;
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function* postSse(
  fetchFn: FetchLike,
  url: string,
  init: { headers: Record<string, string>; body: unknown; signal: AbortSignal },
): AsyncGenerator<SseMessage> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...init.headers },
      body: JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (err) {
    if (init.signal.aborted) throw err;
    throw new ProviderError(`network error: ${(err as Error).message}`, "network");
  }
  if (response.status >= 400) {
    throw errorFromResponse(response.status, await response.text(), response.headers);
  }
  if (!response.body) throw new ProviderError("empty response body", "server");
  yield* parseSse(response.body);
}
```

- [ ] **Step 3: Адаптер**

`packages/core/src/providers/openai-chat.ts`:
```ts
import { type ImageBlock, type Message, type Usage, messageText, resultText, toolCalls } from "@luna/protocol";
import { ProviderError } from "../errors.ts";
import { DEFAULT_RETRY, type RetryPolicy, type Sleep, defaultSleep, malformed, withRetries } from "./retry.ts";
import { type FetchLike, postSse } from "./sse.ts";
import type { ModelEvent, ModelRequest, Provider, StopReason } from "./types.ts";

const FINISH: Readonly<Record<string, StopReason>> = {
  stop: "end",
  tool_calls: "tool_use",
  function_call: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

export interface OpenAIChatOptions {
  apiKey: string | null;
  baseUrl?: string;
  name?: string;
  fetch?: FetchLike;
  headers?: Record<string, string>;
  retry?: RetryPolicy;
  sleep?: Sleep;
  /** Вернуть прошлый reasoning как `reasoning_content` (нужно DeepSeek в цикле инструментов). */
  sendReasoning?: boolean;
  /** Отправлять `reasoning_effort` моделям с reasoning. */
  reasoningParam?: boolean;
  maxTokensField?: string;
}

type Json = Record<string, unknown>;
const imagePart = (image: ImageBlock) => ({
  type: "image_url",
  image_url: { url: `data:${image.media_type};base64,${image.data}` },
});
const num = (value: unknown) => (typeof value === "number" ? value : 0);

export function parseOpenAIUsage(raw: Json): Usage {
  const prompt = (raw.prompt_tokens_details ?? {}) as Json;
  const completion = (raw.completion_tokens_details ?? {}) as Json;
  return {
    input: num(raw.prompt_tokens),
    output: num(raw.completion_tokens),
    cache_read: num(prompt.cached_tokens) || num(raw.prompt_cache_hit_tokens),
    cache_write: 0,
    reasoning: num(completion.reasoning_tokens),
  };
}

/** POST {baseUrl}/chat/completions — OpenAI и все OpenAI-совместимые API. */
export class OpenAIChat implements Provider {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(private readonly opts: OpenAIChatOptions) {
    this.name = opts.name ?? "openai_chat";
    this.baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  buildPayload(request: ModelRequest): Json {
    const messages: Json[] = request.system ? [{ role: "system", content: request.system }] : [];
    for (const message of request.messages) messages.push(...this.convert(message));
    const body: Json = { model: request.model, messages, stream: true, stream_options: { include_usage: true } };
    if (request.tools.length) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (request.maxTokens) body[this.opts.maxTokensField ?? "max_tokens"] = request.maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.reasoning && this.opts.reasoningParam) body.reasoning_effort = request.reasoning;
    return body;
  }

  private convert(message: Message): Json[] {
    if (message.role === "user") {
      const images = message.content.filter((b): b is ImageBlock => b.type === "image");
      const text = messageText(message);
      if (images.length === 0) return [{ role: "user", content: text }];
      return [{ role: "user", content: [...(text ? [{ type: "text", text }] : []), ...images.map(imagePart)] }];
    }
    if (message.role === "assistant") {
      const out: Json = { role: "assistant", content: messageText(message) || null };
      const reasoning = message.content
        .filter((b) => b.type === "thinking" && b.provider === this.name)
        .map((b) => (b.type === "thinking" ? b.text : ""))
        .join("");
      if (this.opts.sendReasoning && reasoning) out.reasoning_content = reasoning;
      const calls = toolCalls(message);
      if (calls.length) {
        out.tool_calls = calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }));
      }
      if (out.content === null && !out.tool_calls) out.content = "";
      return [out];
    }
    const converted: Json[] = [];
    const images: ImageBlock[] = [];
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      converted.push({ role: "tool", tool_call_id: block.call_id, content: resultText(block) || "(no output)" });
      images.push(...block.content.filter((p): p is ImageBlock => p.type === "image"));
    }
    if (images.length) {
      converted.push({
        role: "user",
        content: [{ type: "text", text: "Images returned by the tools above:" }, ...images.map(imagePart)],
      });
    }
    return converted;
  }

  stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    return withRetries(
      () => this.once(request),
      this.opts.retry ?? DEFAULT_RETRY,
      this.opts.sleep ?? defaultSleep,
      request.signal,
    );
  }

  private async *once(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const headers: Record<string, string> = { ...(this.opts.headers ?? {}) };
    if (this.opts.apiKey) headers.Authorization = `Bearer ${this.opts.apiKey}`;
    const started = new Set<number>();
    let stop: StopReason = "end";
    for await (const { data } of postSse(this.fetchFn, `${this.baseUrl}/chat/completions`, {
      headers,
      body: this.buildPayload(request),
      signal: request.signal,
    })) {
      if (data.trim() === "[DONE]") break;
      let chunk: Json;
      try {
        chunk = JSON.parse(data) as Json;
      } catch {
        throw malformed(`not JSON: ${data.slice(0, 80)}`);
      }
      if (chunk.error) {
        const err = chunk.error as Json | string;
        throw new ProviderError(`stream error: ${typeof err === "string" ? err : String(err.message)}`, "server");
      }
      if (chunk.usage) yield { type: "usage", usage: parseOpenAIUsage(chunk.usage as Json) };
      for (const choice of (chunk.choices ?? []) as Json[]) {
        const delta = (choice.delta ?? {}) as Json;
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === "string" && reasoning) yield { type: "thinking_delta", text: reasoning };
        if (typeof delta.content === "string" && delta.content) yield { type: "text_delta", text: delta.content };
        for (const call of (delta.tool_calls ?? []) as Json[]) {
          const index = num(call.index);
          const fn = (call.function ?? {}) as Json;
          if (!started.has(index)) {
            started.add(index);
            yield {
              type: "tool_call_start",
              index,
              id: typeof call.id === "string" && call.id ? call.id : `call_${index}`,
              name: typeof fn.name === "string" ? fn.name : "",
            };
          }
          if (typeof fn.arguments === "string" && fn.arguments) {
            yield { type: "tool_call_delta", index, argsJson: fn.arguments };
          }
        }
        if (typeof choice.finish_reason === "string") stop = FINISH[choice.finish_reason] ?? "end";
      }
    }
    yield { type: "stop", reason: stop };
  }
}
```

`packages/core/src/index.ts` — добавить:
```ts
export * from "./providers/openai-chat.ts";
export * from "./providers/sse.ts";
```

- [ ] **Step 4: Проверка**

Run: `bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(core): SSE parser and OpenAI-compatible chat adapter with injected fetch" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13: CLI `luna run`, ключи из `credentials.toml`, бинарник

Python-источник: `luna_core/paths.py` (`user_config_dir`), `luna/config/credentials.py` (формат `[provider]\napi_key = "…"`, переменная окружения важнее файла), `luna/cli.py` (`--json`). Пресеты провайдеров — временный минимум; полный реестр из 16 — фаза 2.

**Files:**
- Modify: `packages/core/src/platform/paths.ts` (+ `userConfigDir`)
- Create: `apps/luna/package.json`, `apps/luna/src/cli.ts`, `apps/luna/src/presets.ts`, `apps/luna/src/credentials.ts`, `apps/luna/src/prompt.ts`
- Test: `apps/luna/test/cli.test.ts`, дополнить `packages/core/test/workspace.test.ts`

**Interfaces:**
- Consumes: `Agent`, `EventLog`, `Workspace`, `OpenAIChat`, `builtinTools`, `approveAll`, `readOnlyOnly`, `Provider`, `TurnEvent`.
- Produces:
  - `userConfigDir(env?: Record<string, string | undefined>, platform?: NodeJS.Platform): string`
  - `interface Preset { baseUrl: string; envVar: string | null; defaultModel: string; sendReasoning?: boolean }`, `PRESETS`, `type PresetName`
  - `loadApiKey(provider: string, env: Record<string, string | undefined>, configDir: string): string | null`
  - `interface CliDeps { env: Record<string, string | undefined>; out: (text: string) => void; err: (text: string) => void; cwd: string; makeProvider?: (name: PresetName, apiKey: string | null) => Provider }`
  - `main(argv: string[], deps: CliDeps): Promise<number>`; `VERSION`

- [ ] **Step 1: Падающие тесты**

Дополнить `packages/core/test/workspace.test.ts`:
```ts
import { userConfigDir } from "@luna/core";

describe("userConfigDir", () => {
  test("XDG first, then APPDATA on Windows, then ~/.config", () => {
    expect(userConfigDir({ XDG_CONFIG_HOME: "/x" }, "linux")).toBe(join("/x", "luna"));
    expect(userConfigDir({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32")).toBe(
      "C:\\Users\\u\\AppData\\Roaming\\luna",
    );
    expect(userConfigDir({}, "darwin")).toMatch(/\.config[\\/]luna$/);
  });
});
```

`apps/luna/test/cli.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider } from "@luna/core";
import { type CliDeps, VERSION, main } from "../src/cli.ts";
import { loadApiKey } from "../src/credentials.ts";

let dir: string;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "кли-"));
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  stdout = [];
  stderr = [];
  deps = {
    env: { LUNA_DB: ":memory:", XDG_CONFIG_HOME: join(dir, "cfg") },
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: dir,
    makeProvider: () =>
      new FakeProvider([FakeProvider.call("read_file", { file_path: "README.md" }), FakeProvider.text("Это демо.")]),
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("luna CLI", () => {
  test("--version", async () => {
    expect(await main(["--version"], deps)).toBe(0);
    expect(stdout.join("")).toBe(`luna ${VERSION}\n`);
  });

  test("run --json prints one wire event per line", async () => {
    expect(await main(["run", "--json", "о чём проект?"], deps)).toBe(0);
    const events = stdout.join("").trim().split("\n").map((l) => JSON.parse(l));
    expect(events[0].event).toBe("turn_started");
    expect(events.some((e) => e.event === "tool_finished" && e.ok)).toBe(true);
    expect(events.at(-1).event).toBe("turn_done");
  });

  test("run in text mode streams the answer to stdout, tools to stderr", async () => {
    expect(await main(["run", "о чём?"], deps)).toBe(0);
    expect(stdout.join("")).toBe("Это демо.\n");
    expect(stderr.join("")).toContain("read_file README.md");
  });

  test("errors give exit code 1", async () => {
    deps.makeProvider = () => new FakeProvider([[new Error("boom")]]);
    expect(await main(["run", "x"], deps)).toBe(1);
  });

  test("unknown command and missing prompt", async () => {
    expect(await main(["fly"], deps)).toBe(2);
    expect(await main(["run"], deps)).toBe(2);
  });
});

describe("loadApiKey", () => {
  test("env var wins over credentials.toml", () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "credentials.toml"), '[deepseek]\napi_key = "from-file"\n');
    expect(loadApiKey("deepseek", {}, cfg)).toBe("from-file");
    expect(loadApiKey("deepseek", { DEEPSEEK_API_KEY: "from-env" }, cfg)).toBe("from-env");
    expect(loadApiKey("openai", {}, cfg)).toBeNull();
  });
});
```

Run: `bun test apps/luna packages/core/test/workspace.test.ts`
Expected: FAIL.

- [ ] **Step 2: Каталог настроек**

В `packages/core/src/platform/paths.ts` добавить:
```ts
import { homedir } from "node:os";

/** Каталог настроек Luna (тот же, что у Python-версии). */
export function userConfigDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "luna");
  if (platform === "win32" && env.APPDATA) return win32.join(env.APPDATA, "luna");
  return join(homedir(), ".config", "luna");
}
```
(в импорт `node:path` добавить `win32`).

- [ ] **Step 3: Приложение**

```bash
mkdir -p apps/luna/src apps/luna/test
```

`apps/luna/package.json`:
```json
{
  "name": "luna",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "bin": { "luna": "./src/cli.ts" },
  "dependencies": { "@luna/core": "workspace:*", "@luna/protocol": "workspace:*" }
}
```
```bash
cd apps/luna && bun add --exact smol-toml && cd ../.. && bun install
```

`apps/luna/src/presets.ts`:
```ts
export interface Preset {
  baseUrl: string;
  envVar: string | null;
  defaultModel: string;
  sendReasoning?: boolean;
}

/** Временный минимум фазы 1; полный реестр провайдеров — фаза 2. */
export const PRESETS = {
  deepseek: { baseUrl: "https://api.deepseek.com/v1", envVar: "DEEPSEEK_API_KEY", defaultModel: "deepseek-chat", sendReasoning: true },
  openai: { baseUrl: "https://api.openai.com/v1", envVar: "OPENAI_API_KEY", defaultModel: "gpt-4.1" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", envVar: "OPENROUTER_API_KEY", defaultModel: "openai/gpt-4.1" },
  ollama: { baseUrl: "http://localhost:11434/v1", envVar: null, defaultModel: "qwen2.5-coder" },
} as const satisfies Record<string, Preset>;

export type PresetName = keyof typeof PRESETS;
export const isPresetName = (name: string): name is PresetName => name in PRESETS;
```

`apps/luna/src/credentials.ts`:
```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { PRESETS, isPresetName } from "./presets.ts";

/** Ключ провайдера: переменная окружения, затем `credentials.toml` (формат Python-версии). */
export function loadApiKey(
  provider: string,
  env: Record<string, string | undefined>,
  configDir: string,
): string | null {
  const envVar = isPresetName(provider) ? PRESETS[provider].envVar : null;
  const fromEnv = envVar ? env[envVar] : undefined;
  if (fromEnv) return fromEnv;
  let text: string;
  try {
    text = readFileSync(join(configDir, "credentials.toml"), "utf8");
  } catch {
    return null;
  }
  const section = parse(text)[provider];
  if (typeof section !== "object" || section === null) return null;
  const key = (section as Record<string, unknown>).api_key;
  return typeof key === "string" && key ? key : null;
}
```

`apps/luna/src/prompt.ts`:
```ts
/** Системный промпт фазы 1; полная сборка (AGENTS.md, память, скилы) — фаза 3. */
export function systemPrompt(root: string): string {
  return [
    `You are Luna, a coding agent working in the project at ${root}.`,
    "Inspect files with tools before changing them. Keep answers short.",
    "Answer in the language of the user.",
  ].join("\n");
}
```

`apps/luna/src/cli.ts`:
```ts
#!/usr/bin/env bun
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  Agent,
  EventLog,
  OpenAIChat,
  type Provider,
  Workspace,
  approveAll,
  builtinTools,
  readOnlyOnly,
  userConfigDir,
} from "@luna/core";
import { type TurnEvent, assertNever } from "@luna/protocol";
import pkg from "../package.json" with { type: "json" };
import { loadApiKey } from "./credentials.ts";
import { PRESETS, type PresetName, isPresetName } from "./presets.ts";
import { systemPrompt } from "./prompt.ts";

export const VERSION: string = pkg.version;

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  cwd: string;
  makeProvider?: (name: PresetName, apiKey: string | null) => Provider;
}

const USAGE = `usage: luna run [--json] [--provider NAME] [--model ID] [--yes] "prompt"
       luna --version`;

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-V") {
    deps.out(`luna ${VERSION}\n`);
    return 0;
  }
  if (argv[0] !== "run") {
    deps.err(`${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      provider: { type: "string", default: "deepseek" },
      model: { type: "string" },
      yes: { type: "boolean", default: false },
    },
  });
  const prompt = positionals.join(" ").trim();
  if (!prompt || !isPresetName(values.provider)) {
    deps.err(`${USAGE}\nproviders: ${Object.keys(PRESETS).join(", ")}\n`);
    return 2;
  }
  const preset = PRESETS[values.provider];
  const configDir = userConfigDir(deps.env);
  const apiKey = loadApiKey(values.provider, deps.env, configDir);
  const provider =
    deps.makeProvider?.(values.provider, apiKey) ??
    new OpenAIChat({
      apiKey,
      baseUrl: preset.baseUrl,
      name: values.provider,
      sendReasoning: "sendReasoning" in preset && preset.sendReasoning,
    });
  const workspace = new Workspace(deps.cwd);
  const log = new EventLog(deps.env.LUNA_DB ?? join(configDir, "luna.db"));
  const agent = new Agent({
    provider,
    model: values.model ?? preset.defaultModel,
    system: systemPrompt(workspace.root),
    tools: builtinTools(),
    workspace,
    log,
    authorize: values.yes ? approveAll : readOnlyOnly,
  });
  const sessionId = log.create(workspace.root, { title: prompt.slice(0, 80) });
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  let failed = false;
  try {
    for await (const event of agent.run(sessionId, { text: prompt }, controller.signal)) {
      if (event.event === "error") failed = true;
      if (values.json) deps.out(`${JSON.stringify(event)}\n`);
      else render(event, deps);
    }
  } finally {
    process.off("SIGINT", onSigint);
    log.close();
  }
  return failed ? 1 : 0;
}

function render(event: TurnEvent, deps: CliDeps): void {
  switch (event.event) {
    case "text_delta":
      deps.out(event.text);
      return;
    case "tool_started":
      deps.err(`· ${event.name} ${event.args_preview}\n`);
      return;
    case "tool_finished":
      if (!event.ok) deps.err(`  ✗ ${event.detail}\n`);
      return;
    case "notice":
      deps.err(`${event.text}\n`);
      return;
    case "error":
      deps.err(`error: ${event.message}\n`);
      return;
    case "cancelled":
      deps.err("cancelled\n");
      return;
    case "turn_done":
      deps.out("\n");
      return;
    case "turn_started":
    case "thinking_delta":
    case "approval_needed":
    case "todos":
    case "usage_delta":
    case "compacted":
    case "background_done":
    case "reload_requested":
      return;
    default:
      assertNever(event, "event");
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    env: process.env,
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    cwd: process.cwd(),
  });
  process.exit(code);
}
```

- [ ] **Step 4: Проверка и сборка бинарника**

Run: `bun run check && bun run build && ./dist/luna --version`
Expected: тесты PASS; `luna 0.0.1`.

Run: `time ./dist/luna --version`
Expected: заметно меньше 150 мс (цель спеки — < 50 мс; записать фактическое значение в отчёт задачи).

- [ ] **Step 5: Живая проверка — один запрос, вручную, пользователем**

Не автоматизировать и не повторять в цикле. Если у пользователя есть ключ DeepSeek в `~/.config/luna/credentials.toml`:
```bash
cd "/Users/pavelgolubinec/Desktop/MyProjects/Обучение/luna-ts"
./dist/luna run "Прочитай README.md и скажи в одном предложении, о чём проект"
```
Expected: модель вызывает `read_file`, отвечает одним предложением. Если ключа нет или он без баланса — пропустить шаг и отметить это в отчёте.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(cli): luna run with --json, credentials.toml keys and a compiled binary" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14: Спайк — Windows Job Objects через `bun:ffi`

Python-источник: `shell.py::_WinJobs` (урок: `taskkill /T` не снимает процессы за MSYS-`exec`). Задача — проверить на CI Windows, что дерево процессов убивается полностью. Если FFI не заработает — оставить `taskkill`, тест пометить `skip` с причиной и завести задачу в фазу 3.

**Files:**
- Create: `packages/core/src/platform/winjob.ts`
- Modify: `packages/core/src/platform/process.ts`
- Test: `packages/core/test/winjob.test.ts`

**Interfaces:**
- Consumes: `runCommand`, `killTree`.
- Produces: `class WinJobs { track(pid: number): void; kill(pid: number): boolean }`, `winJobs(): WinJobs | null` (null не на Windows или если kernel32 недоступен).

- [ ] **Step 1: Падающий тест (только Windows)**

`packages/core/test/winjob.test.ts`:
```ts
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, toAbsPath } from "@luna/core";

const cwd = toAbsPath(mkdtempSync(join(tmpdir(), "job-")));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test.if(process.platform === "win32")("timeout kills a grandchild hidden behind MSYS exec", async () => {
  await runCommand("sh -c 'cat /proc/$$/winpid > winpid.txt; exec sleep 60'", { cwd, timeoutMs: 1_500 });
  const winpid = Number(readFileSync(join(cwd, "winpid.txt"), "utf8").trim());
  await Bun.sleep(500);
  expect(alive(winpid)).toBe(false);
});
```

Run (в CI Windows, после push ветки): `bun test packages/core/test/winjob.test.ts`
Expected: FAIL — `taskkill` не добирается до процесса за `exec`.

- [ ] **Step 2: Реализация**

`packages/core/src/platform/winjob.ts`:
```ts
import { FFIType, dlopen, ptr } from "bun:ffi";

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
/** sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) на x64; LimitFlags по смещению 16. */
const LIMIT_INFO_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;

function load() {
  return dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
}

type Kernel32 = ReturnType<typeof load>["symbols"];
type Handle = ReturnType<Kernel32["CreateJobObjectW"]>;

/** Один Job Object на запущенный процесс: TerminateJobObject убивает всё дерево, включая MSYS-exec. */
export class WinJobs {
  private readonly jobs = new Map<number, Handle>();

  constructor(private readonly k32: Kernel32) {}

  track(pid: number): void {
    const job = this.k32.CreateJobObjectW(null, null);
    if (!job) return;
    const info = new Uint8Array(LIMIT_INFO_SIZE);
    new DataView(info.buffer).setUint32(LIMIT_FLAGS_OFFSET, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);
    this.k32.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ptr(info), LIMIT_INFO_SIZE);
    const proc = this.k32.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, 0, pid);
    if (!proc) {
      this.k32.CloseHandle(job);
      return;
    }
    const assigned = this.k32.AssignProcessToJobObject(job, proc);
    this.k32.CloseHandle(proc);
    if (assigned) this.jobs.set(pid, job);
    else this.k32.CloseHandle(job);
  }

  kill(pid: number): boolean {
    const job = this.jobs.get(pid);
    if (!job) return false;
    this.k32.TerminateJobObject(job, 1);
    this.k32.CloseHandle(job);
    this.jobs.delete(pid);
    return true;
  }

  forget(pid: number): void {
    const job = this.jobs.get(pid);
    if (job) this.k32.CloseHandle(job);
    this.jobs.delete(pid);
  }
}

let cached: WinJobs | null | undefined;
export function winJobs(): WinJobs | null {
  if (cached !== undefined) return cached;
  cached = null;
  if (process.platform !== "win32") return cached;
  try {
    cached = new WinJobs(load().symbols);
  } catch {
    cached = null;
  }
  return cached;
}
```

В `packages/core/src/platform/process.ts`:
- импортировать `import { winJobs } from "./winjob.ts";`
- сразу после `spawn(...)` в `runArgv` добавить:
```ts
    if (IS_WIN && child.pid !== undefined) winJobs()?.track(child.pid);
```
- в `finish` перед `resolve(...)` добавить:
```ts
      if (IS_WIN && child.pid !== undefined) winJobs()?.forget(child.pid);
```
- в начало ветки Windows в `killTree`:
```ts
  if (IS_WIN) {
    if (winJobs()?.kill(pid)) return;
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
```
- снять временные `skipIf(win32)` из задач 5 и 11, если они были поставлены.

Проверить, что `bun:ffi` не нарушает тест-страж (он запрещает только `child_process` и `Bun.spawn`).

- [ ] **Step 3: Проверка на CI**

```bash
git switch -c spike/winjob
git add -A
git commit -m "feat(core): Windows Job Objects via bun:ffi to kill whole process trees" \
  -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
Push ветки возможен только после того, как пользователь создаст remote (см. ниже). Expected на `windows-latest`: `winjob.test.ts` PASS, остальные тесты PASS. Если FFI падает при загрузке или тест всё ещё FAIL — вернуть `killTree` к `taskkill`, тест пометить `test.skip` с текстом причины и добавить пункт в план фазы 3.

---

## После фазы

- [ ] Механическая сверка: для каждой задачи проверить, что файлы из **Files** существуют, а имена из **Interfaces → Produces** экспортируются из `@luna/core` / `@luna/protocol` (`bun -e 'import * as c from "@luna/core"; console.log(Object.keys(c).sort().join("\n"))'`).
- [ ] `README.md` нового репозитория: описать `luna run`, флаги, где лежат ключи.
- [ ] Пользователь: создать приватный репозиторий `Dushe4ka/luna-ts` и разрешить push (`git remote add origin …`, `git push -u origin main`), после чего CI на трёх ОС подтвердит фазу.
- [ ] Лог в Obsidian `Projects/Luna/` — заметка «luna-ts — журнал переноса»; follow-up в Todoist.
- [ ] Следующий план — фаза 2 (провайдеры и модели).
