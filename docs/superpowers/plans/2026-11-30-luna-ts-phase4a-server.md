# Фаза 4a: сессия, сервер протокола v1, клиент — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `luna serve` — локальный HTTP+SSE сервер протокола v1 (`docs/protocol.md`) на `luna-core`, `@luna/client` для всех TS-клиентов, и `luna run`, работающий через этот сервер, с интерактивными подтверждениями в терминале. Ход переживает отключение клиента, к живому ходу можно переподключиться, фоновые запуски и out-of-turn подтверждения работают, как в Python.

**Architecture:**
- **Ядро:** получает `Session` — порт `luna_core/session.py`: очередь сообщений, занятость, отмена, решения подтверждений, rewind/undo/redo в истории, fork, export. `Agent.run` переходит с `sessionId` на `Session`.
- **Фоновые запуски:** `BackgroundTasks` и `AgentManager` — порт `background.py`; они держат ход независимо от HTTP-соединения.
- **Сервер:** новый пакет `apps/luna/src/server/` на Hono + `streamSSE`, порт `luna/server/*`. Каждая сессия получает своего агента через `buildAgent`, `RuntimeRegistry` хранит LRU.
- **Клиент:** пакет `packages/client` (`@luna/client`) — порт `luna_core/client.py` на `fetch` и SSE-парсер.
- **Приёмка (спека):** контрактные тесты клиента против TS-сервера.

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, zod 4.6.7, Hono (точная версия — сверить через context7 `/honojs/hono`, взять релиз старше 2 недель), `hono/streaming` `streamSSE`, bun:sqlite.

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` — раздел «Фаза 4» и решения по протоколу. Фаза 4 разделена на **4a** (этот план: сессия, сервер, клиент, `luna run` через сервер) и **4b** (команды `luna/commands` и `/command`, CLI-подкоманды `setup`/`config`/`sessions`/`doctor`/`update`/`init`/`skills`/`agents`, `luna models update` с ценами OpenRouter, переделка lock, подключение RateGate, кэш промпта на шаг). Причина та же, что в 3a/3b: объём. В Python около 5 тыс. строк и около 250 тестов только на сервер, клиент и сессию.

Поведенческая спецификация — Python-версия `~/Desktop/MyProjects/Обучение/Luna_pi` (`PY/…`, только чтение).

## Global Constraints

- **Окружение и проверки.**
  - Рабочий каталог `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-4a-server`.
  - Перед bun — `PATH="$HOME/.bun/bin:$PATH"`.
  - TS strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`.
  - `bun run check` зелёный после каждой задачи. CI на ubuntu/macos/windows зелёный перед слиянием.
- **Протокол.**
  - Протокол v1 — `docs/protocol.md` и zod-схемы `@luna/protocol`. Формы событий, ошибок и решений соответствуют им.
  - Менять протокол можно, только если без этого нельзя. Тогда одновременно правятся схема, `schema/events.schema.json` (`bun run gen:schema`) и `docs/protocol.md`, а причина пишется в отчёт.
- **Совпадение с Python.** Порт 1:1. Тексты для пользователя и модели — дословно Python. HTTP-коды и `error.code` — как в `docs/protocol.md` и Python-тестах.
- **Безопасность.** Всё, что сделано в 3a/3b, сохраняется. В частности:
  - процессы — только через `platform/process.ts`, у каждого вызова явный `env`;
  - git не запускается против конфига репозитория пользователя;
  - доверие к папке проверяется до чтения проектного конфига. Сервер проверяет доверие на каждом маршруте с `workdir`;
  - bearer-токен сравнивается за постоянное время;
  - файл токена `server.json` создаётся с правами 0600 через `writeAtomic`;
  - сервер слушает только `127.0.0.1`;
  - ключ из `POST /credentials` не попадает в логи, argv и ответы.
- **Тесты.**
  - Не ходят в сеть, кроме `127.0.0.1` своего тестового сервера на свободном порту.
  - Не читают реальные `~/.config/luna` и `~/.local/state/luna`: временные `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` и `LUNA_DB`.
  - Провайдер — `FakeProvider`.
  - Порождённые процессы сервера убиваются в `afterEach`/`afterAll`.
