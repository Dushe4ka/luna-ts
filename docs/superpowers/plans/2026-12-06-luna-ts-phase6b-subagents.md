# Фаза 6b: субагенты — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** агент Luna делегирует работу субагентам через инструмент `task` (встроенные профили + `subagents.toml` пользователя и проекта, ключ `unsafe`, динамические сборки, фоновые задачи `task_status` / `task_cancel`, продолжение через `resume`); пишущие субагенты всегда работают в отдельном git worktree; каждый запуск пишется в журнал сборок, из которого `distill` (не чаще раза в час) выводит автопрофили с версиями, откатом и автоотключением; появляются `/agents`, `/subagents`, `luna agents`, `luna subagents`. **Бесшовность (решение пользователя 2026-12-06, R1):** изменённый `subagents.toml` (руками, агентом или автопрофилем) действует со следующего шага модели того же хода, без `/reload` и без пересборки агента.

**Architecture:**
- Ядро (`packages/core/src/subagents/`): `spec.ts` (профили, загрузчик TOML, `SubagentResult`), `dynamic.ts` (`resolveSpec`), `assemblies.ts` (журнал сборок в `luna.db`), `distill.ts` (анализ журнала одним запросом и проверка кандидатов кодом), `worktree.ts` (изоляция в **собственном репозитории Luna** вне проекта — git никогда не запускается над `.git` пользователя), `runner.ts` (`SubagentRunner`), `tools.ts` (`task`, `task_status`, `task_cancel`). `Agent` получает родительский контекст для инструментов (`ToolContext.agent/session/turnId`), фоновые задачи и общие блокировки путей.
- Приложение (`apps/luna/src/extensions/`): `subagents.ts` (`SubagentCatalog` — живой каталог профилей по отпечатку содержимого файлов), `autoprofiles.ts` (сохранение, версии, откат, автоотключение, часовой лимит, недельный анализ), подключение в `buildAgent`, команды `/agents` / `/subagents`, подкоманды `luna agents` / `luna subagents`.
- Сервер: подтверждения субагентов идут через уже существующий путь `<child>:<call>` (`Session.adopt` / `decide`), фоновые — как out-of-turn события; уведомления автопрофилей — через `TurnDeps.deliverNotices`; пересборка агента не закрывает песочницу и MCP, пока живы фоновые задачи старого агента.

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, zod 4.6.7, smol-toml 1.9.1, `@decimalturn/toml-patch` 3.3.2 (правка `subagents.toml` с сохранением комментариев), `bun:sqlite`, git (только над репозиториями Luna).

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` — раздел «Фаза 6. Расширения» (субагенты: встроенные + `subagents.toml`, `unsafe`, worktree, фон, динамические, журнал сборок, `distill`, автопрофили), строка 16 таблицы «Затыки» (пишущие субагенты всегда в worktree, тест на утечку файлов), «Правила работы на всех фазах» (Python — спецификация поведения, сценарии тестов переносятся, без автоматических циклов запросов к LLM, механическая сверка Files/Interfaces). Фаза 6 разбита на 6a (готово), 6b (этот план), 6c (ACP + LSP).

Поведенческая спецификация — Python-версия `~/Desktop/MyProjects/Обучение/Luna_pi` (`PY/…`, только чтение).

## Global Constraints

- **Окружение.**
  - Рабочий каталог `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-6b-subagents` от `main` (`8782322`).
  - Перед командами bun — `export PATH="$HOME/.bun/bin:$PATH"`.
  - TS strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`.
  - `bun run check` зелёный после каждой задачи; `bun run build` и `bun run smoke` — в задаче 9; CI на ubuntu/macos/windows зелёный перед слиянием.
- **Зависимости.** Новых нет. TOML: чтение — `smol-toml` (уже в ядре), правка с сохранением комментариев — `@decimalturn/toml-patch` (уже в приложении).
- **Паритет с Python.** Перенос 1:1: имена инструментов и параметров, схема `task`, тексты результатов, ошибок, предупреждений и уведомлений (включая русские тексты автопрофилей `Luna сохранила профиль …` / `Luna отключила профиль …`), формат `subagents.toml` (`[subagent.<name>]`), порядок слияния (встроенные → пользовательский → проектный; проектный побеждает), лимиты: `max_parallel` 4 (из конфига), `max_steps` 30, `TASK_HEAD` 200, `MIN_RUNS` 5, `MIN_SUCCESS` 0.7, `DISABLE_WINDOW` 10, `DISABLE_MIN_RUNS` 5, `DISABLE_BELOW` 0.5, `MAX_OUTPUT_TOKENS` 4000, `FIELD_CHARS` 1500, `INPUT_CHARS` 60 000, `MAX_STEPS_CAP` 200, `HOUR` 3600 с, `WEEK` 7 дней, `EVERY` 20, превью сводки фоновой задачи 1500 символов. Отличия — только перечисленные в «Решениях» задач.
- **Нагрузка на LLM (R2, правило пользователя).** Ни один путь не создаёт неограниченную автоматическую нагрузку: субагенты — глубина 1 (`task`/`task_*`/`manage_*`/`save_skill` детям недоступны), параллельно ≤ `max_parallel`, шаги ≤ `max_steps` профиля и потолок `[subagents] max_steps` для динамических, бюджет `max_cost` проверяется до старта и после ожидания слота; `distill` — ровно один запрос за анализ, не чаще раза в час на пользователя (атомарный `claimMeta` в БД, межпроцессно), один фоновый анализ на процесс, автоотключение плохих профилей; фоновых задач в очереди и в работе — не больше 16 на сессию (`MAX_SESSION_BACKGROUND`), сверх — отказ `task`, а не очередь. Все провайдеры детей и анализа — через общий rate gate процесса. Тесты — только `FakeProvider`, без сети.
- **Безопасность фаз 3–6a сохраняется:**
  - процессы — только через `platform/process.ts`; git — только через `platform/git.ts` `runGit` (свой `GIT_DIR`, без конфига, хуков и секретов пользователя); над `.git` пользователя git **не запускается** (как `turn/gitinfo.ts` и `undo.ts`);
  - проектный `.luna/subagents.toml` читается только для доверенной папки (`buildAgent` уже вызывается только для неё; `luna agents` проверяет доверие сам);
  - пути — через `Workspace`/`AbsPath`; запись в проект — `writeProjectFileAsync` (ссылки, FIFO и жёсткие ссылки не пропускаются);
  - подтверждения у субагента — та же политика, что у родителя (`Policy.child`): правила, yolo, `approvalTools`, `requiresApproval` MCP-инструментов.
- **Тесты.**
  - Не ходят в сеть; `FakeProvider`; временные `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `LUNA_DB`.
  - git в тестах: репозитории-фикстуры создаются системным git с `-c user.email=t@t -c user.name=t` (тест может запускать git над своим временным каталогом — запрет касается кода Luna).
  - Windows: канонические временные пути (`realpathSync.native`), очистка с `maxRetries`; хотя бы один тест worktree — в каталоге с пробелом и кириллицей (`проект с пробелом`).
- **Код.** `LunaError`; `assertNever`; мутирующий инструмент обязан иметь `describe`; Python-хелперы — из `@luna/protocol`/`pystr.ts` (`pyRepr`, `pyStr`, `pyFormatG`, `pySlice`); общие fs-хелперы — `util/fsx.ts`; инструменты на JSON Schema — `jsonTool` ядра (задача 1).

## Review Focus

1. **Файлы пишущего субагента и основное дерево.** Субагент с `write_file`/`edit_file`/`execute` (в том числе `unsafe` MCP-инструмент) правит файлы, падает, отменяется посреди работы или упирается в `max_steps`: основное дерево проекта не меняется ни в одном случае, worktree удалён, сделанное сохранено (ветка в репозитории Luna и patch-файл `.luna/worktrees/<session>.patch`), patch применяется подсказанной командой; два параллельных писателя не видят файлов друг друга; путь проекта с пробелом и кириллицей работает. Тесты: задачи 4, 5, 9.
2. **Подтверждение действия субагента.** Ребёнок вызывает мутирующий инструмент: в потоке родителя `approval_needed` с id `<child>:<call>` и описанием `<имя> › …`; approve/reject/edit доходит до ребёнка; фоновый субагент спрашивает вне хода (клиент, подключившийся позже, видит запрос); без клиента (`--no-server`) действует тот же `approver`, что у родителя (`rejectAll` без `--yes`). Тесты: задачи 5, 9.
3. **`subagents.toml` правят посреди сессии.** Новый или изменённый профиль виден в схеме `task` со следующего шага того же хода и вызывается; битый TOML не ломает идущую сессию — остаются прежние профили, одно предупреждение на версию файла; исправленный файл подхватывается; первая сборка с битым файлом — ошибка конфига (fail closed). Тесты: задача 6.
4. **Нагрузка, которую модель или автоматика может раскрутить.** Модель вызывает десяток `task` за шаг и фоновых задач подряд: одновременно работают не больше `max_parallel`; 17-я фоновая задача сессии (в очереди + в работе) отклоняется с понятным текстом; бюджет проверяется после ожидания слота; запуски детей проходят через rate gate родителя; `distill` из двух процессов/двух триггеров одновременно — один запрос; провалившийся запрос тоже занимает часовое окно. Тесты: задачи 5, 7.
5. **Пересборка агента при живой фоновой задаче.** `/reload`, авто-reload после хода или смена модели, пока фоновый субагент работает: его песочница (Docker) и MCP-серверы не закрываются до конца задачи, новый агент работает, после конца задачи старые ресурсы закрываются ровно один раз; закрытие сессии (`aclose`) отменяет задачу и закрывает сразу. Тесты: задача 6.

---

## Карта файлов

| Файл | Ответственность | Задача |
|---|---|---|
| `packages/core/src/tools/json.ts` | `jsonTool` (инструмент по JSON Schema, бывший `pytool.ts`), `checkArgs`, `optStr` | 1 |
| `apps/luna/src/extensions/pytool.ts` | удаляется (переезд в ядро) | 1 |
| `apps/luna/src/trust.ts` | `isTrusted(workdir, env)` — один хелпер доверия для CLI; `trustedBy(index, workdir)` для сервера | 1 |
| `apps/luna/src/version.ts` | `VERSION` из `package.json` (для `--version` и `clientInfo` MCP) | 1 |
| `packages/core/src/platform/process.ts`, `packages/core/src/mcp/stdio.ts` | относительная команда Windows (`.\bin\x.exe`) — от `cwd` сервера | 1 |
| `packages/core/src/mcp/manager.ts` | `clientVersion` в `clientInfo` | 1 |
| `apps/luna/src/extensions/tools.ts`, `websearch.ts` | `manage_mcp remove` сообщает об ошибке отключения; браузерный `User-Agent` DuckDuckGo | 1 |
| `packages/core/src/subagents/spec.ts` | `SubagentSpec`, константы, `BUILTIN_SUBAGENTS`, `loadSubagents`, `parseSubagentsToml`, `childPrompt`, `SubagentResult`, `renderResult` | 2 |
| `packages/core/src/subagents/dynamic.ts` | `DynamicSettings`, `SubagentRequestError`, `isWriting`, `resolveSpec` | 2 |
| `packages/core/src/subagents/assemblies.ts` | `AssemblyLog` (таблицы `subagent_runs`, `subagent_profile_versions`, `luna_notices`, `subagent_meta`), `RunRecord`, `ProfileVersion` | 3 |
| `packages/core/src/subagents/distill.ts` | `DISTILL_PROMPT`, `renderJournal`, `parseCandidates`, `checkCandidate`, `propose`, `shouldDisable` | 3 |
| `packages/core/src/subagents/worktree.ts` | `SubagentRepo` (репозиторий Luna на проект), `Worktree`, `WorktreeCommitError`, уборка старых веток и patch-файлов (`cleanup`, `git gc --auto`) | 4 |
| `packages/core/src/undo.ts` | экспорт `SNAPSHOT_EXCLUDES` (общий с worktree) | 4 |
| `packages/core/src/subagents/runner.ts` | `SubagentRunner` | 5 |
| `packages/core/src/subagents/tools.ts` | `taskTool`, `taskStatusTool`, `taskCancelTool` | 5 |
| `packages/core/src/subagents/index.ts`, `packages/core/src/index.ts` | реэкспорт | 2–5 |
| `packages/core/src/loop.ts`, `tools/base.ts`, `session.ts`, `background.ts` | `ToolContext.agent/session/turnId`, `AgentOptions.background/locks/name`, геттеры `Agent`; `SessionCreateOptions.parentId`; `BackgroundTasks.start(..., {owner})`, `settled(owner)` | 5 |
| `packages/core/src/providers/rategate.ts` | комментарий про бакет команды (фаза 7) | 5 |
| `apps/luna/src/extensions/subagents.ts` | `subagentFiles`, `subagentStamp`, `SubagentCatalog`, `subagentSummaries` | 6 |
| `apps/luna/src/agent.ts` | `SubagentRunner` + `task*` в `buildAgent`, `BuildAgentOptions.background`, `AgentBundle.subagents` | 6 |
| `apps/luna/src/server/runtime.ts` | без пересборки по `subagents.toml`; отложенное закрытие старого бандла при живых фоновых задачах | 6 |
| `apps/luna/src/server/turns.ts`, `apps/luna/src/cli.ts` | имена субагентов для `@name` из каталога | 6 |
| `apps/luna/src/extensions/autoprofiles.ts` | `AutoProfiles`, `openJournal`, `closeJournals`, `deliverNotices`, `DistillReport`, `reportLines`, `makeOnRecorded`, `stopBackground`, `weeklyDistill`, `fastTarget` | 7 |
| `apps/luna/src/server/app.ts`, `apps/luna/src/server/run.ts` | недельный анализ при старте, остановка анализов при `shutdown` | 7 |
| `apps/luna/src/commands/agents.ts`, `apps/luna/src/commands/index.ts` | `/agents`, `/subagents` | 8 |
| `apps/luna/src/cli/subagents.ts`, `apps/luna/src/cli.ts`, `apps/luna/src/cli/args.ts` | `luna agents [list]`, `luna subagents [distill|history|undo|disable|enable]` | 8 |
| `README.md`, `AGENTS.md`, `apps/luna/test/subagents-e2e.test.ts` | документация, сквозная проверка | 9 |

---

### Task 1: Подготовка — `jsonTool` в ядре, один хелпер доверия, хвосты 6a

Отложенные пункты 6a, которые нужны субагентам или мешают им. Каждый — с тестом.

**Files:**
- Create: `packages/core/src/tools/json.ts`, `packages/core/test/json-tool.test.ts`, `apps/luna/src/trust.ts`, `apps/luna/test/trust.test.ts`, `apps/luna/src/version.ts`
- Delete: `apps/luna/src/extensions/pytool.ts`
- Modify: `packages/core/src/index.ts` (экспорт `tools/json.ts`), `apps/luna/src/extensions/tools.ts` (импорт `jsonTool`/`optStr` из `@luna/core`; `remove` учитывает `{error}`), `apps/luna/src/extensions/websearch.ts` (`User-Agent`), `packages/core/src/platform/process.ts` (`resolveWindowsCommand(..., cwd)`), `packages/core/src/mcp/stdio.ts` (передаёт `cwd`), `packages/core/src/mcp/manager.ts` (`clientVersion`), `apps/luna/src/agent.ts` (передаёт `clientVersion: VERSION`), `apps/luna/src/cli.ts` (`VERSION` из `version.ts`), `apps/luna/src/cli/mcp.ts`, `apps/luna/src/cli/config.ts`, `apps/luna/src/server/trust.ts` (общий хелпер), `apps/luna/test/credentials.test.ts` (таймаут), `apps/luna/test/extension-tools.test.ts`, `apps/luna/test/websearch.test.ts`, `packages/core/test/process.test.ts`, `packages/core/test/mcp-manager.test.ts`, `packages/core/test/fixtures/mcp-echo-server.ts` (инструмент `whoami`)

**Behaviour spec:**
- `jsonTool` — перенос `pyTool` 1:1 плюс три исправления: (а) ожидание `run` обёрнуто в `untilAborted` (как `defineTool`): инструмент, проигнорировавший сигнал, не держит отменённый ход; (б) `ToolError` из `run` → `fail("<name>: <message>")` (как `defineTool`), прочее — `failure(name, err)`; (в) `describe` при неверных аргументах — `argsPreview(args)`, а не `def.describe({})`.
- `resolveWindowsCommand(command, env, exists, cwd?)`: команда с разделителем пути и **не абсолютная** (`.\bin\x.exe`, `bin/x`) ищется относительно `cwd` (`win32.resolve(cwd, command)`), а не каталога процесса Luna; абсолютная — как была; без разделителя — по `PATH`. `ProcessStdioTransport` передаёт итоговый `cwd` сервера (с учётом `spec.cwd`).
- `McpManagerOptions.clientVersion?: string` (по умолчанию `"0.0.0"` только для тестов ядра); `buildAgent` и `luna mcp test` передают `VERSION`.
- `manage_mcp remove`: если `live.mcpRemoved` вернул `{error}` — `ok("removed 'x'; its tools stay until /reload: <error>")` (запись в `mcp.json` уже удалена — это не ошибка вызова, но модель знает, что инструменты ещё видны).
- DuckDuckGo: заголовок `User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36` (константа `BROWSER_UA` в `websearch.ts`); Tavily/Brave — без изменений.
- `isTrusted(workdir, env): boolean` — бывшая копия из `cli/mcp.ts` (ошибка базы → `LunaConfigError("cannot check folder trust (<db>): …")`); `cli/config.ts` и `cli/mcp.ts` вызывают его; `server/trust.ts` оставляет долгоживущее соединение, но проверку делает общей `trustedBy(index, workdir)` (`toAbsPath` + `index.isTrusted`, исключение → `false`).
- `credentials.test.ts` «concurrent writers…»: явный таймаут `30_000` третьим аргументом `test` (флак на Windows CI).

**Interfaces — Produces:**
```ts
// packages/core/src/tools/json.ts
export interface ArgSchema {
  type: "string" | "integer" | "number" | "boolean" | "array" | "object";
  description?: string;
  enum?: readonly unknown[];
  items?: ArgSchema;
  default?: unknown;
  minimum?: number;
}
export interface JsonToolDef {
  name: string;
  description: string;
  properties: Record<string, ArgSchema>;
  required?: readonly string[];
  mutating: boolean;
  /** Описание для подтверждения; вызывается только с проверенными аргументами. */
  describe(args: Record<string, unknown>): string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>;
}
export function checkArgs(def: Pick<JsonToolDef, "properties" | "required">, args: Record<string, unknown>): string | null;
export function jsonTool(def: JsonToolDef): Tool;
export const optStr: (args: Record<string, unknown>, key: string) => string | undefined;

