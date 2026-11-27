# Фаза 3b: контекст — песочница, хуки, компакция, промпт, память, скилы, format/diagnose/verify — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ядро и `luna run` в TS получают всё, что Python-версия делает вокруг хода:
- команды модели выполняются без секретов в окружении, локально или в Docker;
- хуки `session_start`/`pre_tool`/`post_tool`/`turn_end`/`pre_compact` (в коде и командные из конфига);
- компакция истории по окну модели;
- системный промпт с AGENTS.md, памятью и скилами;
- инструменты `remember`/`skill`/`save_skill`/`write_todos`;
- `@path`-вложения;
- format/diagnose/verify после мутирующего хода;
- роли моделей, бюджет `max_cost` и обрезка больших результатов инструментов.

**Architecture:** новые модули ядра `packages/core/src/{sandbox,hooks,compaction,context,memory,skills}.ts` и `tools/todos.ts` переносятся **один к одному** с Python `luna_core` вместе с названными тестами. Цикл (`loop.ts`) получает точки хуков, компакцию, роли и опции запроса. Это порт `luna_core/loop.py` `_turn`/`_post_process`/`_clip`. Прикладной слой `apps/luna/src/turn/` (порт `luna/turn/*`) и `apps/luna/src/agent.ts` (порт `luna/core/agent.py` `build_agent`, без MCP/субагентов/LSP — это фаза 6) собирают агента. `luna run` переходит на `buildAgent`.

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, zod 4.6.7, smol-toml 1.9.1, **yaml 2.8.1** (новая зависимость ядра: frontmatter скилов, режим `version: "1.1"` как PyYAML `safe_load`), git (gitinfo, установка скилов из локального репо), docker (только поддельный бинарник в тестах).

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`, раздел «Фаза 3»: хуки, Docker-песочница, сборка системного промпта, компакция, `remember`, `save_skill`, format/diagnose/verify; урок №7 таблицы «Что улучшаем» — frontmatter только через `yaml`. Фаза 3a (безопасность) уже в `main`.

Поведенческая спецификация — Python-версия `~/Desktop/MyProjects/Обучение/Luna_pi`. Пути ниже — `PY/…` относительно неё, только чтение.

## Global Constraints

- **Окружение и проверки:**
  - рабочий каталог — `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-3b-context`;
  - перед командами bun — `PATH="$HOME/.bun/bin:$PATH"`;
  - TS: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`;
  - `bun run check` (tsc + biome + bun test) зелёный после каждой задачи.
- **Совпадение с Python:** перенос 1:1, тексты для модели и пользователя (уведомления, ошибки инструментов, разделы промпта, промпт сводки) — дословно как в Python, тесты сверяют подстроки.
- **Процессы:**
  - процессы (`sh`, `docker`, `git`, команды хуков, fmt/diagnose/verify) запускаются только через `packages/core/src/platform/process.ts`; это проверяет тест-страж `guard.test.ts`;
  - таймаут убивает всё дерево процесса;
  - stdin дочернего процесса никогда не наследуется.
- **Секреты:** ни одна команда модели, хука или pipeline не получает переменные из `SECRET_ENV_PATTERNS`, кроме явно перечисленных в `[execute] pass_env`. В Docker значения из `pass_env` не попадают в argv (`-e NAME`, без значения).
- **Тесты:**
  - не ходят в сеть и не читают реальный `~/.config/luna`;
  - пишут только во временные каталоги с временным `XDG_CONFIG_HOME`/`HOME`;
  - провайдер — `FakeProvider`; Docker — поддельный исполняемый файл `docker` во временном каталоге (настоящий docker не нужен; тест с реальным docker — `skipIf`, как `test_docker_sandbox_real`).
- **Доверие:** проектные `[[hooks]]`, `[sandbox]`, `[execute] pass_env` читаются только после доверия к папке (фаза 3a уже не читает `.luna.toml` до доверия — не сломать).
- **Код:** ошибки — `LunaError`/`ToolError` с понятным текстом; `switch` по union — с `assertNever`; регулярки на входе модели — линейные (фаза 3a нашла и исправила несколько ReDoS).
- **Зависимости:** точные версии; `yaml` — `2.8.1`, перед использованием сверить API по context7 (`/eemeli/yaml`).
- **Python-хелперы:** функции, повторяющие Python (`splitlines`, `str()`, регистр), брать из `policy/pystr.ts`, не плодить копии.

## Review Focus