- **Код.** Ошибки — `LunaError`. `switch` по union — с `assertNever`. Зависимости — точные версии. Python-хелперы — из `policy/pystr.ts`.

## Review Focus

1. **Отключение клиента посреди хода.** Ход не прерывается. Повторный `GET /sessions/{id}/events?after=N` получает пропущенные события ровно один раз и в порядке `seq`. Закрытие последнего слушателя не убивает ход. Тесты: задачи 3, 5, 8.
2. **Подтверждение, пришедшее не вовремя.** Сюда относятся:
   - двойной `approve` на один `call_id`;
   - `approve` после отмены хода;
   - `approve` чужой сессии;
   - `approve` с решением `edit` без `args`;
   - out-of-turn подтверждение фонового субагента.
   
   Ожидание во всех случаях: понятный 4xx, ход не падает, решение применяется ровно один раз. Тесты: задачи 2, 5.
3. **Чужая папка через сервер.** `POST /sessions` или `/messages` с `workdir` недоверенной папки возвращает отказ (`error.code` как в Python `trust.py`). Агент не собирается, проектный конфиг не читается. Тесты: задачи 4, 5.
4. **Второй сервер и устаревший сервер.** `ensure_running` не запускает второй экземпляр. Сервер от старой сборки (другой отпечаток) или мёртвый pid из `server.json` заменяется. Чужой процесс с тем же pid не убивается. Тесты: задача 6.
5. **Много сессий в одном процессе.** LRU выгружает только простаивающие runtime (без живого хода и фоновых задач). Ресурс выгруженного runtime (песочница Docker, журнал undo) закрывается. Состояние компакции и очередь не текут между сессиями. Тесты: задачи 2, 4.

---

## Карта файлов

| Файл | Ответственность | Задача |
|---|---|---|
| `packages/core/src/store/eventlog.ts`, `packages/core/src/store/sessions.ts` | недостающее API журнала (fork, delete, prune, children, meta), `makeTitle`, `conversations`, `descendants` | 1 |
| `packages/core/src/session.ts` | `Session`: очередь, занятость, отмена, решения, rewind/undo/redo, fork, export, стоимость | 2 |
| `packages/core/src/loop.ts` | `Agent.run(session, …)`, очередь в цикле, подтверждения через `Session` | 2 |
| `packages/core/src/background.ts` | `BackgroundTasks`, `AgentManager` | 3 |
| `apps/luna/src/server/{app,auth,trust,credentials,sessions,runtime}.ts` | приложение Hono, токен, доверие, ключи, сессии, runtime + LRU | 4 |
| `apps/luna/src/server/{turns,state}.ts` | ход по SSE, история, подтверждение, отмена, фон, `/events`, `/agents`, `/state` | 5 |
| `apps/luna/src/server/run.ts`, `packages/core/src/platform/process.ts` | `ensureRunning`, `stopServer`, `luna serve`, отсоединённый запуск процесса | 6 |
| `packages/client/` | `@luna/client`: `LunaClient`, `ServerError` | 7 |
| `packages/client/test/contract.test.ts` | контрактные тесты против TS-сервера | 8 |
| `apps/luna/src/cli.ts`, `apps/luna/src/ui/approve.ts` | `luna run` через сервер, интерактивные подтверждения, документация | 9 |

---

### Task 1: Журнал сессий — недостающее API и хелперы хранилища

**Files:** Modify `packages/core/src/store/eventlog.ts`; Create `packages/core/src/store/sessions.ts`, `packages/core/test/eventlog-api.test.ts`; Modify `packages/core/src/index.ts`.