// apps/luna/src/trust.ts
export function isTrusted(workdir: string, env: Record<string, string | undefined>): boolean;
export function trustedBy(index: ProjectIndex, workdir: string): boolean;

// apps/luna/src/version.ts
export const VERSION: string;

// packages/core/src/platform/process.ts
export function resolveWindowsCommand(
  command: string,
  env: Record<string, string | undefined>,
  exists?: (path: string) => boolean,
  cwd?: string,
): string | null;
```

- [ ] **Step 1: Тесты `jsonTool`** — `packages/core/test/json-tool.test.ts` (перенести сценарии проверки аргументов из `apps/luna/test/extension-tools.test.ts`, если они там на `checkArgs`, и добавить три новых):

```ts
import { describe, expect, test } from "bun:test";
import { jsonTool, ToolError, newToolState, toAbsPath, Workspace, LocalSandbox } from "@luna/core";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ws = new Workspace(toAbsPath(mkdtempSync(join(tmpdir(), "luna-json-"))));
const ctx = (signal = new AbortController().signal) => ({
  workspace: ws, signal, sessionId: "s", callId: "c", state: newToolState(),
  sandbox: new LocalSandbox(), emit: () => {},
});

describe("jsonTool", () => {
  test("a run that ignores the signal does not hold a cancelled call", async () => {
    const tool = jsonTool({
      name: "stuck", description: "d", properties: {}, mutating: false,
      describe: () => "", run: () => new Promise(() => {}),
    });
    const ac = new AbortController();
    const pending = tool.invoke(ctx(ac.signal), {});
    ac.abort();
    expect((await pending).content).toEqual([{ type: "text", text: "stuck cancelled by the user" }]);
  });

  test("ToolError is a plain error result", async () => {
    const tool = jsonTool({
      name: "t", description: "d", properties: {}, mutating: false, describe: () => "",
      run: async () => { throw new ToolError("bad path"); },
    });
    const out = await tool.invoke(ctx(), {});
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([{ type: "text", text: "t: bad path" }]);
  });

  test("describe falls back to argsPreview on invalid args", () => {
    const tool = jsonTool({
      name: "t", description: "d", properties: { name: { type: "string" } }, mutating: true,
      describe: (a) => `add ${String(a.name)}`, run: async () => { throw new Error("unused"); },
    });
    expect(tool.describe({ name: "x" })).toBe("add x");
    expect(tool.describe({ name: 5, other: "rm -rf /" })).toBe("rm -rf /");
  });
});
```

- [ ] **Step 2: Тесты хвостов 6a.**
  - `packages/core/test/process.test.ts`: `resolveWindowsCommand(".\\bin\\x.exe", {PATHEXT: ".EXE"}, (p) => p === "C:\\proj\\bin\\x.exe", "C:\\proj")` → `"C:\\proj\\bin\\x.exe"`; без `cwd` — прежнее поведение (функция чистая, тест идёт на всех ОС: пути `win32`).
  - `packages/core/test/mcp-manager.test.ts`: фикстура получает инструмент `whoami` (возвращает `JSON.stringify(clientInfo)` из `initialize`); `new McpManager(..., { clientVersion: "9.9.9", … })` → `echo_whoami` отвечает `{"name":"luna","version":"9.9.9"}`.
  - `apps/luna/test/extension-tools.test.ts`: `LiveExtensions.mcpRemoved` возвращает `{ error: "the agent is closed" }` → текст `removed 'x'; its tools stay until /reload: the agent is closed`, `isError === false`, файл `mcp.json` без `x`.
  - `apps/luna/test/websearch.test.ts`: поддельный `fetch` для `html.duckduckgo.com` фиксирует заголовки → `User-Agent` начинается с `Mozilla/5.0`.
  - `apps/luna/test/trust.test.ts`: доверенная папка → `true`; недоверенная → `false`; `LUNA_DB` указывает на каталог → `LunaConfigError` с `cannot check folder trust`; `trustedBy` при закрытом индексе → `false`.
- [ ] **Step 3: Запустить** `bun test packages/core/test/json-tool.test.ts packages/core/test/process.test.ts packages/core/test/mcp-manager.test.ts apps/luna/test/extension-tools.test.ts apps/luna/test/websearch.test.ts apps/luna/test/trust.test.ts` — новые тесты падают (нет `jsonTool`, `trust.ts`, …).
- [ ] **Step 4: Реализация.** `json.ts`: перенести `pytool.ts`; `invoke`:

```ts
async invoke(ctx, args) {
  if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
  const problem = checkArgs(def, args);
  if (problem !== null) return fail(`invalid arguments for ${def.name}: ${problem}`);
  try {
    return await untilAborted(def.run(args, ctx), ctx.signal);
  } catch (err) {
    if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
    if (err instanceof ToolError) return fail(`${def.name}: ${err.message}`);
    return failure(def.name, err);
  }
},
describe: (args) => (checkArgs(def, args) === null ? def.describe(args) : argsPreview(args)),
```
`untilAborted` вынести из `tools/base.ts` в экспортируемый (внутри пакета) хелпер и использовать в обоих местах. Остальное — по Behaviour spec. В `credentials.test.ts`: `test("concurrent writers in separate processes never lose a key", async () => { … }, 30_000);`.
- [ ] **Step 5:** `bun run check` — зелёный.
- [ ] **Step 6: Commit**
```bash
git add -A packages/core apps/luna
git commit -m "refactor: jsonTool in core, one trust helper, 6a follow-ups"
```

---

### Task 2: Профили субагентов, загрузчик `subagents.toml`, динамические сборки

**Files:**
- Create: `packages/core/src/subagents/spec.ts`, `packages/core/src/subagents/dynamic.ts`, `packages/core/src/subagents/index.ts`, `packages/core/test/subagents-spec.test.ts`, `packages/core/test/subagents-dynamic.test.ts`
- Modify: `packages/core/src/index.ts` (`export * from "./subagents/index.ts"`)

**Behaviour spec:**
- `PY/packages/luna-core/src/luna_core/subagents.py` — 1:1: `READ_ONLY`, `WRITE_TOOLS`, `VALID_TOOLS`, `CHILD_FORBIDDEN`, `ISOLATION`, `SubagentSpec` (+ `writes`, `to_dict`/`from_dict` — неизвестные ключи игнорируются), `BUILTIN_SUBAGENTS` (тексты дословно), `_check_types` (тексты `"<path>: [subagent.<name>] <key> must be <label>, got <repr>"`; `true` — не число), `load_subagents` (нет файла — пропуск; битый TOML → `cannot read <path>: …`; `subagent` не таблица; запись не таблица; запрещённые инструменты; мутирующие без `unsafe = true` — текст про `unsafe = true`; предупреждение `subagent '<name>' may change files or run commands (rules, approvals and undo still apply)`; `isolation` вне `ISOLATION`; `disabled = true` убирает профиль, в том числе встроенный; неизвестные инструменты загружаются как есть), `child_prompt`, `SubagentResult.render` (тексты дословно, кроме блока про изменения — он ниже).
- `PY/packages/luna-core/src/luna_core/dynamic.py` — 1:1: `DYNAMIC_FIELDS`, `is_writing`, `resolve_spec` со всеми текстами ошибок; дубликаты инструментов схлопываются с сохранением порядка; явный пустой `tools: []` — ошибка; `max_steps` вне `1…settings.maxSteps` — ошибка; потолок `settings.maxSteps` действует и без `max_steps` в вызове.
- **Блок про изменения в `renderResult`** (ответ родительской модели должен называть точную команду; правило — Решение задачи 4). `<p>` — `result.patch`, `<n>` — `result.newPatch`, `<stat>` — `diffstat || "no changes"`:
  - `gitProject: true` (в корне проекта есть `.git` — Luna это только проверяет, git там не запускает), первый запуск:
    ```
    [changes are committed on branch <branch> in Luna's subagent repository; diff stat:
    <stat>
    apply them to the main working tree with:
    git apply --3way --binary <p>
    (--3way merges them with later edits and stages the result; if git says a blob is missing or the files are not tracked, use: git apply --binary <p>)]
    ```
  - `gitProject: true`, после `resume`: вместо одной команды две строки — `new changes since the last run: git apply --3way --binary <n>` и `all changes: git apply --3way --binary <p>`, затем та же строка про запасной вариант с `git apply --binary <n>`.
  - `gitProject: false`: `apply them to the main working tree with: git apply --binary <p>` (после `resume` — `new changes since the last run: git apply --binary <n>` / `all changes: git apply --binary <p>`); `--3way` не упоминается (вне репозитория он не работает).
  - Хвост `[subagent session <id>; pass it as resume to continue this subagent]` — дословно Python.
- **Решение: `isolation = "none"` у пишущего профиля загружается, но не действует** — загрузчик предупреждает `subagent '<name>': isolation = "none" is ignored: subagents that change files always run in a git worktree`, раннер (задача 5) всё равно даёт worktree — почему: строка 16 спеки и требование R3 («пишущие всегда в worktree»); отказ загрузки сломал бы существующие `subagents.toml` пользователя целиком — цена, если неверно: пользователь, которому нужна прямая правка дерева субагентом, её не получит (обход — применить patch, задача 4).
- **Решение: целое из TOML** — `max_steps`/`version` проверяются как `Number.isInteger(value)`; `smol-toml` отдаёт `30` и `30.0` одинаково, поэтому `max_steps = 30.0` принимается (в Python — ошибка) — цена: такая опечатка не ловится; неопасно.
- Тесты — `PY/packages/luna-core/tests/test_subagents.py` (части про загрузчик и спецификацию: `test_load_subagents_validation`, `test_malformed_subagent_values_name_the_file_and_key`, `test_subagent_entry_that_is_not_a_table_is_a_config_error`, `test_spec_round_trips_through_a_dict`, `test_loader_accepts_mcp_tools_skills_and_context`, `test_loader_rejects_delegation_tools_and_skips_disabled`, `test_loader_type_checks_the_new_keys`, `test_dynamic_settings_defaults_and_forbidden_set`, `test_profile_mutating_tool_needs_unsafe`, `test_code_built_spec_keeps_builtin_write_tools`), `PY/tests/test_subagents.py` (8, на уровне ядра: файлы передаются списком), `PY/packages/luna-core/tests/test_dynamic.py` (части про `resolve_spec`: первые 11 и `test_settings_max_steps_caps_a_dynamic_call_without_max_steps`; части про инструмент `task` — в задаче 5). Имя профиля в `[subagent.<name>]` загрузчик не проверяет — как Python (проверка имён `^[a-z][a-z0-9-]{1,39}$` есть только у кандидатов автопрофилей, задача 3).

**Interfaces — Produces:**
```ts
// packages/core/src/subagents/spec.ts
export const READ_ONLY: readonly string[]; // ["ls","read_file","glob","grep"]
export const WRITE_TOOLS: readonly string[]; // ["write_file","edit_file","delete","execute"]
export const VALID_TOOLS: ReadonlySet<string>;
export const CHILD_FORBIDDEN: ReadonlySet<string>; // task, task_status, task_cancel, manage_mcp, manage_skills, save_skill
export const ISOLATION: readonly ["auto", "none", "worktree"];
export type Isolation = (typeof ISOLATION)[number];
export interface SubagentSpec {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly tools: readonly string[];
  readonly model: string | null;
  readonly unsafe: boolean;
  readonly isolation: Isolation;
  readonly maxSteps: number;
  readonly maxCost: number | null;
  readonly skills: readonly string[];
  readonly context: string;
  readonly auto: boolean;
  readonly disabled: boolean;
  readonly version: number;
}
export function makeSpec(name: string, description: string, prompt: string, rest?: Partial<Omit<SubagentSpec, "name" | "description" | "prompt">>): SubagentSpec;
export function specWrites(spec: SubagentSpec): boolean;
/** Python `to_dict`: ключи snake_case (`max_steps`, `max_cost`) — так их хранят журнал и метаданные сессии. */
export function specToDict(spec: SubagentSpec): Record<string, unknown>;
export function specFromDict(data: Record<string, unknown>): SubagentSpec; // бросает TypeError на неверных типах
export const BUILTIN_SUBAGENTS: Readonly<Record<string, SubagentSpec>>;
export class SubagentConfigError extends LunaError {}
export function loadSubagents(files: readonly string[], opts?: { onWarn?: (text: string) => void }): Record<string, SubagentSpec>;
export function childPrompt(spec: SubagentSpec, skillBodies: ReadonlyArray<readonly [string, string]>): string;
export interface SubagentResult {
  name: string; ok: boolean; text: string; error: string;
  branch: string | null; base: string | null; diffstat: string;
  /** Patch-файлы относительно проекта: все изменения и (после resume) новые с прошлого запуска. */
  patch: string | null; newPatch: string | null;
  sessionId: string; steps: number; cost: number;
  hitMaxSteps: boolean; cancelled: boolean; dynamic: boolean;
  spec: SubagentSpec | null;
  prevTip: string | null;
  /** В корне проекта есть `.git`: подсказка применения — `git apply --3way` с запасным вариантом. */
  gitProject: boolean;
}
export function subagentResult(name: string, ok: boolean, text: string, error: string, rest?: Partial<SubagentResult>): SubagentResult;
export function renderResult(result: SubagentResult): string;