1. **Секрет уходит в команду модели.** Пример: `OPENAI_API_KEY` (или `*_TOKEN`, `*_SECRET`) в окружении Luna, модель запускает `env`. В выводе ключа быть не должно ни локально, ни в Docker, ни в командном хуке, ни в fmt/diagnose/verify, если имя не в `pass_env`. Сегодня TS `execute` передаёт всё окружение; задача 1 это закрывает. Тесты: задачи 1, 2, 7.
2. **Хук-команда, которая зависла, порождает детей или держит pipe.** Ход не висит дольше таймаута, дерево убито, процесс, переживший kill, не блокирует ход. Тесты: задача 2.
3. **Компакция теряет или дублирует историю.** После сводки модель видит одну сводку и последние `keep_turns` ходов. Вызовы инструментов не остаются без результатов. Повторная компакция включает прежнюю сводку. Отмена во время компакции записывается как отмена. Тесты: задача 4.
4. **Чужой текст в промпте или скиле ломает разметку.** Описание скила с `:`, `#`, кавычками, переводом строки, YAML-якорем; AGENTS.md на 1 МБ; `@`-вложение бинарного или огромного файла. Ожидание: frontmatter круглый через `yaml`, многострочное описание отвергнуто, большие файлы обрезаны без чтения целиком. Тесты: задачи 5, 6.
5. **Verify зацикливается.** После провала verify ровно одна попытка исправить; повторный провал — уведомление, а не новый ход. Ход только для чтения pipeline не запускает. Файлы, которые пользователь изменил до хода, не форматируются. Тесты: задача 7.

---

## Карта файлов

| Файл | Ответственность | Задача |
|---|---|---|
| `packages/core/src/platform/process.ts` | опция `input` (stdin процесса) | 1 |
| `packages/core/src/sandbox.ts` | `SECRET_ENV_PATTERNS`, `isSecretEnv`, `scrubEnv`, `Sandbox`, `LocalSandbox`, `DockerSandbox` | 1 |
| `packages/core/src/tools/shell.ts`, `tools/base.ts` | `execute` через `ctx.sandbox`; `ToolContext.sandbox`, `ToolContext.emit` | 1 |
| `packages/core/src/hooks.ts` | `Hooks`, `HookResult`, `CommandHook`, `loadCommandHooks` | 2 |
| `packages/core/src/tools/todos.ts` | `write_todos` | 3 |
| `packages/core/src/loop.ts` | хуки, опции запроса, `maxCost`, обрезка вывода, роли, todos, компакция | 3, 4 |
| `packages/core/src/compaction.ts`, `store/context.ts` | `Compactor`, `estimateTokens`, контекст с `compacted` | 4 |
| `packages/core/src/context.ts` | `buildSystemPrompt`, `expandMentions`, `PinnedFiles`, `renderPinned` | 5 |
| `packages/core/src/memory.ts` | `KINDS`, `memoryFiles`, `appendNote`, `remember` | 5 |
| `packages/core/src/skills.ts` | frontmatter, `discover`, `loadBody`, `save`, `remove`, `install`, `skillTool`, `saveSkillTool` | 6 |
| `apps/luna/src/turn/{gitinfo,fmt,diagnose,verify,engine}.ts` | pipeline вокруг хода | 7 |
| `apps/luna/src/{agent,prompts}.ts`, `apps/luna/src/cli.ts` | `buildAgent`, `LUNA_SYSTEM_PROMPT`, `luna run` на нём | 8 |
| `README.md`, `AGENTS.md` | документация | 8 |

---

### Task 1: Окружение без секретов и песочницы (local / Docker)

**Files:**
- Create: `packages/core/src/sandbox.ts`, `packages/core/test/sandbox.test.ts`
- Modify:
  - `packages/core/src/platform/process.ts`: `RunOptions.input?: string` пишется в stdin и закрывает его; без `input` stdin по-прежнему `"ignore"`;
  - `packages/core/src/tools/base.ts`, `packages/core/src/tools/shell.ts`, `packages/core/src/loop.ts` (передача `sandbox` в `ToolContext`), `packages/core/src/index.ts`;
  - тесты, которые строят `ToolContext` вручную.
- Behaviour spec: `PY/packages/luna-core/src/luna_core/sandbox.py` (336 строк) — 1:1; `PY/packages/luna-core/tests/test_sandbox.py` — **все 13 тестов**; `execute` в `PY/packages/luna-core/src/luna_core/tools/shell.py`.