**Behaviour spec:**
- `PY/packages/luna-core/src/luna_core/session.py`: `EventLog` целиком — `create`, `_fork`, `records`, `info`, `list`, `children`, `set_title`, `set_meta`, `delete`, `prune`, `close`, плюс `patch_dangling`. TS уже имеет часть, нужно сравнить и добрать.
- `PY/luna/core/store.py`: `make_title`, `is_conversation`, `conversations`, `descendants`, `db_path`.
- Тесты: из `PY/packages/luna-core/tests/test_session.py` — все, что касаются `EventLog`. Перенести их сюда, остальные идут в задачу 2. Плюс тесты `store.py`, если они есть: найти grep по `make_title|conversations|descendants` в `PY/tests`.

**Interfaces — Produces:**
- `EventLog`:
  - `create(workdir, { id?, title?, parentId?, meta? })`;
  - `fork(sessionId, atSeq: number | null, opts)`;
  - `children(id)`, `setMeta(id, values)`, `delete(id): boolean` (каскадно с потомками, как в Python), `prune(olderThanDays, workdir?)`, `list(workdir?, limit?)`.
  
  Схема БД расширяется миграцией по `SCHEMA_VERSION`, как в Python. Существующие базы фаз 1–3 открываются без потери данных: тест на это обязателен.
- `RecordType` += `"rewound" | "restored"` (используются в задаче 2).
- `makeTitle(text)`, `isConversation(info)`, `conversations(log, workdir, limit?)`, `descendants(log, id)` — тексты и правила дословно Python.

- [ ] Тесты → реализация → `bun run check` → commit `feat(core): event log fork/delete/prune/children and session helpers`.

---

### Task 2: `Session` в ядре и `Agent.run(session)`

**Files:** Create `packages/core/src/session.ts`, `packages/core/test/session.test.ts`; Modify `packages/core/src/loop.ts`, `packages/core/src/compaction.ts`, `packages/core/src/store/context.ts`, все тесты, вызывающие `agent.run(sessionId, …)`, `apps/luna/src/cli.ts` (минимально — чтобы `luna run` работал как раньше), `packages/core/src/index.ts`.

**Behaviour spec:**
- `PY/packages/luna-core/src/luna_core/session.py`, класс `Session` целиком: `create`/`open`, `append`, `records`, `title`, `_scan` (с `rewound`/`restored`), `entries`, `messages`, `has_user_messages`, `turn_ids`, `usage`, `cost` (с потомками), `adopt`/`release`, `subscribe`/`notify`, `todos`, `expect_decision`/`decide`/`pending_approvals`, `queue`/`drain_queue`, `busy`/`_begin_turn`/`_end_turn`/`cancel_turn`, `undo_depth`/`undo`/`redo`, `rewind`, `fork`, `export`.
- `PY/packages/luna-core/src/luna_core/loop.py`: `run(session, …)`, `drain_queue` в цикле, `_await_decision` через `session.expect_decision`, `side_question`.
- Тесты:
  - из `test_session.py` — все, кроме перенесённых в задачу 1;
  - из `test_loop.py` — `test_queued_message_arrives_at_the_next_step`, `test_busy_session_rejects_a_second_turn`, `test_consumer_task_cancel_is_recorded`, `test_closing_after_turn_done_is_not_a_cancel`;
  - из `test_roles.py` — `test_side_question_is_not_logged`, `test_side_question_with_image_uses_the_vision_role`, `test_side_question_images_without_vision_set_a_notice`, `test_steer_while_waiting_for_approval_arrives_after_the_tool_batch`.

**Interfaces — Produces:**
- `class Session { static create(log, workdir, opts?): Session; static open(log, id, opts?: { undo?: UndoJournal }): Session; readonly id; readonly workdir; readonly log; readonly state: Map<string, unknown>; readonly undoJournal: UndoJournal | null; append(type, payload): number; records(): EventRecord[]; get title(): string; entries(): ContextEntry[]; messages(): Message[]; get hasUserMessages(): boolean; turnIds(): string[]; usage(): Usage; cost(): number; adopt(child); release(child); subscribe(fn): () => void; notify(event): void; todos(): Record<string, unknown>[]; expectDecision(callId): Promise<ApprovalDecision>; decide(callId, decision: ApprovalDecision | unknown): void; pendingApprovals(): string[]; queue(text): void; drainQueue(): string[]; get busy(): boolean; cancelTurn(): boolean; undoDepth(): Promise<number>; undo(): Promise<UndoResult | null>; redo(): Promise<UndoResult | null>; rewind(toSeq): number; fork(atSeq?): Session; export(fmt?: "md" | "json"): string }`.
  - `decide` с неизвестным `callId` или повторно бросает `LunaError`. Сервер превращает это в 4xx.
  - `decide` с невалидным решением тоже бросает `LunaError`: используется `decisionFromWire`.