// packages/core/src/subagents/dynamic.ts
export interface DynamicSettings { enabled: boolean; allowWrite: boolean; models: readonly string[]; maxSteps: number }
export const DEFAULT_DYNAMIC: DynamicSettings; // {enabled: true, allowWrite: false, models: [], maxSteps: 30}
export const DYNAMIC_FIELDS: readonly string[]; // prompt, tools, skills, model, context
export class SubagentRequestError extends LunaError {}
export function isWriting(name: string, parentTools: ReadonlyMap<string, Tool>): boolean;
export function resolveSpec(
  base: SubagentSpec,
  args: Record<string, unknown>,
  opts: { parentTools: ReadonlyMap<string, Tool>; skills: Iterable<string>; settings: DynamicSettings },
): { spec: SubagentSpec; dynamic: boolean };
```

- [ ] **Step 1: Тесты загрузчика** — `packages/core/test/subagents-spec.test.ts`, первый — порт `test_load_subagents_validation`:

```ts
test("loader: overrides, unsafe and unknown tools", () => {
  const good = join(dir, "a.toml");
  writeFileSync(good,
    '[subagent.researcher]\ndescription = "mine"\nprompt = "p"\n' +
    '[subagent.fixer]\ntools = ["read_file", "edit_file"]\nunsafe = true\nisolation = "none"\n');
  const warned: string[] = [];
  const specs = loadSubagents([good, join(dir, "missing.toml")], { onWarn: (t) => warned.push(t) });
  expect(specs.researcher?.description).toBe("mine");
  expect(specWrites(specs.fixer as SubagentSpec)).toBe(true);
  expect(specs["general-purpose"]).toBeDefined();
  expect(warned).toContain("subagent 'fixer' may change files or run commands (rules, approvals and undo still apply)");
  expect(warned).toContain('subagent \'fixer\': isolation = "none" is ignored: subagents that change files always run in a git worktree');
  const bad = join(dir, "b.toml");
  writeFileSync(bad, '[subagent.x]\ntools = ["edit_file"]\n');
  expect(() => loadSubagents([bad])).toThrow(/unsafe = true/);
  writeFileSync(bad, '[subagent.x]\ntools = ["teleport"]\n');
  expect(loadSubagents([bad]).x?.tools).toEqual(["teleport"]);
});

test("malformed values name the file and the key", () => {
  const f = join(dir, "s.toml");
  writeFileSync(f, "[subagent.x]\nmax_steps = true\n");
  expect(() => loadSubagents([f])).toThrow(`${f}: [subagent.x] max_steps must be an integer, got True`);
  writeFileSync(f, '[subagent.x]\nunsafe = "yes"\n');
  expect(() => loadSubagents([f])).toThrow(`${f}: [subagent.x] unsafe must be a boolean (unsafe = true or unsafe = false), got 'yes'`);
});
```
Остальные сценарии из списка Behaviour spec — по одному `test` на Python-тест, имена — английский перевод Python-имени.
- [ ] **Step 2: Тесты `resolveSpec`** — `packages/core/test/subagents-dynamic.test.ts`, например:

```ts
const parentTools = new Map(builtinTools().map((t) => [t.name, t] as const));
const settings = { ...DEFAULT_DYNAMIC };
const base = BUILTIN_SUBAGENTS.researcher as SubagentSpec;

test("plain call returns the base unchanged", () => {
  expect(resolveSpec(base, { description: "x" }, { parentTools, skills: [], settings })).toEqual({ spec: base, dynamic: false });
});
test("write tools need allow_write", () => {
  expect(() => resolveSpec(base, { tools: ["read_file", "edit_file"] }, { parentTools, skills: [], settings }))
    .toThrow("['edit_file'] change files or run commands; dynamic subagents are read-only unless the user sets [subagents] allow_write = true");
});
test("settings.maxSteps caps a dynamic call without max_steps", () => {
  const { spec } = resolveSpec(base, { prompt: "p" }, { parentTools, skills: [], settings: { ...settings, maxSteps: 7 } });
  expect(spec.maxSteps).toBe(7);
});
```
- [ ] **Step 3:** `bun test packages/core/test/subagents-spec.test.ts packages/core/test/subagents-dynamic.test.ts` — FAIL (модулей нет).
- [ ] **Step 4: Реализация** `spec.ts` и `dynamic.ts` по Behaviour spec; `repr` значений — `pyRepr`, списки — `pyStr(sorted)` (как Python `sorted(...)` в f-строке: `['a', 'b']`). TOML читается `readTextBounded` (1 MiB) + `smol-toml` `parse`.
- [ ] **Step 5:** тесты зелёные, `bun run check`.
- [ ] **Step 6: Commit** `git add packages/core && git commit -m "feat(subagents): profiles, subagents.toml loader, dynamic assemblies"`

---

### Task 3: Журнал сборок и `distill`

**Files:**
- Create: `packages/core/src/subagents/assemblies.ts`, `packages/core/src/subagents/distill.ts`, `packages/core/test/assemblies.test.ts`, `packages/core/test/distill.test.ts`
- Modify: `packages/core/src/subagents/index.ts`

**Behaviour spec:**
- `PY/packages/luna-core/src/luna_core/assemblies.py` — 1:1: DDL (имена таблиц и столбцов дословно), `record` (голова задачи — `TASK_HEAD` кодовых точек, `pySlice`), `get`, `pending(limit)` (новейшие `limit`, старые первыми), `lastId`, `countAfter`, `mark`, `recentFor` (фильтры `afterTs`, `dynamic`, `workdir`), `addVersion`, `versions(name?, limit=50)` (новые первыми), `setUndone`, `pushNotice`, `drainNotices` (каждое — один раз), `getMeta`, `setMeta`, `claimMeta(key, {expect, value})` (атомарно через `BEGIN IMMEDIATE`), `close`. Отдельное соединение `openSqlite(path)` к тому же файлу `luna.db`, что журнал событий (WAL, `busy_timeout`).
- `PY/packages/luna-core/src/luna_core/distill.py` — 1:1: константы, `DISTILL_PROMPT` дословно, `renderJournal` (JSON-строки как `json.dumps(..., ensure_ascii=False)`: порядок ключей, разделители `", "`/`": "` — через хелпер `pyJsonDumps` в `distill.ts`; новейшие сохраняются при переполнении `INPUT_CHARS`), `parseCandidates` (от первой `{` до последней `}`; всё кривое отбрасывается без исключений; имя — `^[a-z][a-z0-9-]{1,39}$`, проверка `fullmatch`-семантики: `"ab\n"` отклоняется), `checkCandidate` (тексты причин дословно: `only N runs (needs 5)`, `N/M succeeded (needs 70 %)`, `subagents cannot use …`, `tools never used by its runs: …`, `skills never used by its runs: …`, `name '<n>' belongs to a hand-written profile`, `it writes, but [subagents] allow_write = false`), `propose` (пустой журнал — без запроса; ровно один `provider.stream`; `ProviderError` → `DistillError`), `shouldDisable`.
- `RunRecord.success` — геттер-функция `runSuccess(r)` (`ok && !cancelled && !hitMaxSteps`).
- Тесты — `PY/packages/luna-core/tests/test_assemblies.py` (9) и `PY/packages/luna-core/tests/test_distill.py` (17); `test_claim_is_atomic_across_connections` — два `AssemblyLog` на одном файле, одновременные `claimMeta` с одним `expect` → ровно один `true`; `test_shares_file_with_event_log` — `EventLog` и `AssemblyLog` на одном `luna.db`, обе схемы работают. Плюс: имя кандидата `"ab\n"` отклонено.

**Interfaces — Produces:**
```ts
// assemblies.ts
export const TASK_HEAD = 200;
export interface RunRecord {
  id: number; ts: number; workdir: string; parentSession: string; childSession: string;
  baseProfile: string; dynamic: boolean; spec: Record<string, unknown>; taskHead: string;
  ok: boolean; cancelled: boolean; hitMaxSteps: boolean; steps: number; cost: number;
  mutating: readonly string[]; profileName: string | null;
}
export const runSuccess: (r: RunRecord) => boolean;
export interface ProfileVersion {
  id: number; ts: number; name: string; path: string; action: string; version: number;
  spec: Record<string, unknown> | null; prev: Record<string, unknown> | null; note: string; undone: boolean;
}
export interface RecordInput {
  workdir: string; parentSession: string; childSession: string; baseProfile: string;
  dynamic: boolean; spec: Record<string, unknown>; task: string; ok: boolean;
  cancelled: boolean; hitMaxSteps: boolean; steps: number; cost: number;
  mutating?: readonly string[]; now?: number;
}
export class AssemblyLog {
  constructor(path: string);
  record(input: RecordInput): RunRecord;
  get(id: number): RunRecord | null;
  pending(limit?: number): RunRecord[];
  lastId(): number;
  countAfter(id: number): number;
  mark(ids: Iterable<number>, profileName: string): void;
  recentFor(name: string, limit?: number, opts?: { afterTs?: number | null; dynamic?: boolean; workdir?: string }): RunRecord[];
  addVersion(v: { name: string; path: string; action: string; version: number; spec: Record<string, unknown> | null; prev: Record<string, unknown> | null; note?: string; now?: number }): ProfileVersion;
  versions(name?: string | null, limit?: number): ProfileVersion[];
  setUndone(id: number): void;
  pushNotice(level: string, text: string): void;
  drainNotices(): Array<[string, string]>;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  claimMeta(key: string, opts: { expect: string | null; value: string }): boolean;
  close(): void;
}