**Interfaces:**
- Produces:
  - `SECRET_ENV_PATTERNS: readonly string[]` (дословно Python), `isSecretEnv(name, patterns?)`, `scrubEnv(env: Record<string,string|undefined>, opts?: { passthrough?: Iterable<string>; patterns?: Iterable<string> }): Record<string,string>`;
  - `interface SandboxResult { exitCode: number | null; output: string; timedOut: boolean; aborted: boolean }`;
  - `interface Sandbox { run(command: string, opts: { cwd: AbsPath; timeoutMs: number; env?: Record<string,string>; signal?: AbortSignal }): Promise<SandboxResult>; close(): Promise<void> }`;
  - `class LocalSandbox implements Sandbox`, `constructor(opts?: { maxOutput?: number; envPassthrough?: Iterable<string> })`: команда идёт через `runCommand` с `env: scrubEnv(process.env, …)`;
  - `class DockerSandbox implements Sandbox`, `constructor(root: AbsPath, opts?: { image?: string; network?: "none" | "bridge"; docker?: string; extraArgs?: string[]; maxOutput?: number; envPassthrough?: Iterable<string> })`: `start()` идемпотентен под async-lock; `docker run -d --rm --network … -v <root>:/workspace -w /workspace … <image> sleep infinity`; `run` → `docker exec -w /workspace/<rel> [-e K=V…] [-e NAME…] <id> sh -lc <command>`; `close` → `docker rm -f`. Неверная `network` → `LunaError`.
  - `ToolContext` получает `sandbox: Sandbox` и `emit: (event: TurnEvent) => void` (`emit` нужен `write_todos` в задаче 3; в этой задаче цикл передаёт заглушку, которая кладёт событие в поток хода).
  - `AgentOptions.sandbox?: Sandbox`, по умолчанию `new LocalSandbox()`.

Правила переноса:
- **Вывод `execute`:** текст `execute` (`[exit code N]`, `[timed out after Ns]`, `[cancelled by the user]`) не меняется. Меняется только то, где и с каким окружением идёт команда.
- **Docker — только через `runArgv`:** все вызовы docker идут через `runArgv` (страж процессов). Поддельный docker в тестах — исполняемый скрипт `sh` во временном каталоге. Он пишет полученные argv в файл и печатает id контейнера. Тест проверяет argv дословно: нет значений из `pass_env`, есть `-e NAME`, нет секретов из явного `env`.
- **Реальный docker:** `test_docker_sandbox_real` — `test.skipIf(!Bun.which("docker") || process.env.LUNA_TEST_DOCKER !== "1")`.
- **Windows:** порт `test_local_timeout_kills_the_process_group` повторяет охрану Python; на Windows убийство дерева уже проверено тестами Job Objects фазы 1.

- [ ] **Step 1: Тесты:**
  - перенос 13 тестов `test_sandbox.py`;
  - тест `execute`: при `OPENAI_API_KEY=sk-test` в окружении и команде `env` ключа нет в выводе;
  - тест `execute`: с `pass_env = ["OPENAI_API_KEY"]` в `LocalSandbox` ключ есть в выводе;
  - тест `runArgv`: `input` доходит до `cat`.
- [ ] **Step 2: Реализация.**
- [ ] **Step 3: Прогнать** — `bun run check`.
- [ ] **Step 4: Commit** — `feat(core): sandboxes for execute, secret-free command environment`.

---

### Task 2: Хуки — реестр и командные хуки

**Files:**
- Create: `packages/core/src/hooks.ts`, `packages/core/test/hooks.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/hooks.py` (205 строк) — 1:1; `PY/packages/luna-core/tests/test_hooks.py` — **все 12 тестов**.

**Interfaces:**
- Consumes:
  - `runCommand`/`runArgv` с `input`, `scrubEnv` (задача 1);
  - `fnmatch` из `policy/fnmatch.ts` (Python сопоставляет `match` через `fnmatch.fnmatch`; на POSIX регистр учитывается — используйте `fnmatchcase`, если Python-тест это подтверждает).
- Produces:
  - `const HOOK_POINTS = ["session_start", "pre_tool", "post_tool", "turn_end", "pre_compact"] as const`, `type HookPoint`;
  - `interface HookResult { block?: boolean; message?: string; args?: Record<string, unknown>; context?: string; notices?: readonly string[] }`;
  - `type HookFn = ((payload: Record<string, unknown>) => Promise<HookResult | null | undefined>) & { hookName?: string }`;
  - `class Hooks { add(point: HookPoint, fn: HookFn, opts?: { match?: string; timeoutMs?: number }): void; extend(other: Hooks): void; get size(): number; run(point: HookPoint, payload: Record<string, unknown>, opts?: { tool?: string }): Promise<Required<Pick<HookResult,"block"|"message"|"context">> & { args?: Record<string, unknown>; notices: string[] }> }`.
    Неизвестная точка → `LunaError`. Семантика `run` — как в Python:
    - `payload.event = point`;
    - хуки идут по порядку, `args` из одного хука видны следующим;
    - первый блокирующий хук останавливает цепочку;
    - исключение или таймаут хука превращается в уведомление (`hook <name> timed out after Ns` / `hook <name> failed: <Err>: <msg>`, имена ошибок как у Python — уточнить по тестам) и цепочку не блокирует;
    - контексты склеиваются через `"\n\n"`.
  - `class CommandHook` (вызываемый, `hookName` = первое слово команды). Сериализация и запуск:
    - payload сериализуется в JSON для stdin, не-ASCII как есть (`ensure_ascii=False`);
    - запуск через `runCommand`, `cwd` фиксирован, `env: scrubEnv(process.env, { passthrough })`.
    
    Результат по коду выхода:
    - exit 0 → `context = stdout.trim()`;
    - exit 2 → `block` с `message = (stderr || stdout).trim() || "blocked by hook \`<cmd>\`"`;
    - любой другой код → уведомление `hook \`<cmd>\` exited N: <stderr[:300]>`;
    - таймаут → уведомление `hook \`<cmd>\` timed out after Ns` и убийство дерева;
    - нет shell → уведомление `hook \`<cmd>\` not run: <reason>`.
    
    stdout и stderr нужны раздельно. Если `runArgv` их сливает, добавьте `stderr: "separate"` с полем `stderrText` в `RunResult` и сохраните поведение остальных режимов. Решение опишите в отчёте.
  - `loadCommandHooks(entries: readonly HookEntry[], cwd: AbsPath, opts?: { envPassthrough?: Iterable<string> }): Hooks`. Тип `HookEntry` возьмите из `apps/luna/src/config/config.ts`: перенесите его в ядро, а app пусть его реэкспортирует. Поведение:
    - неверные записи пропускаются;
    - `match` отсутствует или `null` → `"*"`;
    - таймаут хука в реестре равен `timeout + 5` секунд.