- `Agent.run(session: Session, input, signal?)`. `AgentOptions.log` уходит, журнал берётся из `session.log`.
  - Состояние компакции (`sessionState` из 3b) переезжает в `session.state`. Это закрывает отложенный рост `Map` в долгоживущем `Agent`.
  - `Approver` по умолчанию — `session.expectDecision`: событие `approval_needed` уходит в поток, решение приходит через `session.decide`.
  - Явный `approver` в `AgentOptions` остаётся для `luna run` и тестов.
- `Agent.sideQuestion(session, text, { images? }): Promise<{ text; usage; cost; notice }>` — как Python `side_question`: в журнал не пишется, инструментов нет.
- Контекст учитывает `rewound`/`restored` (скрытые ходы), как Python `_scan`.
- `Session.undo()` и `Session.redo()` — порт Python: `UndoJournal` и записи `rewound`/`restored`.

- [ ] Тесты → реализация (рефакторинг всех вызовов `run`) → `bun run check` → commit `feat(core): Session with queue, approvals, rewind/undo/redo; Agent.run takes a Session`.

---

### Task 3: Фоновые задачи и `AgentManager`

**Files:** Create `packages/core/src/background.ts`, `packages/core/test/background.test.ts`; Modify `packages/core/src/index.ts`. Инструменты `task_status`/`task_cancel` — фаза 6; здесь только менеджер.

**Behaviour spec:** `PY/packages/luna-core/src/luna_core/background.py` (351 строка) — 1:1; `PY/packages/luna-core/tests/test_background.py` — **все 12**.

**Interfaces — Produces:**
- `class BackgroundTasks { constructor(maxParallel = 4); start(…); get(handle); list(sessionId?); cancel(handle): boolean; wait(handle): Promise<TaskInfo>; shutdown(): Promise<void> }`.
- `interface RunInfo { sessionId; turnId; status: "running" | "done" | "error" | "cancelled"; … }` — поля как у Python `RunInfo`.
- `class AgentManager { start(agent, session, text, images?): RunInfo; get(sessionId); list(); events(sessionId, after = -1): WireEvent[]; hasListeners(sessionId); subscribe(sessionId, fn): () => void; cancel(sessionId): boolean; wait(sessionId): Promise<RunInfo>; shutdown(): Promise<void> }`.
  - События хода нумеруются `seq` и хранятся в буфере на время хода и после его конца, по правилу Python.
  - Ход идёт в собственной асинхронной задаче. Отписка всех слушателей его не останавливает.
  - Событие `background_done` уходит по протоколу.

- [ ] Тесты → реализация → `bun run check` → commit `feat(core): background tasks and the agent manager`.

---

### Task 4: Сервер — приложение, токен, доверие, ключи, сессии, runtime

**Files:** Create `apps/luna/src/server/{app,auth,trust,credentials,sessions,runtime}.ts`, `apps/luna/test/server-*.test.ts`; Modify `apps/luna/package.json` (+ `hono` точной версии), `bun.lock`.

**Behaviour spec:**
- `PY/luna/server/{app,auth,trust,credentials,sessions,runtime}.py`, `PY/luna/server/run.py` `make_session_build`, `make_trust_check`.
- Тесты — **все** из:
  - `PY/tests/test_server_app.py` (5);
  - `test_server_trust.py` (7);
  - `test_server_credentials.py` (9);
  - `test_server_sessions.py` (12);
  - `test_server_runtime.py` (13);
  - `test_server_agent_registry.py` (4);
  - `test_session_state.py` (5).