// distill.ts
export const MIN_RUNS = 5, MIN_SUCCESS = 0.7, DISABLE_WINDOW = 10, DISABLE_MIN_RUNS = 5,
  DISABLE_BELOW = 0.5, MAX_OUTPUT_TOKENS = 4000, FIELD_CHARS = 1500, INPUT_CHARS = 60_000, MAX_STEPS_CAP = 200;
export const DISTILL_PROMPT: string;
export class DistillError extends LunaError {}
export interface Candidate {
  name: string; description: string; prompt: string; tools: readonly string[]; skills: readonly string[];
  model: string | null; context: string; maxSteps: number; runs: readonly number[];
}
export function candidateToSpec(c: Candidate, opts: { unsafe: boolean; version: number }): SubagentSpec; // auto: true, isolation "auto"
export interface Verdict {
  candidate: Candidate; ok: boolean; reason: string; runs: readonly number[];
  successes: number; workdirs: readonly string[]; writes: boolean;
}
export function renderJournal(records: readonly RunRecord[]): string;
export function parseCandidates(text: string): Candidate[];
export function checkCandidate(c: Candidate, runsById: ReadonlyMap<number, RunRecord>, opts: { taken: ReadonlyMap<string, boolean>; allowWrite: boolean }): Verdict;
export function propose(provider: Provider, model: string, records: readonly RunRecord[], signal?: AbortSignal): Promise<Candidate[]>;
export function shouldDisable(recentNewestFirst: readonly RunRecord[]): boolean;
```

- [ ] **Step 1: Тесты журнала** (`assemblies.test.ts`), например:

```ts
test("claim is atomic across connections", async () => {
  const path = join(dir, "luna.db");
  const a = new AssemblyLog(path);
  const b = new AssemblyLog(path);
  try {
    const results = await Promise.all([
      Promise.resolve().then(() => a.claimMeta("distill_last_ts", { expect: null, value: "1" })),
      Promise.resolve().then(() => b.claimMeta("distill_last_ts", { expect: null, value: "2" })),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  } finally { a.close(); b.close(); }
});

test("notices drain once", () => {
  log.pushNotice("info", "one");
  log.pushNotice("warn", "two");
  expect(log.drainNotices()).toEqual([["info", "one"], ["warn", "two"]]);
  expect(log.drainNotices()).toEqual([]);
});
```
- [ ] **Step 2: Тесты `distill`** (`distill.test.ts`), например:

```ts
test("propose sends exactly one request and nothing for an empty journal", async () => {
  const provider = new FakeProvider([FakeProvider.text('{"profiles": []}')]);
  expect(await propose(provider, "fast", [])).toEqual([]);
  expect(provider.requests).toHaveLength(0);
  await propose(provider, "fast", [record(1)]);
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0]?.system).toBe(DISTILL_PROMPT);
  expect(provider.requests[0]?.maxTokens).toBe(MAX_OUTPUT_TOKENS);
});