- [ ] **Step 1: Тесты** — 12 тестов `test_hooks.py`. Тест «процесс, переживший kill, держит pipe» должен завершаться в срок; ожидание дочитывания pipe ограничено, как в Python (5 с).
- [ ] **Step 2: Реализация.** **Step 3:** `bun run check`. **Step 4: Commit** — `feat(core): hook registry and command hooks`.

---

### Task 3: Цикл — хуки, опции запроса, бюджет, обрезка вывода, роли, `write_todos`

**Files:**
- Create: `packages/core/src/tools/todos.ts`, `packages/core/test/loop-hooks.test.ts`, `packages/core/test/todos.test.ts`
- Modify: `packages/core/src/loop.ts`, `packages/core/src/tools/builtin.ts`, `packages/core/src/store/eventlog.ts` (`RecordType` += `"todos"`), `packages/core/src/index.ts`, `packages/core/test/loop.test.ts`
- Behaviour spec:
  - `PY/packages/luna-core/src/luna_core/loop.py`: `__init__`, `request`, `_turn` (стр. 355–470: `session_start`, роли, `max_steps`, `max_cost`, `turn_end` с возвратом к работе), `_prepare` (хук `pre_tool` после вердикта политики, стр. ~645), `_post_process`/`_clip` (стр. 774–830);
  - `PY/packages/luna-core/src/luna_core/tools/todos.py`.
- Tests to port:
  - из `test_loop.py`: `test_big_tool_output_is_saved_to_a_file`, `test_unsaveable_overflow_is_still_clipped`, `test_turn_end_hook_can_send_the_agent_back_to_work`, `test_pre_tool_hook_blocks_and_session_start_adds_context`, `test_max_steps` (если ещё не перенесён — проверить текст уведомления), `test_tool_emitted_events_interleave`;
  - из `test_roles.py`: `test_role_resolution`, `test_image_turn_switches_to_the_vision_model`, `test_plan_mode_uses_the_plan_model`, `test_images_without_vision_warn`, `test_strong_role_falls_back_to_plan_then_default`, `test_strong_is_never_used_for_ordinary_turns`;
  - из `test_shell_todos.py`: `test_write_todos_validates_stores_and_emits`, `test_builtin_tool_names`, `test_builtin_schemas_fit_the_token_budget`.

**Interfaces:**
- Consumes: `Hooks` (задача 2), `Sandbox`/`ToolContext.emit` (задача 1), `ModelRoles.forTurn` (`packages/core/src/roles.ts`), `lookup`/`cost` (`models/catalog.ts`).
- Produces — `AgentOptions` получает (все необязательные):
  - `hooks?: Hooks`;
  - `maxTokens?: number`, `temperature?: number`, `reasoning?: "low" | "medium" | "high"` — уходят в `ModelRequest`;
  - `maxCost?: number` — бюджет в USD. Стоимость сессии считается по записям `assistant.usage` журнала и цене модели (`cost`); при достижении — `turn_error` kind `budget` с текстом `budget reached: max_cost=$<g>` (формат числа как Python `:g`);
  - `toolOutputBudget?: number` (по умолчанию 30 000) — обрезка, как `_clip`: полный текст пишется в `.luna/tool-output/<call_id>.txt`. Запись асинхронная и не блокирует цикл событий. Сбой записи даёт текст `the full output could not be saved (<err>)`, но обрезка всё равно происходит;
  - `roles?: ModelRoles`, `modelOverrides?: CatalogEntries` — модель хода через `forTurn` (картинки → vision, plan mode → plan). Уведомления:
    - при сменённой роли — `dim` `<role> model for this turn: <model>`;
    - картинки без vision — `warn` `<model> may not accept images; set a vision model in [roles] if it fails`.