**Interfaces — Produces:**
- `createApp({ token, build, trustCheck, log, manager, registry, … }): Hono`. Требования:
  - bearer-auth middleware с постоянным временем сравнения;
  - формат ошибки как в `docs/protocol.md` «Error format»;
  - `GET /health`;
  - `GET`/`POST /sessions`, `DELETE /sessions/{id}`;
  - `POST /credentials` — ключ пишется через `apps/luna/src/config/credentials.ts`, размер тела ограничен, как в Python `_read_capped`.
- `auth.ts`: `tokenPath(env)`, `writeTokenFile(...)` (0600, атомарно), `readTokenFile(env)`.
- `trust.ts`: `trustError(workdir)` — проверка через `ProjectIndex` фазы 3a.
- `sessions.ts`: `sessionGroup(updated, now?)`, `relativeTime(updated, now?)` — тексты как в Python.
- `runtime.ts`:
  - `class SessionRuntime` — бандл `buildAgent`, конфиг, `setPlan`, `switchModel`/`switchProvider`, слушатели out-of-turn, `afterTurn` (перезагрузка при изменении `subagents.toml`/конфига, как в Python), `aclose` (закрывает бандл и песочницу);
  - `class RuntimeRegistry` (LRU, выгружает только простаивающие);
  - ошибки `WorkdirMismatch` и `SessionDeleting`.
- `makeSessionBuild({ providerFactory? })` строит агента через `buildAgent` фазы 3b. В тестах используется `FakeProvider`.

- [ ] Тесты → реализация → `bun run check` → commit `feat(server): app, auth token, trust, credentials, sessions, runtimes`.

---

### Task 5: Сервер — ход по SSE, история, подтверждения, отмена, фон, `/events`, `/agents`, `/state`

**Files:** Create `apps/luna/src/server/{turns,state}.ts`, `apps/luna/test/server-turns*.test.ts`; Modify `apps/luna/src/server/app.ts`.

**Behaviour spec:**
- `PY/luna/server/turns.py` (450 строк) — 1:1. Сюда входят:
  - `_prepare`, `_start`, `_WithNotices`, `closing_event`;
  - `_Follower`, `end_followers`;
  - `post_message`, `post_background`, `get_events`, `post_approve`, `post_cancel`;
  - `history_entries` (со скрытыми ходами), `completion_notice`, `get_history`, `get_agents`.
- `PY/luna/server/commands.py`: только `get_state` и `usage_summary`. Сами `/command` и `/commands` — фаза 4b. В 4a `GET /commands` отдаёт `[]`, а `POST /command` — ошибку `unknown command` по формату протокола.
- `PY/luna/server/app.py`: `on_done`, `finished`, `lifespan`, `shutdown`.
- SSE-кадры — по `docs/protocol.md` «SSE framing» через `hono/streaming` `streamSSE`.
- Тесты — **все** из `PY/tests/test_server_turns.py` (17), `test_server_turn_flow.py` (11), `test_server_approvals.py` (4), `test_server_background.py` (11), `test_server_fixes.py` (10). Исключение — тесты, требующие команд 4b: их помечать в отчёте и переносить в 4b.

**Interfaces — Produces:** маршруты из `docs/protocol.md`. Требования к поведению:
- `POST /sessions/{id}/messages` стримит ход. Отключение клиента ход не прерывает.
- `GET /sessions/{id}/events?after=` отдаёт буфер с `seq > after`, затем живые события и out-of-turn события `session.notify`.
- `approve` и `cancel` возвращают коды по протоколу.

- [ ] Тесты → реализация → `bun run check` → commit `feat(server): turns over SSE, history, approvals, cancel, background, events, agents, state`.

---

### Task 6: Жизненный цикл сервера — `ensureRunning`, `stopServer`, `luna serve`

**Files:** Create `apps/luna/src/server/run.ts`, `apps/luna/test/server-run.test.ts`; Modify `packages/core/src/platform/process.ts` (+ `spawnDetached(argv, { cwd, env, logPath }): { pid }` — единственное место, где разрешён отсоединённый процесс; Windows — `detached` + скрытое окно, как в Python `_spawn_kwargs`; тест-страж обновить), `apps/luna/src/cli.ts` (подкоманда `luna serve`).