test("render has no answers and is capped", () => {
  const many = Array.from({ length: 200 }, (_, i) => record(i + 1, { prompt: "x".repeat(3000) }));
  const text = renderJournal(many);
  expect(text.length).toBeLessThanOrEqual(INPUT_CHARS);
  expect(text).toContain('"id": 200');      // новейшие сохранены
  expect(text).not.toContain('"id": 1,');
  expect(text).not.toContain("answer");
});
```
- [ ] **Step 3:** запустить — FAIL.
- [ ] **Step 4: Реализация** по Behaviour spec. Ошибки `bun:sqlite` в `record` не перехватываются здесь (это делает раннер, задача 5).
- [ ] **Step 5:** зелёные, `bun run check`.
- [ ] **Step 6: Commit** `git commit -m "feat(subagents): assembly journal and distill"`

---

### Task 4: Изоляция пишущих субагентов в репозитории Luna

**Files:**
- Create: `packages/core/src/subagents/worktree.ts`, `packages/core/test/subagents-worktree.test.ts`, `packages/core/test/fixtures/worktree-locker.ts`
- Modify: `packages/core/src/undo.ts` (экспорт `SNAPSHOT_EXCLUDES` вместо локального `EXCLUDES`), `packages/core/src/subagents/index.ts`

**Решение: worktree живёт в собственном репозитории Luna, а не в `.git` пользователя** — Luna создаёт на проект репозиторий `userStateDir()/subagents/<sha256(realpath(root))[:16]>/repo.git` (как теневой репозиторий `/undo`), снимок рабочего дерева пишет туда через временный индекс (`GIT_DIR` = репозиторий Luna, `GIT_WORK_TREE` = корень проекта — так уже делает `UndoJournal.snapshotTree`), коммитит базу, а `git worktree add` (тоже в репозитории Luna) создаёт рабочее дерево `<root>/.luna/worktrees/<subId>` на ветке `luna/sub/<subId>`. Все команды — через `runGit` с явными `gitDir` (админ-каталог worktree `repo.git/worktrees/<subId>`) и `workTree`; `.git`-файл внутри worktree Luna никогда не использует для поиска репозитория. Изменения передаются родителю patch-файлом `<root>/.luna/worktrees/<childSession>.patch` (`git diff --binary base branch`) и, после `resume`, `<childSession>.new.patch` (с прошлой вершины) — почему: `platform/git.ts` и `turn/gitinfo.ts` закрепили инвариант «git Luna не читает репозиторий пользователя» (его `.git/config`, хуки и `.git/info` может переписать модель, в том числе из Docker), а Python-вариант (`git worktree add` над `.git` пользователя) его нарушает; бонус — изоляция работает и в проектах без git и в подпапке репозитория. Цена, если неверно: ветки `luna/sub/*` не видны в `git log` пользователя; `git apply --3way` сливает с поздними правками родителя только когда исходные блобы есть в репозитории пользователя (закоммиченные/проиндексированные файлы), иначе родитель применяет patch без `--3way` или с `--reject`; размер репозитория Luna растёт с каждым снимком — его ограничивает уборка ниже. Фаза 7 (режим команды, ветка `luna/team/<id>`) вернётся к вопросу веток в репозитории пользователя — здесь только ссылка вперёд, 6b его не решает.

**Решение: уборка старых веток (решение пользователя)** — при создании worktree, не чаще одного раза на процесс для проекта (множество `CLEANED` на уровне модуля, ключ — `gitDir`), `SubagentRepo.cleanup` под той же блокировкой: удаляет ветки `luna/sub/*`, чья вершина старше 14 дней (время коммиттера вершины, `for-each-ref --format=%(refname) %(committerdate:unix)`), и patch-файлы `.luna/worktrees/*.patch` / `*.new.patch` старше 14 дней (mtime); **никогда** не трогает ветку, у которой есть зарегистрированный worktree (`git worktree list --porcelain` репозитория Luna), и ветку/patch дочерней сессии, которая сейчас идёт (раннер передаёт `active: { subIds, sessions }` — свои `running`); затем `git gc --auto` только над репозиторием Luna (`runGit`, `gitDir` Luna). Сбой уборки — `console.warn`, создание worktree продолжается. Patch-файлы чистятся только по возрасту и по списку активных сессий (имя файла — id дочерней сессии), сопоставлять их с ветками не нужно. `resume` сессии, чья ветка убрана, — отказ `subagent session '<id>' is older than 14 days; its changes were cleaned up and it cannot be resumed` (раннер, задача 5), а не тихий старт с нового снимка — почему: решение пользователя; без уборки репозиторий Luna растёт с каждым запуском пишущего субагента, а `gc --auto` сам решает, нужно ли паковать. Цена, если неверно: через 14 дней нельзя продолжить старый субагент и пропадает его patch; если пользователь не успел применить изменения, они теряются (подсказка в результате уже выдана; восстановить можно только до `gc`).

**Behaviour spec:**
- `PY/.../subagents.py` `create_worktree` / `_create_worktree` / `_prune_worktrees` / `finish_worktree` / `_finish_worktree` / `WorktreeCommitError` / `_branch_tip` / `_worktree_lock` — по смыслу, с заменой репозитория:
  - `create(subId, {branch, base})`: под блокировкой; сначала `prune` (`git worktree prune` в репозитории Luna; каталоги в `.luna/worktrees/`, не зарегистрированные как worktree репозитория Luna, удаляются, симлинки — нет); если передана существующая ветка (`rev-parse --verify -q`) и `base` — worktree этой ветки, `base` прежний; иначе снимок (`add -A -- . ` + `SNAPSHOT_EXCLUDES`, коды 0/1, `write-tree`), `commit-tree -m "luna: subagent base"` (без родителя), ветка `luna/sub/<subId>`. Сбой — `LunaError("could not snapshot the working tree for the subagent")` / `git worktree add failed: <stderr>`.
  - `finish(wt, message)`: `add -A` в worktree; есть изменения — `commit --no-verify -qm <message>` (подпись и хуки и так выключены `gitHardening`); сбой — `WorktreeCommitError` (worktree и ветка остаются; текст дословно Python: `could not commit the subagent's changes (<detail>); they are kept in the worktree <path> (branch <branch>)`); иначе `diff --stat base branch`, полный `diff --binary base branch`, `worktree remove --force`; ни изменений, ни новых коммитов — ветка удаляется (`branch -D`), результат пустой.
  - Блокировка: внутрипроцессный мьютекс на `gitDir` + `withFileLockAsync(<repo.git>/luna-worktrees.lock)` (межпроцессно: REPL + сервер).
  - Репозиторий Luna создаётся идемпотентно (`init --bare`, конфиг пишет только Luna: `core.bare`, `core.logAllRefUpdates=false`), путь проверяется `secureStatePath` (как `/undo`).
- Нет `git` в системе → `create` бросает `LunaError("git is not available: …")`; раннер превращает это в отказ запуска пишущего субагента (задача 5), без запасного «общего дерева».
- Тесты — по сценариям `PY/packages/luna-core/tests/test_subagents.py`: `test_a_child_without_changes_leaves_no_branch`, `test_orphan_worktree_dirs_are_removed_on_the_next_create`, `test_finish_worktree_commits_despite_a_failing_hook_and_gpgsign` (в TS: глобальный конфиг пользователя с `commit.gpgSign=true` и `core.hooksPath` на падающий хук в `$HOME/.gitconfig` временного `HOME` — коммит проходит), `test_finish_worktree_keeps_the_worktree_when_the_commit_fails` (сломанный объектный каталог репозитория Luna), `test_two_processes_create_and_finish_worktrees_in_one_repo` (фикстура `worktree-locker.ts` в отдельном процессе через `runArgv`), `test_worktree_bookkeeping_waits_for_another_processs_lock`, `test_binary_subagent_changes_apply_with_the_hinted_command`, `test_resume_in_a_worktree_continues_the_branch` (уровень `SubagentRepo`). Неперенесённые с причиной: `test_worktree_isolation_without_git_is_an_error` и `test_root_below_the_git_toplevel_does_not_use_a_worktree` — поведение изменено Решением (worktree есть всегда); вместо них — тесты «проект без git» и «проект в подпапке репозитория».
- Новые тесты: **утечка (R3)** — проект-git с `a.txt`, незакоммиченной правкой `b.txt` и неотслеживаемым `c.txt`; в worktree видны все три с текущим содержимым; запись `new.txt` и правка `a.txt` в worktree не меняют основное дерево (сравнить снимок `readdir` + содержимое до/после, включая `.git` пользователя: `HEAD`, `refs/`, `config` побайтно — в `.git` пользователя ничего не записано); путь проекта `проект с пробелом`; `.gitignore`-файлы проекта (`node_modules/`) в снимок не попадают.
- **Уборка:** в репозитории Luna три ветки — старая (вершина коммита с `GIT_COMMITTER_DATE` 15 дней назад, создаётся в тесте через `runGit` над `repo.gitDir`), старая с зарегистрированным worktree, старая из `active.subIds`, и свежая; patch-файлы `old.patch` / `old.new.patch` (mtime 15 дней назад, `utimesSync`), `live.patch` старый, но `live` в `active.sessions`, и свежий `new.patch` → `cleanup({ now, active, force: true })` удаляет только первую ветку и `old*.patch`; `git gc --auto` вызван над `gitDir` Luna (шпион на `runGit` через инъекцию `run` в `SubagentRepo.open(root, { stateDir, run })`), над `.git` пользователя — нет; второй `create` в том же процессе уборку не повторяет (без `force`).

**Interfaces — Produces:**
```ts
export interface Worktree { readonly path: AbsPath; readonly branch: string; readonly base: string; readonly subId: string }
export interface FinishResult { diffstat: string; diff: string }
export class WorktreeCommitError extends LunaError {
  readonly path: string;
  readonly branch: string;
}
export class SubagentRepo {
  /** Репозиторий Luna для проекта `root` (создаётся при первом вызове). */
  static open(root: AbsPath, opts?: { stateDir?: string; run?: typeof runGit }): Promise<SubagentRepo>;
  readonly root: AbsPath;
  readonly gitDir: string;
  create(subId: string, opts?: { branch?: string | null; base?: string | null }): Promise<Worktree>;
  finish(wt: Worktree, message: string): Promise<FinishResult>;
  diff(from: string, to: string): Promise<string>;
  branchTip(branch: string): Promise<string | null>;
  prune(): Promise<void>;
  /** Не чаще раза на процесс для репозитория: ветки `luna/sub/*` и patch-файлы старше `maxAgeDays` (14), кроме активных; затем `git gc --auto`. Возвращает удалённые имена. */
  cleanup(opts: { now?: number; maxAgeDays?: number; active: { subIds: ReadonlySet<string>; sessions: ReadonlySet<string> }; force?: boolean }): Promise<{ branches: string[]; patches: string[] }>;
}
export function subagentStateDir(root: string, stateDir?: string): string;
export const CLEANUP_MAX_AGE_DAYS = 14;
// undo.ts
export const SNAPSHOT_EXCLUDES: readonly string[]; // [":(exclude).luna/undo", ":(exclude).luna/worktrees"]
```

- [ ] **Step 1: Тест утечки (первым)**:

```ts
test("a worktree child's files never reach the main tree or the user's .git", async () => {
  const root = makeGitProject(join(base, "проект с пробелом")); // a.txt закоммичен, b.txt изменён, c.txt новый
  const before = treeState(root); // Map<relpath, sha256> по всему дереву, включая .git/HEAD, .git/config, .git/refs/**
  const repo = await SubagentRepo.open(root, { stateDir });
  const wt = await repo.create("abc12345");
  expect(readFileSync(join(wt.path, "b.txt"), "utf8")).toBe("edited\n");
  expect(existsSync(join(wt.path, "c.txt"))).toBe(true);
  writeFileSync(join(wt.path, "new.txt"), "child\n");
  writeFileSync(join(wt.path, "a.txt"), "changed by child\n");
  expect(treeState(root, { skip: ".luna/worktrees" })).toEqual(withoutWorktrees(before));
  const { diffstat, diff } = await repo.finish(wt, "luna subagent x: t");
  expect(diffstat).toContain("new.txt");
  expect(existsSync(wt.path)).toBe(false);
  expect(treeState(root, { skip: ".luna/worktrees" })).toEqual(withoutWorktrees(before));
  // patch применяется к копии проекта той командой, что подскажет результат
  const copy = copyProject(root);
  writeFileSync(join(copy, "x.patch"), diff);
  expect(runTestGit(copy, ["apply", "--binary", "x.patch"]).exitCode).toBe(0);
  expect(readFileSync(join(copy, "new.txt"), "utf8")).toBe("child\n");
});
```
(`makeGitProject`, `treeState`, `copyProject`, `runTestGit` — хелперы в начале тест-файла; `runTestGit` — `runArgv(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd })`.)
- [ ] **Step 2: Остальные тесты** из Behaviour spec (пустой запуск без ветки; сироты; хук/подпись; сбой коммита; два процесса; ожидание блокировки; бинарный файл; продолжение ветки; проект без git; подпапка репозитория; уборка).
- [ ] **Step 3:** `bun test packages/core/test/subagents-worktree.test.ts` — FAIL.
- [ ] **Step 4: Реализация** `worktree.ts` (git только `runGit`, таймаут 60 с на команду как Python, `maxOutput` для `diff` — 64 MiB, вывод как UTF-8 с заменой); `undo.ts` — экспорт `SNAPSHOT_EXCLUDES`.
- [ ] **Step 5:** зелёные, `bun run check` (на Windows CI — тест с кириллицей и пробелом обязателен).
- [ ] **Step 6: Commit** `git commit -m "feat(subagents): worktree isolation in Luna's own repository"`

---

### Task 5: `SubagentRunner` и инструменты `task` / `task_status` / `task_cancel`

**Files:**
- Create: `packages/core/src/subagents/runner.ts`, `packages/core/src/subagents/tools.ts`, `packages/core/test/subagents-runner.test.ts`, `packages/core/test/subagents-tools.test.ts`
- Modify: `packages/core/src/tools/base.ts` (`ToolContext`), `packages/core/src/loop.ts` (опции, геттеры, контекст вызова), `packages/core/src/session.ts` (`SessionCreateOptions.parentId`), `packages/core/src/background.ts` (`owner`, `settled`), `packages/core/src/providers/rategate.ts` (комментарий), `packages/core/src/subagents/index.ts`, `packages/core/test/background.test.ts`

**Behaviour spec:**
- `PY/.../subagents.py` `SubagentRunner` — 1:1: `describe`, `_model` (роль из `ROLES` → `roles.get(role)`; явный id → провайдер родителя; ничего → роль `fast`), `_skill_bodies` (`skills are not available in this host`), `_restore` (все тексты отказов при resume; динамическая сборка проверяется по **сегодняшним** `[subagents]`; `maxSteps` зажимается), `run`/`_run` (резерв resume-id до первого `await`; `unknown subagent; available: …`; `isolation must be one of ('auto', 'none', 'worktree')`; бюджет `budget reached (max_cost=$<g>); no new subagent was started` до старта и после ожидания слота; семафор `maxParallel`; отменённый или упавший запуск всё равно коммитит сделанное и убирает worktree, ошибка уборки не прячет исходную; `WorktreeCommitError` → `ok: false`; ветка и base — в метаданные дочерней сессии), `_drive` (недоступные инструменты — `notice warn "<name>: tools not available here: …"`; мутирующие без `unsafe` — `"<name>: <tool> changes things; add unsafe = true to the profile to allow it"`; дочерняя сессия: `title "<name>: <task[:60]>"`, `parentId`, `meta {kind: "subagent", agent, dynamic, spec, isolation}`; `session.adopt(child)` / `release`; ответ — текст последнего ассистентского сообщения хода; `steps` — число ассистентских сообщений; стоимость — разность), `_journal` (только запуск, который начался; ошибка журнала — `console.warn`, запуск не ломается; ошибка `onRecorded` — тоже).
- **Решение: изоляция** — `useWorktree = mode === "worktree" || writes`, где `writes = specWrites(spec) || kept.some(mutating)`; `mode === "none"` у пишущего → worktree и `notice dim "<name>: subagents that change files always run in a git worktree"` — почему: R3/строка 16; цена — см. задачу 2. Проверки Python «нужен git» / «корень = верх репозитория» удалены (задача 4). Ошибка создания worktree → `subagentResult(name, false, "", "<name> needs a git worktree to change files, but it could not be created: <причина>")`.
- **Решение: отмена** — дочерний ход получает сигнал вызова инструмента (`child.run(childSession, {text: task}, ctx.signal)`) вместо Python-наблюдателя `_watch` с повторами `cancel_turn` — почему: в TS отмена уже на `AbortSignal` во всём стеке (затык 5); цена — нет.
- События ребёнка → родителю (`emit`): `approval_needed` — каждый `action_request` с `call_id: "<childId>:<id>"` и `description: "<name> › <description>"` (`trimEnd`); `tool_started` → `notice dim "<name> › <tool> <args_preview>"` (`trimEnd`); `turn_done` с `stop_reason: "max_steps"` → `hitMaxSteps`; `error` → `ok: false, error: message`; `cancelled` → `cancelled`. Остальные события не пересылаются. `switch` по `TurnEvent` — с `assertNever`.
- **Подтверждения (R4).** Политика ребёнка — `parent.policy.child(workspace)` (правила, yolo, `approvalTools`, имена с `requiresApproval`). Если у родителя есть `approver` (`luna run --no-server`: `rejectAll`, с `--yes` — yolo), ребёнок получает **тот же** `approver`; иначе решение идёт через `session.decide("<childId>:<callId>")` родителя (`adopt`). Фоновая задача: `emit = session.notify` — запрос вне хода (сервер уже хранит такие до ответа). Как в Python: фоновый запрос ждёт ответа до отмены задачи.
- **Rate gate (R2, отложенный пункт «бакет команды через родительский gate»).** Ребёнок не создаёт провайдеров: берёт провайдера родителя или из `roles` родителя — те уже обёрнуты `gated` в `buildAgent`. Тест это закрепляет. Отдельный бакет команды с передачей `penalize` родительскому gate — **вне 6b**: он нужен только режиму команды (фаза 7, где он и будет сделан вместе с `TeamRunner`); в `rategate.ts` комментарий «Фаза 6: …» заменить на «Фаза 7 (режим команды): …».
- `PY/.../tools/tasks.py` — 1:1: схема `task` (порядок свойств, `enum` из текущих профилей, `default`, описания дословно), описание инструмента (`Delegate a self-contained task…`, список профилей, `dynamic_note` по настройкам), `description is required`, `resume` (метка — `general-purpose` или первый профиль), `background tasks are not enabled in this host`, `started background task <h>; its result arrives in a later message. Check it with task_status.` (detail `background <h>`), `_detail` (`<name>: done|failed`, динамическая — `<name> (dyn): <status> · <tools> · <model|fast>`); `task_status` (только задачи своей сессии; `no background tasks` / `no task <h>`; сводка ≤ 1500 символов; detail `<n> tasks`); `task_cancel` (`cancelled <h>` / `<h> is not running`, чужая сессия — как не идущая).
- **Решение: потолок фоновых задач сессии (решение пользователя, R2)** — `MAX_SESSION_BACKGROUND = 16` задач сессии в статусе `queued` или `running` (`background.list(session.id)`); `task(background: true)` сверх потолка не ставит задачу в очередь и возвращает `fail("too many background tasks in this session (16 queued or running); wait for some to finish (task_status) or cancel them (task_cancel), then try again")` — почему: `BackgroundTasks` ограничивает только одновременность, и модель могла бы набить бесконечную очередь, которая потом часами шлёт запросы; цена, если неверно: длинный разбор с более чем 16 фоновыми задачами идёт порциями, модель ждёт или отменяет.
- Продолжение сессии, чья ветка убрана уборкой (задача 4), — отказ `subagent session '<id>' is older than 14 days; its changes were cleaned up and it cannot be resumed`. Раннер передаёт `SubagentRepo.create` активные `subIds`/`sessions` (свои `running`) для уборки.
- **Живая схема (R1, со стороны ядра).** `SubagentRunner.specs` — функция, а не словарь; `taskTool(runner).spec` и `.description` — геттеры, вычисляемые при каждом обращении (`Agent.request` читает `t.spec` на каждом шаге), поэтому новый профиль виден в запросе следующего шага без пересборки.
- **Контекст инструмента.** `ToolContext` получает необязательные `agent?: Agent`, `session?: Session`, `turnId?: string` (`Agent.runTools` заполняет всегда); `task` без них — `fail("subagents are not available in this host")`. `AgentOptions`: `background?: BackgroundTasks`, `locks?: PathLocks` (ребёнок делит блокировки путей родителя), `name?: string`. Геттеры `Agent`: `tool(name)`, `toolMap` (`ReadonlyMap<string, Tool>`), `approver`, `maxCost`, `background`, `locks`, `name`.
- `BackgroundTasks.start(label, factory, { session, owner? })`; `settled(owner: object): Promise<void>` — резолвится, когда нет живых задач этого владельца (нужно задаче 6). `task(background=true)` передаёт `owner: ctx.agent`.
- Тесты — `PY/packages/luna-core/tests/test_subagents.py` (все, кроме перенесённых в задачи 2 и 4; `test_shared_workspace_serialises_writes_to_one_path` не переносится: пишущий ребёнок больше не работает в общем дереве — вместо него тест «два пишущих ребёнка параллельно в разных worktree»), `PY/packages/luna-core/tests/test_dynamic.py` (части про инструмент `task`: `test_task_call_*`, `test_task_schema_lists_the_new_fields`, `test_task_detail_names_the_assembly_on_run_and_resume`), `PY/packages/luna-core/tests/test_background.py` (`test_task_tool_background_and_status_tools`, `test_task_tools_do_not_reach_other_sessions_tasks`). Плюс новые:
  - ребёнок с MCP-подобным инструментом `{mutating: true, requiresApproval: true}` и `unsafe` → спрашивает (`<child>:<id>`); без `unsafe` — инструмент выброшен с предупреждением;
  - родитель с `approver: rejectAll` → ребёнок получает отказ `execute needs approval; rerun with --yes to allow changes`, ход родителя не ждёт;
  - **gate:** родитель `gated(fake, gate)` с `gate.acquire`, обёрнутым счётчиком (`spyOn(gate, "acquire")`); `task` → счётчик растёт на число запросов ребёнка;
  - десять `task` в одном шаге при `maxParallel: 2` → одновременно идут не больше двух (счётчик активных в инструменте-«рандеву»);
  - пишущий ребёнок через `task` (сквозь `Agent`): основное дерево не изменилось, файл patch есть; в git-проекте результат содержит `git apply --3way --binary .luna/worktrees/<id>.patch` и запасную `git apply --binary .luna/worktrees/<id>.patch`, в проекте без git — только `git apply --binary …`; после `resume` — обе строки (`new changes since the last run` / `all changes`);
  - **потолок фона:** `BackgroundTasks(1)` и фабрика, которая висит до отмены; 16 вызовов `task(background: true)` → 16 handle; 17-й → `isError`, текст `too many background tasks in this session (16 queued or running)…`, `background.list(session.id)` — 16 задач; задачи другой сессии не считаются (у второй сессии свой 1-й вызов проходит); после `task_cancel` одной — следующий вызов снова проходит;
  - `resume` сессии, у которой в метаданных `branch`, а ветки в репозитории Luna нет, → текст `… is older than 14 days; its changes were cleaned up and it cannot be resumed`;
  - отмена родителя посреди пишущего ребёнка → worktree убран, сделанное в patch/ветке, основное дерево не тронуто.

**Interfaces — Consumes:** задачи 2–4. **Produces:**
```ts
// runner.ts
export interface SubagentRunnerOptions {
  specs: () => Readonly<Record<string, SubagentSpec>>;
  maxParallel?: number;                                   // 4
  modelFor?: (spec: SubagentSpec) => { provider: Provider; model: string };
  dynamic?: DynamicSettings;
  skillLoader?: (name: string) => string;
  skillNames?: () => Iterable<string>;
  journal?: AssemblyLog | null;
  onRecorded?: (record: RunRecord, session: Session) => void;
  stateDir?: string;                                      // для SubagentRepo (тесты)
}
export interface RunOptions {
  isolation?: string;                                     // "auto"
  emit?: (event: TurnEvent) => void;
  signal?: AbortSignal;
  turnId?: string;
  dynamic?: boolean;
  resume?: string | null;
}
export class SubagentRunner {
  constructor(opts: SubagentRunnerOptions);
  readonly dynamic: DynamicSettings;
  specs(): Readonly<Record<string, SubagentSpec>>;
  skillNames(): string[];
  describe(): string;
  run(parent: Agent, session: Session, spec: string | SubagentSpec, task: string, opts?: RunOptions): Promise<SubagentResult>;
}
// tools.ts
export function taskTool(runner: SubagentRunner): Tool & { readonly runner: SubagentRunner };
export function taskStatusTool(): Tool;
export function taskCancelTool(): Tool;
export const MAX_SESSION_BACKGROUND = 16;
// background.ts
start(label: string, factory: TaskFactory, opts: { session: Session; owner?: object }): string;
settled(owner: object): Promise<void>;
// session.ts
export interface SessionCreateOptions extends SessionOpenOptions { title?: string; meta?: Record<string, unknown>; parentId?: string }
```

- [ ] **Step 1: Тест подтверждения через родителя** (порт `test_child_approval_is_answered_through_the_parent`), `subagents-runner.test.ts`:

```ts
/** Провайдер ребёнка: сценарий выбирается по метке в тексте задачи (Python `Routing`). */
class Routing implements Provider {
  readonly name = "fake";
  constructor(private readonly routes: Record<string, FakeProvider>) {}
  async *stream(request: ModelRequest) {
    const task = messageText(request.messages[0] as Message);
    const key = Object.keys(this.routes).find((k) => task.includes(k)) as string;
    yield* (this.routes[key] as FakeProvider).stream(request);
  }
}