- Поведение хуков в цикле:
  - **`session_start`** — только на первом ходе сессии, когда в журнале ещё нет `user`. Уведомления хука → `notice info`, `context` дописывается к сообщению пользователя как `"\n\n" + context`.
  - **`pre_tool`** — после вердикта политики и подтверждения, до запуска. Payload — как в Python (`session_id`, `tool`, `args`, `call_id`… — сверить по `_prepare`). `block` даёт результат-ошибку с `message`; `args` от хука заменяют аргументы вызова.
  - **`post_tool`** — после инструмента, до обрезки. Payload: `session_id`, `tool`, `args`, `ok`, `output[:20000]`. `context`/`block` дописываются к результату, `block` делает результат ошибкой. Сбой хуков даёт `warn` `post_tool hooks for <tool> failed: <err>`.
  - **`turn_end`** — когда ответ модели без вызовов инструментов. `block` с `message` при `steps < maxSteps` добавляет `user`-сообщение с этим текстом и продолжает ход.
- `write_todos` — схема и тексты из `todos.py` дословно:
  - успех: `plan updated: D/N done`, detail `todos D/N`;
  - хранение: в `ToolState` (`state.todos`);
  - событие: `ctx.emit({ event: "todos", todos })`;
  - журнал: после успешного вызова цикл пишет запись `todos`.

  `builtinTools()` включает `write_todos`; тест на имена и на бюджет схем повторяет Python (бюджет токенов схем — как там).

- [ ] **Step 1: Тесты** — перенос перечисленных; существующие тесты цикла не ломать.
- [ ] **Step 2: Реализация.** **Step 3:** `bun run check`. **Step 4: Commit** — `feat(loop): hooks, request options, cost budget, output clipping, roles, write_todos`.

---

### Task 4: Компакция истории

**Files:**
- Create: `packages/core/src/compaction.ts`, `packages/core/test/compaction.test.ts`
- Modify: `packages/core/src/store/context.ts`, `packages/core/src/store/eventlog.ts` (`RecordType` += `"compacted"`), `packages/core/src/loop.ts`, `packages/core/src/index.ts`
- Behaviour spec:
  - `PY/packages/luna-core/src/luna_core/compaction.py` (221 строка) — 1:1;
  - `PY/packages/luna-core/src/luna_core/session.py` `_scan`/`entries`/`messages`: сводка как первое `user`-сообщение `<summary of the earlier conversation>\n…\n</summary>`, отсечка по `upto_seq`;
  - тесты: `PY/packages/luna-core/tests/test_compaction.py` — **все 15**; из `test_loop.py` — `test_cancel_during_compaction_is_observed`; из `test_roles.py` — `test_compaction_uses_the_turns_resolved_model_window`.

**Interfaces:**
- Consumes: `Hooks` (`pre_compact`), `EventLog`, `StreamAccumulator`, `lookup` (окно модели).
- Produces:
  - `SUMMARY_PROMPT` (дословно), `estimateTokens(request: ModelRequest): number` (как Python: текст/4 + картинки по 1500 — сверить формулу);
  - `interface ContextEntry { seq: number; turnId: string | null; message: Message }`;
  - `contextEntries(records): ContextEntry[]` и `buildContext(records): Message[]` (сводка плюс видимые сообщения, `patchDangling`);
  - `class Compactor { constructor(opts?: { threshold?: number; keepTurns?: number; provider?: Provider; model?: string; maxSummaryTokens?: number }); maybeCompact(agent: CompactionHost, sessionId: string, opts?: { window?: number; signal?: AbortSignal }): AsyncGenerator<TurnEvent>; compact(agent: CompactionHost, sessionId: string, opts?: { instructions?: string; signal?: AbortSignal }): AsyncGenerator<TurnEvent> }`.

  `CompactionHost` — узкий интерфейс, который `Agent` реализует:
  ```ts
  interface CompactionHost {
    readonly provider: Provider;
    readonly model: string;
    readonly modelOverrides?: CatalogEntries;
    readonly hooks: Hooks;
    readonly log: EventLog;
    request(sessionId: string, opts?: { model?: string }): ModelRequest;
    sessionState(sessionId: string): Map<string, unknown>;
  }
  ```
  `sessionState` — состояние сессии в памяти процесса (в Python это `session.state`). В нём `compaction_backoff`/`compaction_blocked`.
- `AgentOptions.compactor?: Compactor`. Перед каждым вызовом модели цикл делает `maybeCompact` с окном модели хода (после ролей). События компакции идут в поток. Отмена во время компакции записывается как `cancelled`, как в Python.
- Событие `compacted` уже есть в `@luna/protocol` (`summary`, `removed`). Запись `compacted` хранит `{ summary, upto_seq, removed }`.