**Behaviour spec:** `PY/luna/server/run.py` (332 строки) — 1:1. Сюда входят:
- `log_path`, `_windows_is_alive`, `_default_is_alive`, `_spawn_kwargs`, `_free_port`;
- `_code_fingerprint` — в TS это отпечаток сборки: хеш бинарника или `import.meta` версии + mtime исходников в dev. Решение записать в отчёт;
- `_default_is_ours`, `_default_kill`, `ensure_running`, `stop_server`, `run_serve`.

Тесты — **все** из `PY/tests/test_server_run.py` (24).

**Interfaces — Produces:**
- `ensureRunning({ env, spawn?, isAlive?, isOurs?, kill?, timeoutMs? }): Promise<{ url; token }>`. Требования:
  - не запускает второй экземпляр;
  - заменяет мёртвый сервер и сервер чужого отпечатка;
  - не убивает чужой процесс с переиспользованным pid: проверка `isOurs` как в Python;
  - ждёт `GET /health`.
- `stopServer({ env })`.
- `luna serve [--port] [--foreground]` — флаги как в Python `run_serve`.

- [ ] Тесты → реализация → `bun run check` (+ один ручной запуск `luna serve` во временном `XDG_CONFIG_HOME`, `curl /health` с токеном) → commit `feat(server): ensure_running, stop, luna serve`.

---

### Task 7: `@luna/client`

**Files:** Create `packages/client/{package.json,tsconfig.json,src/index.ts,src/client.ts,src/sse.ts}`, `packages/client/test/client.test.ts`; Modify корневой `tsconfig.json`/workspaces при необходимости.

**Behaviour spec:** `PY/packages/luna-core/src/luna_core/client.py` (180 строк) — 1:1. Юнит-тесты — `PY/packages/luna-core/tests/test_client.py` (9) против поддельного сервера (`Bun.serve` в тесте).

**Interfaces — Produces:**
- `class ServerError extends Error { status?: number; code?: string }`.
- `class LunaClient { constructor({ baseUrl, token, fetch? }); health(); listSessions(workdir); createSession(workdir); deleteSession(id); history(id, workdir); state(id, workdir); send(id, text, { workdir, images? , signal? }): AsyncIterable<TurnEvent>; decide(id, callId, decision); cancel(id): Promise<boolean>; commands(workdir); runCommand(id, line, workdir); setKey(provider, key, workdir); background(id, text, workdir); agents(); attach(id, { after? , signal? }): AsyncIterable<TurnEvent & { seq?: number }>; close() }`.
- Требования к событиям:
  - каждое событие разбирается zod-схемой `@luna/protocol` (`parseEvent`);
  - неизвестные события пропускаются, как требует протокол;
  - SSE-парсер переиспользуется из `packages/core/src/providers/sse.ts` или выносится в `@luna/protocol`, если так чище. Без копии.
- Клиент работает в Bun, браузере и React Native: только `fetch`, `ReadableStream`, `TextDecoder`, без `node:*`. Тест-страж импортов обязателен.

- [ ] Тесты → реализация → `bun run check` → commit `feat(client): @luna/client over fetch and SSE`.

---

### Task 8: Контрактные тесты клиента против TS-сервера (приёмка фазы)

**Files:** Create `packages/client/test/contract.test.ts` (+ хелпер, поднимающий настоящий TS-сервер на `127.0.0.1:0` в процессе теста с `FakeProvider` и временными каталогами).

