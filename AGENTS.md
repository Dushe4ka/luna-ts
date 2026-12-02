# AGENTS.md

Luna — CLI-агент для кода на TypeScript (Bun). Перенос Python-версии
`Luna_pi` по спецификации `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`.

## Команды

- Установка: `bun install`
- Всё сразу: `bun run check` (tsc + biome + тесты)
- Тесты: `bun test`; один файл: `bun test packages/core/test/workspace.test.ts`
- Сборка бинарника: `bun run build` → `dist/luna` (флаги `--no-compile-autoload-*` обязательны: `.env`/`bunfig.toml` из cwd не должны грузиться до проверки доверия; страж — `apps/luna/test/build.test.ts`)
- Смоук: `bun run smoke` (в CI на ubuntu/macos) — `scripts/ci/smoke-untrusted.sh` (недоверенная папка) и `scripts/ci/smoke-server.sh` (бинарник через фоновый сервер к поддельному OpenAI-совместимому endpoint'у на 127.0.0.1, временные HOME/XDG; сервер гасит сам смоук). `bun apps/luna/src/cli.ts` грузит `.env`/`bunfig.toml` — не в недоверенных папках

## Структура

- `packages/protocol` — zod-схемы сообщений и событий хода (протокол v1); JSON Schema — `schema/` в корне репозитория (не в `packages/protocol`), генерация `bun run gen:schema`
- `packages/core` — ядро: `platform/` (пути, процессы), `store/` (журнал), `tools/`, `loop.ts`
  - `policy/` — правила доступа (`rules.ts`: `Rules.load`, `appendRule`), вердикты `policy.ts` (`Policy`, yolo, план, якоря), разбор команд (`shellsplit.ts`, `shlex.ts`, `fnmatch.ts`) — перенос 1:1 с Python, сверка с фикстурами
  - `undo.ts` — `UndoJournal`: снимки на каждый ход (теневой git-репозиторий Luna или журнал файлов) в `userStateDir()/undo/<хеш проекта>/`, вне рабочего дерева
  - `platform/git.ts` — `runGit`: единственный запуск git самой Luna (только свой `GIT_DIR`, без конфига, хуков, подмодулей и секретов пользователя)
  - `platform/env.ts` — `SECRET_ENV_PATTERNS`, `scrubEnv`; `sandbox.ts` — `LocalSandbox` / `DockerSandbox` для `execute`
  - `store/projects.ts` — `ProjectIndex`: доверие к папкам в `luna.db` (ключ — realpath, ошибка базы — не доверена)
  - `platform/filelock.ts` — межпроцессный lock-файл (sync и async)
  - `providers/` — адаптеры (`anthropic`, `openai-chat`, `openai-responses`, `google`, `gigachat`), реестр пресетов `registry.ts`, `rategate.ts`, общий транспорт (`sse`, `retry`, `guard`)
  - `models/` — каталог моделей `catalog.ts` + `models.toml` (окна, цены; `lookup`, `cost`)
  - `roles.ts` — модели по ролям (`ModelRoles`)
  - `hooks.ts` — `Hooks` (session_start / pre_tool / post_tool / turn_end / pre_compact), `CommandHook`, `loadCommandHooks` из `[[hooks]]`
  - `context.ts` — `buildSystemPrompt` (окружение, `AGENTS.md`, память, скилы), `expandMentions` (`@путь`), `PinnedFiles`
  - `memory.ts` — `.luna/memory/*.md` и инструмент `remember`; `skills.ts` — `SKILL.md` (`discover`, `skillTool`, `saveSkillTool`, установка)
  - `compaction.ts` — `Compactor`: сводка старой истории при заполнении окна
  - `loop.ts` — `Agent`; `AgentOptions.system` — строка или функция от id сессии (пересобирается на каждый запрос)
- `packages/client` — `@luna/client`: `LunaClient` (REST + SSE протокола v1 поверх `fetch`, без `node:*`), `ServerError`; `createSession(workdir, {provider, model, yolo})`
- `apps/luna` — CLI (`luna run`: доверие к папке до сервера и до чтения проектного конфига, проверка конфига и ключа, затем `ensureRunning` → `LunaClient`: новая сессия, `send`, подтверждения через `decide`, Ctrl+C → `cancel`; `--no-server` — прежний ход в процессе с `rejectAll`, undo и gc); `src/ui/approve.ts` — текстовый диалог подтверждения (`describeAction`, `promptDecision`, порт `luna/ui/approve.py`);
  - `src/server/` — локальный сервер (порт `luna/server/*`): `app.ts` (`createApp`, bearer-auth, `onDone`, `shutdown`), `auth.ts` (`server.json` 0600), `run.ts` (`ensureRunning` под `server.lock`, `stopServer`, `luna serve`), `runtime.ts` (`SessionRuntime`: бандл агента, состояние, журнал /undo и его gc при загрузке, yolo сессии; LRU `RuntimeRegistry`), `sessions.ts`, `turns.ts` (ход через `AgentManager`, SSE, `/approve`, `/cancel`, `/events`, история), `credentials.ts`, `state.ts`, `trust.ts`; `src/agent.ts` — `buildAgent` (перенос `build_agent`: политика, инструменты, хуки, песочница, компакция, роли; `AgentBundle.close()` закрывает песочницу); `src/prompts.ts` — `LUNA_SYSTEM_PROMPT` дословно; `src/turn/*` — pipeline хода (`engine.ts`: `prepareTurn`, `beforeTurn`, `makeHooks`; format / diagnose / verify, git-состояние); `src/config/*` — слоистый конфиг (`config.ts`), ключи (`credentials.ts`), провайдеры приложения (`providers.ts`: `buildProvider`, `mergeProviders`, `keyHint`), роли, запись `config.toml` без потери комментариев
- `scripts/` — `gen-schema.ts`, `ci/smoke-untrusted.sh`, `python/` (экспорт эталонных данных из Python-версии)

## Соглашения

- Модели и пресеты провайдеров — только в `registry.ts` / `models.toml`, никогда в логике агента.
- Ключ API не попадает в ошибки, логи и `process.env` дочерних процессов; реальные `~/.config/luna/*` тесты не читают (`XDG_CONFIG_HOME` во временный каталог).
- Тесты CLI не спрашивают терминал: `CliDeps.isTty` / `CliDeps.ask`; папку заранее доверяют через `ProjectIndex` во временном `LUNA_DB`. `luna run` в тестах идёт через настоящий сервер в том же процессе (`CliDeps.connect`, порт 0, `FakeProvider` из `deps.makeProvider`), серверы закрываются в `afterEach`; путь в процессе — явным `--no-server`.
- Дочерние процессы только через `packages/core/src/platform/process.ts`.
- Тесты не ходят в сеть: `FakeProvider` и подменённый `fetch`.
- Каждый `switch` по событиям заканчивается `assertNever`.
- Пути агента — только через `Workspace` (типы `AbsPath`/`RelPath`); `\` в них — разделитель на любой ОС.
- `packages/protocol/test/fixtures/python-wire.json` генерируется Python-экспортёром и исключён из biome.