function parent(script: ScriptItem[], child: Provider, opts: { specs?: Record<string, SubagentSpec>; yolo?: boolean; approver?: Approver; maxParallel?: number } = {}) {
  const runner = new SubagentRunner({
    specs: () => opts.specs ?? BUILTIN_SUBAGENTS,
    maxParallel: opts.maxParallel ?? 4,
    modelFor: () => ({ provider: child, model: "child-model" }),
    stateDir,
  });
  return new Agent({
    provider: new FakeProvider(script), model: "parent-model", workspace: ws,
    tools: [...builtinTools(), taskTool(runner)],
    policy: new Policy({ workspace: ws, yolo: opts.yolo ?? true }),
    ...(opts.approver ? { approver: opts.approver } : {}),
  });
}

test("a child's approval is answered through the parent", async () => {
  const child = new Routing({ run: new FakeProvider([FakeProvider.call("execute", { command: "echo child" }, "k1"), FakeProvider.text("ran it")]) });
  const specs = { x: makeSpec("x", "runner", "p", { tools: ["execute"], unsafe: true }) };
  const agent = parent([FakeProvider.call("task", { description: "run", subagent_type: "x" }, "t1"), FakeProvider.text("ok")], child, { specs, yolo: false });
  const session = Session.create(log, ws.root);
  const asked: ApprovalRequest[] = [];
  for await (const ev of agent.run(session, { text: "go" })) {
    if (ev.event === "approval_needed") {
      for (const r of ev.value.action_requests) { asked.push(r); session.decide(r.call_id, { type: "approve" }); }
    }
  }
  const [kid] = log.children(session.id);
  expect(asked.map((r) => r.call_id)).toEqual([`${kid?.id}:k1`]);
  expect(asked[0]?.description.startsWith("x › ")).toBe(true);
  expect(JSON.stringify(session.messages()[2])).toContain("ran it");
  expect(readdirSync(ws.root).filter((f) => !f.startsWith("."))).toEqual([]); // ребёнок с execute — в worktree
});
```
(`ws`, `log`, `stateDir` — временные каталог проекта, `EventLog` и каталог состояния, создаются в `beforeEach`; проект — git-репозиторий-фикстура с одним коммитом.)
- [ ] **Step 2: Остальные тесты** из Behaviour spec (по одному `test` на Python-тест + новые: `requiresApproval`, `rejectAll`, gate, `maxParallel`, утечка через `task`, отмена пишущего).
- [ ] **Step 3:** `bun test packages/core/test/subagents-runner.test.ts packages/core/test/subagents-tools.test.ts packages/core/test/background.test.ts` — FAIL.
- [ ] **Step 4: Реализация.** `loop.ts`: в `runTools` контекст вызова получает `agent: this, session, turnId`; `AgentOptions` — новые поля; `this.locks = opts.locks ?? new PathLocks()`. `runner.ts` / `tools.ts` — по Behaviour spec; схема `task` собирается функцией `taskSchema(runner)` при каждом чтении `spec`. Ребёнок:

```ts
const child = new Agent({
  provider, model,
  tools: kept.map((n) => parent.tool(n) as Tool),
  system: buildSystemPrompt(childPrompt(spec, skillBodies), { root: workspace.root, memory: [] }),
  policy: parent.policy.child(workspace),
  workspace,
  sandbox: parent.sandbox,
  hooks: parent.hooks,
  maxSteps: spec.maxSteps,
  maxCost: spec.maxCost ?? undefined,
  locks: parent.locks,
  modelOverrides: parent.modelOverrides,
  name: spec.name,
  ...(parent.approver ? { approver: parent.approver } : {}),
});
```
(`SystemPromptOptions.memory: []` уже означает «не читать память» — как Python `memory=[]`.)
- [ ] **Step 5:** зелёные, `bun run check`.
- [ ] **Step 6: Commit** `git commit -m "feat(subagents): runner and task tools with parent approvals"`

---

### Task 6: Субагенты в приложении — живой каталог, `buildAgent`, пересборка при фоновых задачах

**Files:**
- Create: `apps/luna/src/extensions/subagents.ts`, `apps/luna/test/extensions-subagents.test.ts`, `apps/luna/test/agent-subagents.test.ts`
- Modify: `apps/luna/src/agent.ts`, `apps/luna/src/server/runtime.ts` (`subagentStamp` переезжает в `extensions/subagents.ts`; пересборка по отпечатку удаляется; отложенное закрытие), `apps/luna/src/server/turns.ts` (имена `@name`), `apps/luna/src/cli.ts` (`--no-server`: имена `@name`, фоновые задачи), `apps/luna/test/server-runtime.test.ts`, `apps/luna/test/turn-engine.test.ts` (если затронут)

**Behaviour spec:**
- `PY/luna/extensions/subagents.py` — 1:1: `subagent_files` (пользовательский `<config>/subagents.toml`, затем `<workdir>/.luna/subagents.toml`), `load_subagents` (`SubagentConfigError` → `LunaConfigError`), `subagent_summaries`.
- `PY/luna/core/agent.py` (часть про субагентов): раннер с `maxParallel` из конфига, `DynamicSettings` из `[subagents]` (`subagentsDynamic`, `subagentsAllowWrite`, `subagentsModels`, `subagentsMaxSteps` — уже в `LunaConfig`), `skillLoader` = `loadBody(name, skillDirs)`, `skillNames` = `discover(...)`, журнал и `onRecorded` — **в задаче 7** (здесь `journal: null`); инструменты `task`, `task_status`, `task_cancel` после инструментов расширений и до MCP; агент получает `background` (сервер — `runtime.background`, иначе `new BackgroundTasks(config.maxParallel)`).
- **Решение (R1): живой каталог по отпечатку содержимого** — `SubagentCatalog.current()` при каждом обращении читает оба файла (`readTextBounded`, 1 MiB; файлы маленькие, два чтения на шаг модели) и сравнивает SHA-256 содержимого (нет файла — `null`) с прошлым; изменился — перечитывает профили. `taskTool` берёт профили через `runner.specs = () => catalog.current()`, а схема `task` — геттер (задача 5), поэтому добавленный, изменённый, выключенный или сохранённый автопрофилем профиль виден модели со следующего шага того же хода и вызывается тем же `task`. Проверка идёт на чтение схемы (каждый запрос модели) и на каждый вызов `task` — почему: так же, как 6a сделала MCP и скилы, без пересборки агента и без наблюдателей файловой системы (`fs.watch` ненадёжен на macOS/Windows и в сетевых папках); содержимое, а не `mtime`+размер (как Python), потому что правка той же длины в пределах гранулярности `mtime` (1–2 с на некоторых ФС) иначе пропускается — цена, если неверно: два чтения маленьких файлов на шаг (микросекунды); при огромном файле — ошибка конфига, а не тормоза.
- Битый файл посреди сессии: каталог оставляет **последние удачные** профили, `onWarn("subagents.toml: <ошибка>; the previous subagents stay in use")` — один раз на версию содержимого; исправленный файл подхватывается. Первая загрузка (сборка агента) с битым файлом — `LunaConfigError` (fail closed, как Python `build_agent`). `catalog.problem(): string | null` — для `/agents`.
- `SessionRuntime`: проверка `subagentsChanged()` в `afterTurn` и поле `subagentsStamp` удаляются (каталог живой) — Python-поведение «авто-reload после хода из-за `subagents.toml`» заменено. Тест `server-runtime.test.ts` «a changed subagents.toml rebuilds after the turn» переписывается в «a changed subagents.toml does not rebuild the agent» (`calls === 1`, уведомлений нет).
- `turns.ts` и `luna run --no-server`: `subagentNames` для `@name` — `bundle.subagents.names()` (Python берёт `subagent_summaries` на каждом ходе — каталог делает то же самое без пересборки).
- **Отложенный пункт «пересборка закрывает Docker-песочницу живой фоновой задачи».** `SessionRuntime.rebuild()`: если у `background` есть живые задачи владельца `old.agent` (`settled(old.agent)` не резолвлен), старый бандл закрывается **после** `await this.background.settled(old.agent)` в фоне (ошибка закрытия → `console.warn`), иначе — сразу, как сейчас. `aclose()` по-прежнему сначала `background.shutdown()`, затем закрывает текущий бандл; отложенные закрытия дожидаются (`Promise.all` списка отложенных). Новый бандл забирает MCP-менеджер старого по правилам 6a, поэтому MCP-инструменты фоновой задачи тоже живут до её конца.
- Тесты (`apps/luna/test/agent-subagents.test.ts`, `extensions-subagents.test.ts`, `server-runtime.test.ts`):
  - `PY/tests/test_subagents.py` на уровне приложения (файлы, проектный перекрывает пользовательский);
  - `PY/tests/test_agent.py` — набор инструментов агента содержит `task`, `task_status`, `task_cancel`;
  - **R1 в одном ходе**: `FakeProvider` на шаге 1 вызывает инструмент-фикстуру, который пишет `.luna/subagents.toml` с `[subagent.fresh]`; запрос шага 2 содержит `fresh` в `enum` `subagent_type`; шаг 2 вызывает `task` с `subagent_type: "fresh"` → ребёнок отвечает, `log.children` — `agent: "fresh"`; агент не пересобирался (тот же объект `bundle.agent`);
  - правка того же размера (`prompt = "a"` → `prompt = "b"`) подхватывается;
  - битый TOML посреди сессии: `task` с прежним профилем работает, одно предупреждение на две проверки, исправление подхватывается; `buildAgent` с битым файлом → `LunaConfigError`;
  - **отложенное закрытие**: бандл-фейк с `close`-счётчиком; фоновая задача `owner = old.agent` висит; `rt.rebuild()` резолвится, `closes === 0`; задача закончилась → `closes === 1`; `aclose()` при висящей задаче — задача отменена, `closes === 1` для каждого бандла ровно раз;
  - `buildAgent` с `gate` и ролью `fast = "m2"` → ребёнок идёт через тот же gate (счётчик `acquire`).

**Interfaces — Consumes:** `SubagentRunner`, `taskTool`, `taskStatusTool`, `taskCancelTool`, `loadSubagents`, `BackgroundTasks.settled` (задачи 2, 5). **Produces:**
```ts
// apps/luna/src/extensions/subagents.ts
export function subagentFiles(workdir: string, env: Env): [string, string];
export function subagentStamp(workdir: string, env: Env): string; // SHA-256 содержимого обоих файлов
export function loadSubagentsFor(workdir: string, env: Env, onWarn?: (t: string) => void): Record<string, SubagentSpec>; // LunaConfigError
export function subagentSummaries(workdir: string, env: Env): Array<[string, string]>;
export class SubagentCatalog {
  constructor(opts: { workdir: string; env: Env; onWarn: (text: string) => void }); // первая загрузка бросает LunaConfigError
  current(): Readonly<Record<string, SubagentSpec>>;
  names(): Set<string>;
  problem(): string | null;
}
// apps/luna/src/agent.ts
export interface BuildAgentOptions { /* … */ background?: BackgroundTasks; journal?: AssemblyLog | null }
export interface AgentBundle { /* … */ readonly subagents: SubagentCatalog; readonly runner: SubagentRunner }
```

- [ ] **Step 1: Тест R1 в одном ходе** (`agent-subagents.test.ts`):

```ts
test("a profile added to subagents.toml mid-turn is usable on the next step", async () => {
  const writeProfile = jsonTool({
    name: "write_profile", description: "test", properties: {}, mutating: false, describe: () => "",
    run: async () => {
      mkdirSync(join(wd, ".luna"), { recursive: true });
      writeFileSync(join(wd, ".luna", "subagents.toml"), '[subagent.fresh]\ndescription = "new"\nprompt = "p"\n');
      return ok("written");
    },
  });
  const provider = new FakeProvider([
    FakeProvider.call("write_profile", {}, "w1"),
    FakeProvider.call("task", { description: "do it", subagent_type: "fresh" }, "t1"),
    FakeProvider.text("child answer"),   // ребёнок (роль fast → тот же провайдер)
    FakeProvider.text("done"),
  ]);
  const bundle = await buildAgent(trustedConfig(wd), { provider, env, extraTools: [writeProfile] });
  try {
    const session = Session.create(log, toAbsPath(wd));
    for await (const _ of bundle.agent.run(session, { text: "go" })) { /* drain */ }
    const schema = (req: ModelRequest) => req.tools.find((t) => t.name === "task")?.parameters as { properties: { subagent_type: { enum: string[] } } };
    expect(schema(provider.requests[0] as ModelRequest).properties.subagent_type.enum).not.toContain("fresh");
    expect(schema(provider.requests[1] as ModelRequest).properties.subagent_type.enum).toContain("fresh");
    expect(log.children(session.id).map((c) => c.meta.agent)).toEqual(["fresh"]);
  } finally { await bundle.close(); }
});
```
`BuildAgentOptions.extraTools?: Tool[]` — только для тестов (добавляются в конец набора), документировать в JSDoc. `wd` — доверенная временная папка, `env` — временные `HOME`/`XDG_*`/`LUNA_DB`, `log` — `EventLog` на `dbPath(env)`, `trustedConfig(wd)` — `loadConfig({ cli: { workdir: wd }, env, cwd: wd })` (хелперы как в `agent-mcp.test.ts`).
- [ ] **Step 2: Остальные тесты** из Behaviour spec; переписать тест `server-runtime.test.ts`.
- [ ] **Step 3:** запустить — FAIL.
- [ ] **Step 4: Реализация** `extensions/subagents.ts`, проводка в `buildAgent`, `runtime.ts` (удалить `subagentsStamp`/`subagentsChanged`, добавить отложенное закрытие), `turns.ts`, `cli.ts`.
- [ ] **Step 5:** зелёные, `bun run check`.
- [ ] **Step 6: Commit** `git commit -m "feat(subagents): live subagents.toml catalog and agent wiring"`

---

### Task 7: Автопрофили — сохранение, версии, откат, автоотключение, часовой лимит

**Files:**
- Create: `apps/luna/src/extensions/autoprofiles.ts`, `apps/luna/test/autoprofiles.test.ts`, `apps/luna/test/autoprofiles-wiring.test.ts`
- Modify: `apps/luna/src/agent.ts` (журнал и `onRecorded`), `apps/luna/src/server/turns.ts` (`defaultTurnDeps().deliverNotices`), `apps/luna/src/server/app.ts` / `apps/luna/src/server/run.ts` (недельный анализ при старте, `stopBackground` при `shutdown`), `apps/luna/src/cli.ts` (`--no-server`: уведомления в конце хода)

**Behaviour spec:**
- `PY/luna/extensions/autoprofiles.py` — 1:1: `HOUR`, `WEEK`, `EVERY`, ключи `distill_last_ts` / `distill_last_id`, `open_journal` (кэш на путь `dbPath(env)`), `close_journals`, `deliver_notices` (если `emit` бросил — невзятые возвращаются в очередь, ошибка летит дальше), `DistillReport.lines` (`no repeating assemblies found`, `not saved: <name> — <reason>`), `report_lines`, `_read_doc` (`cannot read <path>: …`; `'subagent' must be a table`), `_target` (симлинк — правится цель), `_editing` (межпроцессная блокировка `.<name>.lock` рядом с целью — `withFileLock`), `_write_doc` (атомарно, права файла сохраняются — `writeAtomic`), `_profile_data` (порядок ключей дословно; модель сохраняется, только если её действительно использовали прогоны), `AutoProfiles`: `user_file`, `project_file`, `wait_left`, `due_by_count`, `due_weekly`, `_claim`, `distill` (тексты `analysis ran recently; next in <m> min`, `nothing new in the journal`, `analysis failed: …`, `duplicate name in this analysis`; уведомление `Luna сохранила профиль \`<name>\` (<s>/<n> успешно)`; два и более workdir — пользовательский файл, иначе проектный), `_taken`, `_save` (`'<name>' became a hand-written profile in <path>`; версия +1), `check_disable` (окно `_recent_runs`; `Luna отключила профиль \`<name>\`: из последних <n> запусков успешны <k>`), `set_disabled` (`<name>: disabled (<path>)` / `enabled`; встроенный — `profile '<name>' is not defined in a subagents.toml (built-in profiles cannot be disabled here)`), `undo` (`nothing to undo for <name>`, `<name> was edited by hand after that change; nothing was undone`, `<name>: removed`, `<name>: restored version <v>`), `history` (`YYYY-MM-DD HH:MM  <action:<7> <name> v<n>  <path>[ (undone)]`, местное время), `make_on_recorded` (сначала проверка автоотключения, затем триггер каждые `EVERY` прогонов; не больше одного фонового анализа на процесс; ошибка фонового анализа — `console.warn` с трассировкой), `stop_background`, `fast_target`, `weekly_distill` (ошибки не роняют сервер).
- TOML правится через `@decimalturn/toml-patch` `patch(oldText, newObject)` поверх `smol-toml` `parse` — комментарии и порядок чужих таблиц сохраняются (`test_auto_profile_update_bumps_version_keeps_comments`).
- **Rate (R2):** `fastTarget(config, env, gate)` оборачивает провайдера роли `fast` в `gated(..., gate)`; сервер передаёт свой gate процесса (тот же, что `makeSessionBuild`), `luna subagents distill` — новый `RateGate(null)` (один запрос). `distill` — ровно один `provider.stream` за анализ; часовое окно занимается **до** запроса (`claimMeta`), поэтому провалившийся запрос тоже его занимает; одновременные `distill` из двух объектов / двух процессов — один запрос.
- Уведомления: `defaultTurnDeps().deliverNotices = (emit) => deliverNotices(openJournal(env), emit)` (сервер уже пишет их в журнал сессии до `turn_done` — `WithNotices`); `luna run --no-server` печатает их после хода.
- Тесты — `PY/tests/test_autoprofiles.py` (28), `PY/tests/test_autoprofiles_wiring.py` (9; `test_streamed_turn_shows_queued_notices_before_turn_done` и `test_background_run_leaves_notices_for_a_watched_turn` — через уже существующий `WithNotices`; `test_server_shutdown_stops_weekly_and_background_distills` — `shutdown(app)` отменяет оба). Часы — подменяемый `clock`, провайдер — `FakeProvider`. Плюс: после `distill`, сохранившего проектный профиль, `SubagentCatalog.current()` той же сессии содержит его без пересборки (связь с R1).