**Behaviour spec:** приёмка спеки. Сценарии берутся из Python-тестов клиента и сервера: `PY/tests/server_helpers.py`, `test_server_turn_flow.py`, `test_server_background.py`, `test_server_approvals.py`, `PY/packages/luna-core/tests/test_client.py`. Обязательные сценарии:
1. **Ход целиком:** события от `turn_started` до `turn_done`, история.
2. **Отмена посреди хода:** `cancelled`, история с отменённым ходом.
3. **Подтверждение:** `approve`, `edit`, `reject`, `always` (правило сохраняется в `.luna/permissions.toml`); двойное решение → 4xx.
4. **Переподключение к живому ходу:** клиент рвёт поток, `attach(after = последний seq)` дочитывает без дублей и пропусков, ход завершается.
5. **`/events` и out-of-turn подтверждение** (фоновый запуск просит подтверждения, пока клиент слушает `/events`).
6. **Фоновый запуск:** `background` → `background_done` → история.
7. **Чужая папка:** отказ доверия, агент не строится.
8. **Неверный токен:** 401 по протоколу.
9. **Удаление сессии во время хода:** ответ по протоколу и поведению Python.

- [ ] Тесты (сценарии 1–9) → исправления в сервере/клиенте, если сценарий находит расхождение → `bun run check` → commit `test(client): protocol v1 contract against the TS server`.

---

### Task 9: `luna run` через сервер, интерактивные подтверждения, документация

**Files:** Modify `apps/luna/src/cli.ts`, `apps/luna/test/cli.test.ts`; Create `apps/luna/src/ui/approve.ts`, `apps/luna/test/approve.test.ts`; Modify `README.md`, `AGENTS.md`, `docs/protocol.md` (если что-то уточнилось).

**Behaviour spec:**
- `PY/luna/cli.py` `_run_core`/`_run_run` (one-shot через сервер);
- `PY/luna/ui/approve.py` (диалог `approve/always/edit/reject`; в TS — текстовый, без TUI);
- `PY/tests/test_cli.py` — тесты `run`.

**Поведение:**
- **Запуск хода.** Проверка доверия (3a) → `ensureRunning` → `LunaClient` → создать или продолжить сессию → `send` → печать событий как сейчас.
- **Интерактивный терминал (TTY).** `approval_needed` открывает текстовый диалог: `y` — разрешить, `a` — разрешить всегда, `e` — изменить (редактор аргументов JSON через `$EDITOR`, как в Python, или ввод строкой; решение по образцу Python), `n` — отклонить с необязательной причиной. Решение уходит через `client.decide`.
- **Без TTY.** Поведение 3a: отказ с подсказкой `--yes`.
- **`--yes`.** Включает yolo, как сейчас. Запреты и `ask`-правила по-прежнему действуют.
- **Ctrl+C.** Отменяет ход через `client.cancel`; код выхода 130, как раньше.
- **Флаг `--no-server`.** Сохраняет прежний путь без сервера (in-process). Полезен для отладки и CI; описан в README.
- **Смоук.** Смоук недоверенной папки фазы 3a и все тесты `cli.test.ts` остаются зелёными.
- **Документация.** README: `luna serve`, где лежит `server.json`, как `luna run` использует сервер, интерактивные подтверждения. AGENTS.md: новые модули.

- [ ] Тесты → реализация → `bun run check && bun run build && bun run smoke` → commit `feat(cli): luna run through the server with interactive approvals; docs`.

---

## Приёмка фазы 4a

1. `bun run check` зелёный; CI зелёный на ubuntu/macos/windows.
2. Контрактные тесты задачи 8 (сценарии 1–9) зелёные; `luna run` работает через сервер.
3. Все перечисленные Python-тесты перенесены (по файлам задач) и зелёные; тексты и коды совпадают с Python.
4. Механическая сверка: файлы «Карты файлов» существуют, имена из «Produces» экспортируются.

## Отложено в 4b

Команды (`luna/commands/*`: `/help`, `/model`, `/provider`, `/theme`, `/undo`, `/redo`, `/diff`, `/plan`, `/compact`, `/pin`, `/reload`, `/sessions`, `/export`, `/fork`, `/cost`, `/init` …) и маршрут `POST /sessions/{id}/command` / `GET /commands`; CLI-подкоманды `setup`, `config`, `sessions`, `doctor`, `update`, `init`, `skills`, `agents`; `luna models update` (OpenRouter); переделка межпроцессного lock; подключение RateGate; кэш промпта и контекста на шаг; общие fs-хелперы; `make_title` в `luna run`.