- [ ] **Step 1: Тесты** — 15 + 2. Тесты Python используют `FakeProvider` со сценарием сводки: повторите их сценарии, а тексты уведомлений (`nothing to compact yet`, `compaction skipped: …`, `compaction failed: …`) сохраните дословно.
- [ ] **Step 2: Реализация.** **Step 3:** `bun run check`. **Step 4: Commit** — `feat(core): context compaction with summary records`.

---

### Task 5: Системный промпт, `@`-вложения и память

**Files:**
- Create: `packages/core/src/context.ts`, `packages/core/src/memory.ts`, `packages/core/test/context.test.ts`, `packages/core/test/memory.test.ts`
- Modify: `packages/core/src/index.ts`, при необходимости `packages/core/src/platform/shell.ts` (`describeShell`)
- Behaviour spec:
  - `PY/packages/luna-core/src/luna_core/context.py` (147 строк) и `memory.py` (58) — 1:1; `describe_shell` из `PY/packages/luna-core/src/luna_core/shell.py` (стр. 100), если его ещё нет в TS;
  - тесты: `PY/packages/luna-core/tests/test_context.py` — **все 9**; из `test_skills_memory.py` — `test_memory_notes_and_remember_tool`.

**Interfaces:**
- Produces:
  - `MAX_ATTACH = 100_000`, `MAX_MEMORY = 20_000`, `MAX_IMAGE_BYTES = 5 * 1024 * 1024`, таблица расширений картинок — как в Python.
  - `buildSystemPrompt(base: string, opts: { root: AbsPath; skills?: readonly SkillInfo[]; memory?: readonly string[]; extra?: string; now?: Date }): string`. Требования:
    - порядок разделов как в Python (стабильные части первыми — для кэша промпта);
    - заголовки дословно: `# Environment`, `# Project instructions (AGENTS.md)`, `# Memory`, `# Skills`;
    - файлы читаются не больше лимита, без загрузки целиком, с хвостом `\n… (truncated)`.

    `SkillInfo` берите как тип из задачи 6: объявите его в `skills.ts`, если задача 6 ещё не сделана, только тип (`{ name; description; path; scope }`), а задача 6 его дополнит.
  - `expandMentions(text: string, workspace: Workspace): { text: string; images: ImageBlock[] }` — `@path` файлы, каталоги, картинки по правилам Python. Неверный путь не роняет, большой файл обрезается, слишком большая картинка пропускается с пометкой.
  - `class PinnedFiles { add(...p); drop(...p); get paths(): string[] }`, `renderPinned(pinned, root): string`.
  - `memory.ts`: `KINDS`, `memoryFiles(root): string[]`, `appendNote(root, kind, topic, note): string` (дата — локальная ISO, как `date.today()`), инструмент `remember` (`mutating: true`, `describe` обязателен). Текст результата дословно: `noted in <rel>; it is loaded into context from the next session (or /reload)`.

- [ ] **Step 1: Тесты** — 9 + 1; `now` передаётся явно, чтобы тест не зависел от даты.
- [ ] **Step 2: Реализация.** **Step 3:** `bun run check`. **Step 4: Commit** — `feat(core): system prompt assembly, @mentions, memory notes`.

---

### Task 6: Скилы

**Files:**
- Create: `packages/core/src/skills.ts`, `packages/core/test/skills.test.ts`
- Modify: `packages/core/package.json` (`"yaml": "2.8.1"`), `bun.lock`, `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/skills.py` (293 строки) — 1:1; `PY/packages/luna-core/tests/test_skills_memory.py` — **все тесты, кроме** `test_memory_notes_and_remember_tool` (задача 5), то есть 11.

**Interfaces:**
- Produces:
  - `class SkillError extends LunaError`;
  - `interface SkillInfo { name: string; description: string; path: AbsPath; scope: string }`;
  - `parseFrontmatter(text): { meta: Record<string, unknown>; body: string }`. Разбор через `yaml` `parse(…, { version: "1.1" })` (как PyYAML `safe_load`), ошибка разбора → `{}` и исходный текст. Учтите урок №7 спеки: никакой ручной сборки или разбора YAML;
  - `discover(dirs: readonly (readonly [scope: string, dir: string])[]): SkillInfo[]`, `loadBody(name, dirs): string`;
  - `save(name, description, body, destDir): string`. Frontmatter строится через `yaml` `stringify` с опциями, дающими одну строку на значение (аналог `width=10_000`, `allow_unicode`, без сортировки). Тест на «хитрые описания» обязан проходить круглым циклом;
  - `remove(name, dirs): boolean` (защита от выхода за каталог);
  - `install(source: string, dest: string, opts?: { resolve?: (s: string) => Record<string, unknown> }): Promise<SkillInfo>` — порт 1:1. Установка из локального git-репозитория идёт через `runArgv(["git", "clone", …])` со stdin не от родителя, сеть не нужна. Обязательны отказы:
    - небезопасные сегменты и выход за пределы клона;
    - внешние симлинки.
  - `skillTool(dirsFn): Tool` и `saveSkillTool(destFn: (project: boolean) => string): Tool` — тексты, схемы и `mutating`/`describe` как в Python.