**Interfaces — Consumes:** `AssemblyLog`, `propose`, `checkCandidate`, `shouldDisable`, `candidateToSpec`, `runSuccess` (задача 3); `BUILTIN_SUBAGENTS` (задача 2); `SubagentCatalog` (задача 6). **Produces:**
```ts
export const HOUR = 3600, WEEK = 7 * 86400, EVERY = 20;
export function openJournal(env: Env): AssemblyLog;
export function closeJournals(): void;
export function deliverNotices(journal: AssemblyLog, emit: (level: NoticeLevel, text: string) => void): number;
export class DistillReport { saved: string[]; rejected: Array<[string, string]>; skipped: string; lines(): string[] }
export function reportLines(journal: AssemblyLog, report: DistillReport): string[];
export class AutoProfiles {
  constructor(journal: AssemblyLog, opts: { env: Env; clock?: () => number });
  userFile(): string;
  static projectFile(workdir: string): string;
  waitLeft(): number;
  dueByCount(): boolean;
  dueWeekly(): boolean;
  distill(provider: Provider, model: string, opts: { allowWrite: boolean }): Promise<DistillReport>;
  checkDisable(name: string): string | null;
  setDisabled(name: string, disabled: boolean, opts: { workdir: string }): string;
  undo(name: string): string;
  history(name?: string | null): string[];
}
export function makeOnRecorded(auto: AutoProfiles, opts: { fast: { provider: Provider; model: string }; allowWrite: boolean }): (record: RunRecord, session: Session) => void;
export function stopBackground(): Promise<void>;
export function fastTarget(config: LunaConfig, env: Env, gate: RateGate): { provider: Provider; model: string };
export function weeklyDistill(config: LunaConfig, env: Env, gate: RateGate): Promise<void>;
```

- [ ] **Step 1: Тест часового лимита и единственного полёта** (порт `test_hour_gate_and_single_flight`):

