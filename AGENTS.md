# AGENTS.md

Luna — CLI-агент для кода на TypeScript (Bun). Перенос Python-версии
`Luna_pi` по спецификации `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`.

## Команды

- Установка: `bun install`
- Всё сразу: `bun run check` (tsc + biome + тесты)
- Тесты: `bun test`; один файл: `bun test packages/core/test/workspace.test.ts`
- Сборка бинарника: `bun run build` → `dist/luna` (флаги `--no-compile-autoload-*` обязательны: `.env`/`bunfig.toml` из cwd не должны грузиться до проверки доверия; страж — `apps/luna/test/build.test.ts`)
- Смоук недоверенной папки: `bun run smoke` (`scripts/ci/smoke-untrusted.sh`, в CI на ubuntu/macos). `bun apps/luna/src/cli.ts` грузит `.env`/`bunfig.toml` — не в недоверенных папках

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
- `apps/luna` — CLI (`luna run`: доверие к папке до чтения проектного конфига, правила, yolo, undo, `@`-вложения, pipeline); `src/agent.ts` — `buildAgent` (перенос `build_agent`: политика, инструменты, хуки, песочница, компакция, роли; `AgentBundle.close()` закрывает песочницу); `src/prompts.ts` — `LUNA_SYSTEM_PROMPT` дословно; `src/turn/*` — pipeline хода (`engine.ts`: `prepareTurn`, `beforeTurn`, `makeHooks`; format / diagnose / verify, git-состояние); `src/config/*` — слоистый конфиг (`config.ts`), ключи (`credentials.ts`), провайдеры приложения (`providers.ts`: `buildProvider`, `mergeProviders`, `keyHint`), роли, запись `config.toml` без потери комментариев
- `scripts/` — `gen-schema.ts`, `ci/smoke-untrusted.sh`, `python/` (экспорт эталонных данных из Python-версии)

## Соглашения

- Модели и пресеты провайдеров — только в `registry.ts` / `models.toml`, никогда в логике агента.
- Ключ API не попадает в ошибки, логи и `process.env` дочерних процессов; реальные `~/.config/luna/*` тесты не читают (`XDG_CONFIG_HOME` во временный каталог).
- Тесты CLI не спрашивают терминал: `CliDeps.isTty` / `CliDeps.ask`; папку заранее доверяют через `ProjectIndex` во временном `LUNA_DB`.
- Дочерние процессы только через `packages/core/src/platform/process.ts`.
- Тесты не ходят в сеть: `FakeProvider` и подменённый `fetch`.
- Каждый `switch` по событиям заканчивается `assertNever`.
- Пути агента — только через `Workspace` (типы `AbsPath`/`RelPath`); `\` в них — разделитель на любой ОС.
- `packages/protocol/test/fixtures/python-wire.json` генерируется Python-экспортёром и исключён из biome.