- [ ] **Step 1: Тесты** — 11.
- [ ] **Step 2: Реализация.** **Step 3:** `bun run check`. **Step 4: Commit** — `feat(core): skills — frontmatter via yaml, discover, save, install, tools`.

---

### Task 7: Pipeline хода — gitinfo, format, diagnose, verify

**Files:**
- Create: `apps/luna/src/turn/{gitinfo,fmt,diagnose,verify,engine}.ts`, `apps/luna/test/turn-*.test.ts`
- Behaviour spec: `PY/luna/turn/{gitinfo,fmt,diagnose,verify,engine}.py` — 1:1; тесты `PY/tests/test_fmt.py` (6), `test_diagnose.py` (6), `test_verify.py` (7), `test_engine.py` (10) — **все**, и тесты gitinfo, если они есть в `PY/tests` (найти grep'ом `gitinfo`).

**Interfaces:**
- Consumes: `runArgv`/`runCommand`, `scrubEnv` (задача 1), `Hooks`/`HookResult` (задача 2), `expandMentions`/`PinnedFiles`/`renderPinned` (задача 5).
- Produces:
  - `gitinfo`: `isGitRepo(dir)`, `dirtyPaths(dir): string[]` — как Python, через `git status --porcelain -z`, если Python так делает.
  - `fmt.detect(dir)`, `fmt.run(cmd, dir, paths, { passEnv })`. Требования: пути передаются после `--` или с префиксом `./`, как в Python. Метасимволы в пути не исполняются. Плохая команда не бросает.
  - `diagnose.detect`/`run` — вывод с ограничением длины, как в Python.
  - `verify.runVerify(cmd, dir, { passEnv }): Promise<{ ok: boolean; tail: string }>`.
  - `engine`:
    - функции: `MUTATING`, `prepareTurn(state, line, { workdir, subagentNames }): PreparedTurn`, `beforeTurn(state)`, `formatAndDiagnose(cfg, before)`, `verifyStep(cfg)`, `fixupPrompt(cfg, tail)`, `noticeLevel(text)`, `makeHooks(stateFn, cfgFn): Hooks`;
    - `PipelineState`: `{ workdir; sessionId; pinned: PinnedFiles; pendingDiagnostics: string; mutated: boolean; fixupTurn: string | null; dirtyBefore: string[] }` — порт `SessionState` в объёме, нужном pipeline;
    - `cfg` — `Pick<LunaConfig, "workdir" | "formatCommand" | "diagnoseCommand" | "verifyCommand" | "executePassEnv">`.
    
    Синхронные шаги Python (`asyncio.to_thread`) в TS — async-функции на `runArgv`, они не блокируют цикл событий. Хуки игнорируют события чужой сессии (субагента).

- [ ] **Step 1: Тесты** — все перечисленные; команды в тестах — маленькие `sh`-скрипты во временном каталоге (на Windows — через Git Bash, как остальные тесты `execute`; где Python-тест POSIX-only, охрана такая же).
- [ ] **Step 2: Реализация.** **Step 3:** `bun run check`. **Step 4: Commit** — `feat(cli): turn pipeline — format, diagnose, verify with one fix-up`.

---

### Task 8: `buildAgent`, промпт Luna и `luna run` на нём; документация

**Files:**
- Create: `apps/luna/src/agent.ts`, `apps/luna/src/prompts.ts`, `apps/luna/test/agent.test.ts`
- Modify: `apps/luna/src/cli.ts`, `apps/luna/test/cli.test.ts`, `README.md`, `AGENTS.md`
- Behaviour spec:
  - `PY/luna/core/agent.py` `build_agent` (без MCP, субагентов, LSP и `task_*` — это фаза 6) и `PY/luna/config/prompts.py` (`LUNA_SYSTEM_PROMPT` дословно);
  - тесты `PY/tests/test_agent.py`: `test_agent_has_luna_tools_prompt_and_policy`, `test_write_asks_for_approval_unless_yolo`, `test_plan_flag_blocks_writes`, `test_roles_and_command_hooks_from_config`, `test_build_runs_offline_with_a_fake_provider`, `test_yolo_disables_approvals_for_every_mutating_tool`, `test_agents_md_and_luna_memory_reach_the_system_prompt`, `test_mutation_after_an_external_change_is_blocked`, `test_a_broken_project_rules_file_fails_the_build`, `test_unknown_model_role_is_a_config_error`, `test_misspelt_provider_prefix_of_a_role_is_an_error`, `test_a_colon_in_a_model_id_is_still_a_model_id`, `test_ollama_style_model_ids_are_not_flagged_as_provider_typos`.

  Роли уже разбираются в `apps/luna/src/config/roles.ts` (фаза 2) — переиспользуйте, не дублируйте.

**Interfaces:**
- Produces:
  - `interface AgentBundle { agent: Agent; close(): Promise<void> }` (закрывает песочницу);
  - `buildAgent(config: LunaConfig, opts?: { provider?: Provider; onWarn?: (s: string) => void; planFlag?: () => boolean; hooks?: Hooks; log: EventLog; approver?: Approver; undo?: UndoJournal }): Promise<AgentBundle>`.

  Что `buildAgent` собирает:
  - **Политика:** правила из `config.toml` и `.luna/permissions.toml`, `RulesFileError` → `LunaConfigError`. `Policy` с `DEFAULT_APPROVAL`, `yolo`, `planMode`, `persistRule`.
  - **Инструменты:** `builtinTools()` + `remember` + `skillTool` + `saveSkillTool` (`skill_dirs` как в Python: user `~/.config/luna/skills`, project `.luna/skills`; проектный перекрывает пользовательский).
  - **Хуки:** переданные и `loadCommandHooks(config.hooks, workdir, { envPassthrough })`.
  - **Песочница:** `DockerSandbox` при `sandbox = "docker"`, иначе `LocalSandbox` с `pass_env`.
  - **Компакция:** `Compactor` с ролью `summarize`.
  - **Промпт:** `buildSystemPrompt(LUNA_SYSTEM_PROMPT, …)` пересобирается на каждый ход (`system` в `AgentOptions` становится `string | ((sessionId) => string)`).
  - **Остальное:** `maxTokens`, `temperature`, `reasoning`, `maxCost`, `modelOverrides: config.pricing`, `roles`.
  - **Предупреждение `ignoredExtra`:** один раз на процесс и папку, как в Python.
- **`luna run`** собирает агента через `buildAgent` после проверки доверия:
  - `@`-вложения через `prepareTurn`, хуки pipeline через `makeHooks`;
  - уведомления хода (`notice`) печатаются в stderr так же, как сейчас;
  - `bundle.close()` в `finally`.
  - Подтверждения остаются неинтерактивными (`rejectAll` с подсказкой `--yes`), как в 3a.

  Тесты `cli.test.ts` фазы 3a должны остаться зелёными. Новые тесты:
  - `luna run` с `@file` прикладывает файл;
  - `verify_command`, который падает, даёт ровно одну попытку исправить (`FakeProvider`-сценарий);
  - секрет из окружения не виден в `execute` через `luna run`.
- **Документация:**
  - `README.md`: песочница (`[sandbox]`, `[execute] pass_env`), хуки (`[[hooks]]`, коды выхода 0/2/прочее, формат payload), память (`.luna/memory/*.md`, `remember`), скилы (`SKILL.md`, где лежат), компакция (порог, `keep_turns`), format/diagnose/verify;
  - `AGENTS.md`: новые модули.

- [ ] **Step 1: Тесты.** **Step 2: Реализация.** **Step 3:** `bun run check && bun run build && bun run smoke`; вручную во временной папке с временным `XDG_CONFIG_HOME`: `./dist/luna run "hi" < /dev/null` → отказ доверия (поведение 3a не сломано).
- [ ] **Step 4: Commit** — `feat(cli): build the Luna agent with prompt, memory, skills, hooks, sandbox and compaction`.

---

## Приёмка фазы 3b

1. `bun run check` зелёный; CI зелёный на ubuntu/macos/windows.
2. Все перечисленные Python-тесты перенесены и зелёные; тексты для модели и пользователя совпадают с Python.
3. `execute`, командные хуки и pipeline не видят секретов окружения (кроме `pass_env`) — тесты задач 1, 2, 7, 8.
4. Механическая сверка: каждый файл «Карты файлов» существует, каждое имя из «Produces» экспортируется.

## Отложено

- **Фаза 4:**
  - `Session` с очередью сообщений (`queue`/`drain_queue`), `busy`, `side_question`, `rewind`/`restored` в контексте (`/undo` в истории);
  - интерактивные подтверждения;
  - `/compact`, `/plan`, `/pin`;
  - CLI-подкоманды `luna skills …`.
- **Фаза 6:** MCP, субагенты (`task`, `task_status`, `task_cancel`, `@agent`-делегирование работает в `prepareTurn` уже сейчас, но без субагентов список имён пуст), LSP-инструменты, `manage_mcp`/`manage_skills`, фоновые задачи.