```ts
test("hour gate and single flight", async () => {
  const ids = addRuns(journal, 6, { workdir: wd });
  const provider = new FakeProvider([reply(ids), reply(ids)]);
  const [first, second] = await Promise.all([
    auto.distill(provider, "fast", { allowWrite: false }),
    auto.distill(provider, "fast", { allowWrite: false }),
  ]);
  expect(provider.requests).toHaveLength(1);
  expect(`${first?.skipped}${second?.skipped}`).toContain("recently");
  clock.now += HOUR - 60;
  expect((await auto.distill(provider, "fast", { allowWrite: false })).skipped).toContain("recently");
  expect(provider.requests).toHaveLength(1);
});
```
(`addRuns`, `reply`, `clock` — порт хелперов `PY/tests/test_autoprofiles.py` в начале файла.)
- [ ] **Step 2: Остальные тесты** обоих Python-файлов и связь с каталогом.
- [ ] **Step 3:** запустить — FAIL.
- [ ] **Step 4: Реализация** + проводка (`buildAgent`: `journal = opts.journal ?? openJournal(env)`, `onRecorded = makeOnRecorded(new AutoProfiles(journal, {env}), {fast: roles.get("fast", provider, model), allowWrite: config.subagentsAllowWrite})` — провайдеры ролей уже `gated`).
- [ ] **Step 5:** зелёные, `bun run check`.
- [ ] **Step 6: Commit** `git commit -m "feat(subagents): auto-profiles with versions, undo, auto-disable and an hourly limit"`

---

### Task 8: `/agents`, `/subagents`, `luna agents`, `luna subagents`

**Files:**
- Create: `apps/luna/src/commands/agents.ts`, `apps/luna/src/cli/subagents.ts`, `apps/luna/test/commands-agents.test.ts`, `apps/luna/test/cli-subagents.test.ts`
- Modify: `apps/luna/src/commands/index.ts` (импорт `agents.ts`), `apps/luna/src/commands/registry.ts` (если `/agents`/`/subagents` там в списке «позже» — убрать), `apps/luna/src/commands/session.ts` (комментарий в шапке), `apps/luna/src/cli.ts` (`SUBCOMMANDS.agents`, `SUBCOMMANDS.subagents`, справка), `apps/luna/src/cli/args.ts` (разбор), `apps/luna/test/commands-session.test.ts` (убрать `/agents`, `/subagents` из множества `later`)

**Behaviour spec:**
- `PY/luna/commands/builtin.py` `/agents` (вид `read`, нужен агент) — 1:1: `**Subagents**`, строки `- **<n>** — <d>` или `(no subagents)`, `LunaConfigError` → notice `error`; `Dynamic subagents: off|may write|read-only · max_steps ≤ <n>` (по `bundle.runner.dynamic`); `**Background**` — запуски `AgentManager` (`- <id[:8]> · <label> · <status> · $<cost:.3f>`) и задачи сессии (`- <handle> · <label> · <status>`), иначе `(no background work)`. Профили — `bundle.subagents.current()`; если `catalog.problem()` — notice `warn` с ним.
- `/subagents` (вид `mutate`) — 1:1: `history [name]` (`no profile changes yet`), `distill` (провайдер роли `fast` агента — уже через gate), `undo|disable|enable <name>`, иначе notice `usage: /subagents [distill|history [name]|undo|disable|enable <name>]`.
- `PY/luna/cli.py` `_run_agents` / `_run_subagents` — 1:1 по выводу и кодам возврата (`undo` — 1, если текст начинается с `nothing to undo`/`cannot read` или содержит `by hand`; `disable`/`enable` встроенного — 1); `<cmd> needs a profile name` — ошибка разбора (код 2, текст как `args.ts`). `luna agents`: проектный `subagents.toml` читается только в доверенной папке (`isTrusted` из задачи 1), иначе только пользовательский — **отличие от Python** (там читается всегда): проектный файл — данные проекта, которым мы не доверяем до подтверждения папки, как `luna mcp`/`luna skills --project`. Фоновые запуски — `GET /agents` живого сервера (`deps.liveServer`), сервера нет — только профили.
- Тесты — `PY/tests/test_cli_subagents.py` (5), сценарии `/agents` и `/subagents` из `PY/tests/test_commands.py` (найти `grep -n "_agents\|/subagents" PY/tests/test_commands.py` и перенести все), плюс: `/agents` при битом `subagents.toml` после удачной сборки — профили прежние и notice `warn`; `luna agents` в недоверенной папке не показывает проектный профиль.

**Interfaces — Consumes:** `AutoProfiles`, `openJournal`, `reportLines`, `fastTarget` (задача 7); `SubagentCatalog`, `AgentBundle.runner` (задача 6); `isTrusted` (задача 1). **Produces:** `runAgents(argv, deps): Promise<number>`, `runSubagents(argv, deps): Promise<number>`; команды `/agents`, `/subagents` в реестре.

- [ ] **Step 1: Тесты CLI** (порт `test_disable_enable_and_unknown`):

```ts
test("disable, enable and a built-in profile", async () => {
  const f = join(wd, ".luna", "subagents.toml");
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, '[subagent.mine]\nprompt = "p"\n');
  expect(await cli(["subagents", "disable", "mine"], { cwd: wd })).toBe(0);
  expect(readFileSync(f, "utf8")).toContain("disabled = true");
  expect(await cli(["subagents", "enable", "mine"], { cwd: wd })).toBe(0);
  expect(await cli(["subagents", "disable", "researcher"], { cwd: wd })).toBe(1);
  expect(out()).toContain("built-in");
});
```
- [ ] **Step 2: Тесты команд** `/agents`, `/subagents` через `dispatch` с `ServerEnv`-фейком (как `commands-session.test.ts`).
- [ ] **Step 3:** запустить — FAIL.
- [ ] **Step 4: Реализация.**
- [ ] **Step 5:** зелёные, `bun run check`.
- [ ] **Step 6: Commit** `git commit -m "feat(subagents): /agents, /subagents, luna agents and luna subagents"`

---

### Task 9: Документация, сквозная проверка, сборка, сверка дерева

**Files:**
- Create: `apps/luna/test/subagents-e2e.test.ts`
- Modify: `README.md` (раздел «Субагенты»), `AGENTS.md` (карта новых файлов), `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` (только если по ходу фазы принято решение, меняющее спеку: отметить Решение задачи 4 в строке 16 таблицы), `docs/protocol.md` (только если протокол менялся — по плану не меняется)

**Requirements:**
- E2E через сервер (`createApp` + `LunaClient`, как `mcp-e2e.test.ts`), доверенная git-папка, `FakeProvider` (роутинг по тексту задачи, как `Routing` задачи 5):
  1. `task` с `general-purpose` → ребёнок вызывает `write_file new.txt` → в SSE родителя `approval_needed` с id `<child>:<call>` и описанием `general-purpose › …` → клиент `decide(approve)` → результат `task` содержит `git apply --binary .luna/worktrees/<child>.patch`; `new.txt` **нет** в основном дереве, patch-файл есть; сессия ребёнка — в `GET /sessions/<id>`-потомках не видна в списке (как сейчас дети).
  2. `task(background: true)` с `execute` → `approval_needed` приходит как out-of-turn событие в `/events`; клиент, подключившийся **после** события, видит его (`pendingOutOfTurn`); approve → `background_done` в `/events`; `task_status` в следующем ходе показывает `done`.
  3. Шаг 1 пишет `.luna/subagents.toml` с новым профилем (через `write_file`, approve), шаг 2 того же хода вызывает `task` с этим профилем — проходит, без `/reload` и без `auto-reloaded`.
  4. `/agents` показывает профиль из шага 3 и фоновую задачу из шага 2.
- README: `subagents.toml` (формат, ключи, `unsafe`, `isolation`, где лежит), `[subagents]` в `config.toml` (`dynamic`, `allow_write`, `models`, `max_steps`; проектный конфиг только сужает), изоляция (репозиторий Luna, patch-файлы, как применить), фоновые задачи, автопрофили (часовой лимит, `luna subagents`, `/subagents`), `@name` в начале сообщения. AGENTS.md — новые файлы в «Структуре», соглашение: «git над `.git` пользователя не запускается — worktree субагентов живут в репозитории Luna».
- Механическая сверка: каждая строка «Карты файлов» и каждое имя из всех `Interfaces — Produces` существует в дереве (`grep -rn "export .*<имя>"`), удалённый `pytool.ts` отсутствует — список «есть / нет» в отчёте задачи; каждый отложенный пункт задачи 1 и задачи 6 закрыт тестом (имя теста в отчёте).
- `bun run check`, `bun run build`, `bun run smoke` — зелёные.
- Ручная приёмка (не в CI, отметить в отчёте как задачу пользователю, **единичными запросами**): в реальном проекте `luna run "@researcher кратко: что в README"` на DeepSeek — один ход, один ребёнок; без циклов.

- [ ] **Step 1:** E2E-тест (4 сценария) → FAIL там, где проводка неполная → исправить в коде задач 5–8 (не в тестах).
- [ ] **Step 2:** README, AGENTS.md.
- [ ] **Step 3:** `bun run check && bun run build && bun run smoke`.
- [ ] **Step 4:** механическая сверка, отчёт.
- [ ] **Step 5: Commit** `git commit -m "docs: subagents, auto-profiles; e2e"`

---

## Отложенные пункты 6a — где закрыты

| Пункт | Где | Тест |
|---|---|---|
| Windows: относительная команда MCP (`.\bin\x.exe`) от `cwd` | задача 1 | `process.test.ts` — `resolveWindowsCommand` с `cwd` |
| `manage_mcp remove` игнорирует `{error}` | задача 1 | `extension-tools.test.ts` |
| `pytool.ts`: `untilAborted`, `ToolError`, `jsonTool` в ядре, `describe` → `argsPreview` | задача 1 | `json-tool.test.ts` (3 теста) |
| `isTrusted` ×3 | задача 1 | `trust.test.ts` |
| `clientInfo.version` `"0.0.0"` | задача 1 | `mcp-manager.test.ts` — `whoami` |
| DuckDuckGo `User-Agent` | задача 1 | `websearch.test.ts` |
| `credentials.test.ts` «concurrent writers» — таймаут | задача 1 | сам тест с `30_000` |
| Пересборка закрывает Docker-песочницу живой фоновой задачи | задача 6 | `server-runtime.test.ts` — отложенное закрытие |
| Бакет команды через родительский gate / субагенты делят gate | задачи 5, 6 (gate); бакет команды — **фаза 7** | `subagents-runner.test.ts`, `agent-subagents.test.ts` — счётчик `acquire`; отдельный бакет с `penalize` родителю нужен только `TeamRunner`, переносится в план фазы 7 |

## Self-review

1. **Покрытие спеки.** Встроенные + `subagents.toml` — задачи 2, 6; `unsafe` — 2, 5; worktree — 4, 5; фон — 5, 6, 9; динамические — 2, 5; журнал сборок — 3, 5, 7; `distill` — 3, 7; автопрофили с лимитами — 7; строка 16 (тест на утечку) — 4, 5, 9; R1 — 5 (живая схема), 6 (каталог), 7 (автопрофиль), 9 (e2e); R2 — Global Constraints, 5, 7; R3 — 4, 5, 9; R4 — 5, 9; правила работы (сценарии Python, сверка Files/Interfaces, без циклов к LLM) — каждая задача + 9.
2. **Плейсхолдеры.** Нет «TBD»/«добавить обработку ошибок»; тексты ошибок указаны дословно или ссылкой на конкретную Python-функцию, которая переносится 1:1.
3. **Согласованность типов.** `SubagentSpec.maxSteps`/`maxCost` (camelCase в TS) ↔ `specToDict` (snake_case для журнала и метаданных, как Python); `SubagentRunner.specs()` — функция во всех задачах; `BackgroundTasks.start(..., {owner})` / `settled(owner)` — задачи 5 и 6; `AgentBundle.subagents` / `.runner` — задачи 6 и 8; `fastTarget(config, env, gate)` — задачи 7 и 8.
4. **Review Focus.** Пять пунктов выше; каждый закреплён тестом в задаче-владельце (указаны в строке «Тесты» пункта).
5. **Решения пользователя (2026-12-06, после первой версии плана).** Worktree в репозитории Luna + patch — принято (задача 4; подсказка `git apply --3way` с запасным вариантом — задача 2 `renderResult`, тест — задача 5; ветки `luna/team/<id>` — ссылка вперёд на фазу 7). Уборка веток и patch старше 14 дней + `git gc --auto` только над репозиторием Luna — задача 4, тест «Уборка»; продолжение убранной сессии — отказ, тест в задаче 5. Потолок 16 фоновых задач на сессию — задача 5, тест «потолок фона»; Global Constraints и Review Focus 4 обновлены. Типы сверены: `SubagentResult.gitProject`, `SubagentRepo.cleanup`, `CLEANUP_MAX_AGE_DAYS`, `MAX_SESSION_BACKGROUND` объявлены в Interfaces своих задач.
