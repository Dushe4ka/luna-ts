# Фаза 4b: slash-команды, подкоманды CLI, цены моделей, долги инфраструктуры — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** одна реализация slash-команд, общая для сервера (`POST /sessions/{id}/command`, `GET /commands`) и будущих клиентов (TUI фазы 5). В неё входят:
- команды сессии — `/undo`, `/redo`, `/rewind`, `/compact`, `/model`, `/provider`, `/plan`, `/export`, `/fork`, `/btw`, `/steer` и остальные;
- пользовательские команды из `.luna/commands/*.md`.

Кроме того, фаза добавляет:
- подкоманды CLI `luna config`, `luna sessions`, `luna skills`, `luna init`, `luna doctor`;
- `luna models update` — цены моделей из каталога OpenRouter;
- закрытие долгов инфраструктуры, отложенных в фазах 2–4a.

**Architecture:**
- Порт `luna/commands/*` (`base.py`, `registry.py`, `builtin.py`) и `luna/repl/usercmd.py` в `apps/luna/src/commands/`.
- Команда — чистая функция над `CommandEnv`. Это интерфейс, который реализует сервер (`SessionRuntime` + `AgentManager`), а позже и TUI.
- Результат — `CommandResult` с эффектами `need_key`, `picker`, `reload`, `prompt`, сериализуемый в JSON протокола.
- Подкоманды CLI — порт `luna/cli.py` (`config`, `sessions`, `skills`, `init`) и `luna/doctor.py`, с подключением в `apps/luna/src/cli.ts`.
- Цены моделей: один GET к OpenRouter без ключа, кэш в `~/.config/luna/models-cache.json` и слой каталога `models/catalog.ts` с приоритетом `[model.pricing]` → кэш → встроенный `models.toml`.

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, zod 4.6.7, Hono 4.13.19, smol-toml 1.9.1, yaml 2.8.1.

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` — раздел «Фаза 4»: команды (`luna/commands` — одна реализация для REPL и сервера), CLI-подкоманды и цены OpenRouter. Это вторая половина фазы 4. В 4a уже сделаны сессия, сервер, клиент и `luna run` через сервер.

Поведенческая спецификация — Python-версия `~/Desktop/MyProjects/Обучение/Luna_pi` (`PY/…`, только чтение).

## Global Constraints

- **Окружение.**
  - Рабочий каталог `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-4b-commands`.
  - Перед командами bun — `PATH="$HOME/.bun/bin:$PATH"`.
  - TS strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`.
  - `bun run check` зелёный после каждой задачи; CI на ubuntu/macos/windows зелёный перед слиянием.
- **Паритет с Python.** Перенос 1:1. Совпадать дословно с Python должны:
  - тексты команд (help, уведомления, ошибки);
  - коды HTTP и `error.code`;
  - формат `CommandResult`.
  
  Протокол меняется только аддитивно, вместе с `docs/protocol.md` и zod-схемами `@luna/protocol`.
- **Безопасность фаз 3–4a сохраняется:**
  - процессы — только через `platform/process.ts`, всегда с явным `env` без секретов;
  - git никогда не идёт против конфига пользовательского репозитория;
  - доверие к папке проверяется до проектного конфига;
  - запись в проект — только безопасным писателем ссылок;
  - чтение ограничено;
  - ключи никогда не попадают в логи, argv и ответы;
  - loopback не идёт через прокси.
- **Пользовательские команды.** `.luna/commands/*.md` с `` !`cmd` `` запускают shell. Это возможно только в доверенной папке, через `runCommand` с `scrubEnv`, таймаутом и ограничением вывода.
- **Тесты.**
  - Не ходят в сеть. Единственное исключение — `127.0.0.1` своих тестовых серверов. OpenRouter подменяется поддельным `fetch`.
  - Временные `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `LUNA_DB`.
  - `FakeProvider`.
  - Порождённые серверы останавливаются.
  - Windows: канонические временные пути (`realpathSync.native`). Очистка — в `try/finally` с `maxRetries` и только после закрытия всех дескрипторов: так сделано в 4a.
- **Код.** `LunaError`; `assertNever`; зависимости точных версий; Python-хелперы — из `@luna/protocol`/`pystr.ts`.

## Review Focus

1. **Команда во время хода.** Команды типа `read` (`/usage`, `/diff`, `/context`, `/tools`) разрешены посреди хода. `mutate` (`/undo`, `/compact`, `/model`…) получают 409 `session_busy`. `ui` получают 400 `client_command`. Вредная последовательность «`/undo` во время фоновой задачи субагента» отклоняется текстом Python. Тесты: задачи 1, 2.
2. **`/undo` и `/rewind`.** Они не трогают чужое: правки пользователя пропускаются, а файлы называются в заметке. История скрывает откатанные ходы, `/redo` возвращает. Записи `rewound`/`restored` пишутся ровно один раз. Тесты: задача 2.
3. **`/provider` с ключом.** Ключ никогда не идёт строкой команды. Эффект `need_key` заставляет клиента спросить ключ скрыто и отправить его в `POST /credentials`. Затем переключение работает без утечки ключа — это отложенный тест 4a `key_then_switch_never_leaks`. Тесты: задача 3.
4. **Пользовательская команда из чужой папки и `` !`cmd` ``.**
   - В недоверенной папке команды не грузятся.
   - Подстановка аргументов не даёт shell-инъекции: аргумент не исполняется.
   - У команды есть таймаут, вывод ограничен, секретов нет.
   
   Тесты: задача 1.
5. **Цены моделей.**
   - Повреждённый или огромный ответ OpenRouter, ответ без цены или с отрицательной ценой не ломают каталог: в этих случаях используется встроенный.
   - Кэш старше месяца помечается в строке стоимости.
   - `luna models update` не вызывается сам при каждом запуске.
   - Ключ никуда не отправляется.
   
   Тесты: задача 6.

---

## Карта файлов

| Файл | Ответственность | Задача |
|---|---|---|
| `apps/luna/src/commands/{base,registry,usercmd}.ts` | `CommandResult`, `CommandEnv`, виды команд, реестр, диспетчер, `/help`, пользовательские команды | 1 |
| `apps/luna/src/server/commands.ts` | `GET /commands`, `POST /sessions/{id}/command` (замена заглушек 4a), `ServerEnv` | 1 |
| `apps/luna/src/commands/session.ts` | `/usage /compact /diff /undo /redo /rewind /export /btw /steer /fork /add /drop /context /verify /diagnose /init /plan /tools /reload /commands` | 2 |
| `apps/luna/src/commands/model.ts` | `/model`, `/provider` (picker, `need_key`, запоминание выбора), `SessionRuntime.switch*` | 3 |
| `apps/luna/src/cli/{config,sessions,skills,init}.ts`, `apps/luna/src/extensions/registry.ts` (+ `registry.toml`) | подкоманды `luna config/sessions/skills/init`, курируемый реестр скилов | 4 |
| `apps/luna/src/doctor.ts` | `luna doctor` | 5 |
| `packages/core/src/models/pricing-cache.ts`, `apps/luna/src/cli/models.ts` | `luna models update`, кэш цен, слой каталога, пометка устаревания | 6 |
| `packages/core/src/platform/filelock.ts`, `packages/core/src/store/projects.ts`, `apps/luna/src/agent.ts`, `packages/core/src/loop.ts` и др. | долги: lock, RateGate, кэш промпта/контекста на шаг, асинхронный/кэшированный индекс доверия, таймаут неотвеченных подтверждений, общие fs-хелперы, `make_title` в `luna run` | 7 |
| `README.md`, `AGENTS.md`, `docs/protocol.md` | документация | 8 |

---

### Task 1: Каркас команд, пользовательские команды, маршруты сервера

**Files:** Create `apps/luna/src/commands/{base,registry,usercmd}.ts`, `apps/luna/src/server/commands.ts`, `apps/luna/test/commands-registry.test.ts`, `apps/luna/test/usercmd.test.ts`, `apps/luna/test/server-commands.test.ts`; Modify `apps/luna/src/server/turns.ts` (убрать заглушки `/commands` и `/command`), `apps/luna/src/server/app.ts`, `packages/protocol` (zod-схема `CommandResult`, если её нет).

**Behaviour spec:**
- `PY/luna/commands/{base,registry,__init__}.py` и `PY/luna/repl/usercmd.py` — 1:1.
- `PY/luna/server/commands.py`: `_ServerEnv`, `_env_for`, `post_command`, `get_commands`. В Python `read` разрешён посреди хода, `ui` даёт 400 `client_command`, `mutate` — 409.
- Тесты — **все** из `PY/tests/test_command_registry.py` (18), `test_usercmd.py`, `test_server_commands.py` (15). Плюс тесты, которые 4a отложил в 4b:
  - эталонный клиент с `run_command`/`commands()`;
  - строки trust для `/command`/`/commands`.

**Interfaces — Produces:**
- `type CommandKind = "read" | "mutate" | "prompt" | "ui"`;
- `interface CommandResult` — поля и `to_json` как в Python (`notices`, `effects`, `prompt`…; список сверить по `base.py`);
- `interface CommandEnv` — то, что нужно командам; методы как Python `CommandContext` и `_ServerEnv`;
- `register(name, help, kind, opts)` и `dispatch(env, line): Promise<CommandResult>`, включая неизвестную команду с текстом `неизвестная команда <name> — /help`;
- `listCommands(env)` для `/commands`;
- `loadUserCommands(workdir, env)` и `expandUserCommand(cmd, arg, workdir)`. Правила:
  - пользовательские команды грузятся только в доверенной папке;
  - `` !`cmd` `` выполняется через `runCommand` с `scrubEnv`, таймаутом и ограничением вывода;
  - аргумент `$ARGUMENTS` подставляется как текст и никогда не исполняется.

  Тест на инъекцию: аргумент `` `touch x` `` или `$(touch x)` не создаёт файл.

- [ ] Тесты → реализация → `bun run check` → commit `feat(commands): command framework, user commands, server command routes`.

---

### Task 2: Команды сессии

**Files:** Create `apps/luna/src/commands/session.ts`, `apps/luna/test/commands-session.test.ts`; Modify `apps/luna/src/server/runtime.ts` (если команде нужно новое из runtime).

**Behaviour spec:**
- `PY/luna/commands/builtin.py` — все команды, кроме `/model`, `/provider`, `/theme`, `/subagents` и `/agents`. `/theme` переносится в фазу 5 вместе с темами, `/subagents` и `/agents` — в фазу 6.
- Тесты — из `PY/tests/test_commands.py`, все, что относятся к этим командам. Список имён — в отчёте, неперенесённые — с причиной. Плюс `PY/tests/test_session_reload.py` (11) для `/reload`.

**Requirements:**
- **`/undo`, `/redo`, `/rewind`.**
  - Используют `Session.undo/redo/rewind` из 4a.
  - Если идёт фоновая задача субагента, выполнение отказывается с текстом Python.
  - `/rewind N` проверяет N.
- **`/export`.** Форматы `md`, `html`, `json`, путь и `--force` — как Python `_parse_export`. Файл пишется безопасным писателем внутри проекта; путь вне проекта даёт отказ.
- **`/btw`.** Работает через `Agent.sideQuestion`.
- **`/steer`.** Работает через `Session.queue`.
- **`/fork`.** Работает через `Session.fork`. Для ветки открывается свой журнал undo — пометка ревью 4a.
- **`/add`, `/drop`, `/context`.** Работают через `PinnedFiles` и только с путями внутри проекта.
- **`/verify`, `/diagnose`.** Запускают pipeline 3b.
- **`/init`.** Порт `initgen`: эффект `prompt`.
- **`/plan`.** Переключает режим плана. На сервере — через `SessionRuntime.setPlan`.
- **`/compact [focus]`.** Работает через `Compactor.compact`.
- **`/usage`, `/tools`, `/commands`, `/reload`.** Портируются как в Python.

- [ ] Тесты → реализация → `bun run check` → commit `feat(commands): session commands`.

---

### Task 3: `/model` и `/provider`

**Files:** Create `apps/luna/src/commands/model.ts`, `apps/luna/test/commands-model.test.ts`; Modify `apps/luna/src/server/runtime.ts` (`switchModel`/`switchProvider`/`switch`, если не все есть), `apps/luna/src/config/config.ts` (запоминание выбора).

**Behaviour spec:**
- `PY/luna/commands/builtin.py`: `/model`, `/provider` и хелперы перед ними (`_models_by_provider`, строки picker, `_remember`, `_need_key`, `_host`).
- Тесты из `test_commands.py` про `/model` и `/provider`.
- Отложенный тест 4a `key_then_switch_never_leaks` (`PY/tests/test_server_credentials.py`).

**Requirements:**
- **`/model` без аргумента.** Даёт эффект `picker`: строка-заголовок на каждого провайдера, затем `"<provider> <model>"`. Порядок как в Python: сначала провайдер сессии.
- **`/provider <key>` без ключа.** Даёт эффект `need_key`. Ключ никогда не передаётся аргументом команды.
- **Выбор запоминается в `config.toml`.** Запись — через `toml-patch` фазы 2 и только в пользовательский конфиг. Если записать не удалось, выводится уведомление, команда при этом не падает.
- **После переключения** runtime пересобирается, `luna run` и `/state` показывают новую модель.

- [ ] Тесты → реализация → `bun run check` → commit `feat(commands): /model and /provider with picker and need_key`.

---

### Task 4: Подкоманды `luna config`, `luna sessions`, `luna skills`, `luna init`

**Files:** Create `apps/luna/src/cli/{config,sessions,skills,init}.ts`, `apps/luna/src/extensions/registry.ts` (+ `registry.toml` — порт данных), tests `apps/luna/test/cli-*.test.ts`; Modify `apps/luna/src/cli.ts` (маршрутизация argv).

**Behaviour spec:**
- **Подкоманды CLI.** Порт `PY/luna/cli.py`:
  - `config`: `path`, `show`, `set`, `set-key`, `unset-key`. Ключ в `set-key` читается скрыто из TTY или stdin и никогда не берётся из argv.
  - `sessions`: `list`, `rm`, `prune`.
  - `skills`: `list`, `add`, `remove`. `add` по имени из курируемого реестра идёт через `install` ядра 3b; `add` по пути или git — тоже.
  - `init`.
- **Реестр.** `PY/luna/extensions/registry.py` + `registry.toml` — только скилы. MCP-часть реестра переходит в фазу 6.
- **Тесты.** Из `PY/tests/test_cli.py` — все тесты этих подкоманд, плюс `test_registry.py` (скилы), `test_skills.py`, `test_initgen.py`. Подкоманды `mcp` и `agents` — фаза 6.

**Requirements:**
- **Тексты и коды выхода** — как в Python.
- **`config show`** не печатает ключи.
- **`sessions rm`** не удаляет сессию с живым ходом: идёт через сервер, если тот запущен, иначе напрямую в журнал. Решение — в отчёт.

- [ ] Тесты → реализация → `bun run check && bun run build` → commit `feat(cli): config, sessions, skills and init subcommands`.

---

### Task 5: `luna doctor`

**Files:** Create `apps/luna/src/doctor.ts`, `apps/luna/test/doctor.test.ts`; Modify `apps/luna/src/cli.ts`.

**Behaviour spec:** `PY/luna/doctor.py` — только часть `doctor`. Тесты — `PY/tests/test_doctor.py` (13), кроме тестов `update`. `luna update` переносится в фазу 8, где появится установщик.

**Requirements.** Проверки адаптированы под TS:
- исполняемый файл и версия (вместо Python);
- Git Bash на Windows (`findShell`);
- `PATH`;
- доступность каталогов конфига и состояния;
- сервер (`ensureRunning` не запускается; читаем `server.json` и `/health`);
- наличие ключа для выбранного провайдера, без печати самого ключа.

Тексты на русском, как в Python. Каждое расхождение с Python — в отчёт.

- [ ] Тесты → реализация → `bun run check` → commit `feat(cli): luna doctor`.

---

### Task 6: Цены моделей из OpenRouter — `luna models update`

**Files:** Create `packages/core/src/models/pricing-cache.ts`, `apps/luna/src/cli/models.ts`, tests `packages/core/test/pricing-cache.test.ts`, `apps/luna/test/cli-models.test.ts`; Modify `packages/core/src/models/catalog.ts` (слой кэша), `apps/luna/src/cli.ts`, строка стоимости в `luna run`.

**Spec (раздел «Фаза 4»).** `luna models update` выполняет один GET `https://openrouter.ai/api/v1/models` без ключа и сохраняет результат в `~/.config/luna/models-cache.json` с датой. Приоритет цен: `[model.pricing]` → кэш → встроенный `models.toml`. Если кэш старше месяца, строка стоимости помечается как возможно устаревшая. Обновление не запускается само при каждом старте.

**Requirements:**
- **Сопоставление id.** Модель OpenRouter `provider/model` сопоставляется с id каталога Luna. Правило и неоднозначные случаи — в отчёт.
- **Преобразование цены.** Цена за токен переводится в цену за миллион, как в `models.toml`.
- **Проверка ответа.**
  - zod-схема ответа, размер ответа ограничен (например, 20 МБ);
  - нечисловые, отрицательные и отсутствующие цены пропускаются;
  - повреждённый ответ не трогает старый кэш, а команда сообщает ошибку.
- **Запись кэша.** Атомарная, права 0600 не обязательны (в кэше нет секретов), но писатель — общий `writeAtomic`.
- **Сеть.**
  - Запрос идёт через `fetch` с таймаутом. Прокси используется, если задан: это внешний адрес.
  - В тестах — только поддельный `fetch`, сети нет.
- **Влияние на ход.** Строка стоимости в `luna run` показывает пометку устаревания (текст — в отчёт).

- [ ] Тесты → реализация → `bun run check` → commit `feat(models): prices from the OpenRouter catalog with a local cache`.

---

### Task 7: Долги инфраструктуры

**Files:** по пунктам; отдельные коммиты.

1. **Межпроцессный lock** (`packages/core/src/platform/filelock.ts`; отложено с фазы 2).
   - Гонка перехвата устаревшего lock: два процесса одновременно «забирают» один и тот же устаревший lock. Нужен атомарный захват: `rename` своего временного файла поверх или `link` + проверка владельца.
   - Грубый mtime: вместо mtime использовать время, записанное внутри файла.
   - Тесты — несколько процессов одновременно.
2. **RateGate в `buildAgent`** (отложено с фазы 2). Провайдеры получают общий для процесса `RateGate`/`GatedProvider`. Субагенты фазы 6 будут делить его же.
3. **Кэш промпта и контекста на шаг** (отложено из 3b/4a). Системный промпт и `buildContext` считаются один раз за шаг, а не дважды (компакция и запрос). AGENTS.md, память и скилы перечитываются один раз за ход. Изменения между ходами видны (тест на `remember` из 3b остаётся зелёным).
4. **Индекс доверия на сервере.** Убрать write-lock на каждый запрос: соединение `ProjectIndex` переиспользуется, чтение не берёт `BEGIN IMMEDIATE`. Свежесть доверия сохраняется — тест: доверие, выданное другим процессом, видно сразу.
5. **Неотвеченное подтверждение.** Фоновый запуск, который ждёт подтверждения без подписчиков дольше N минут (константа как в Python, если есть; иначе 30 минут), отменяется с уведомлением. Слот `AgentManager` освобождается. Тест.
6. **Общие fs-хелперы.** `isWithin`, `isDir`, `isFile` — одна реализация в `packages/core/src/util/fsx.ts`, без копий в `undo`, `skills`, `gitinfo`, `context`, `fmt`.
7. **`make_title` в `luna run`.** Заголовок сессии формируется как в Python, через `prepareTurn().titleLine`.

- [ ] По пункту: тест → правка → `bun run check` → commit `fix(...)`/`refactor(...)` на пункт.

---

### Task 8: Документация и сквозная проверка

**Files:** Modify `README.md`, `AGENTS.md`, `docs/protocol.md`; Create `apps/luna/test/commands-e2e.test.ts`.

**Requirements:**
- **README.**
  - Список slash-команд с описанием.
  - Пользовательские команды `.luna/commands/*.md`: формат, `` !`cmd` ``, безопасность.
  - Подкоманды CLI и `luna models update`.
- **`docs/protocol.md`.** Описать `CommandResult` и эффекты (`need_key`, `picker`, `reload`, `prompt`), правила `read`/`mutate`/`ui` посреди хода.
- **Сквозной тест через `LunaClient`.** Сценарий: `runCommand("/plan")` → ход с попыткой записи отклонён → `/undo` после мутирующего хода → `/export md` → `/provider` с `need_key` → `setKey` → переключение.

- [ ] → `bun run check && bun run build && bun run smoke` → commit `docs: commands, CLI subcommands, model prices`.

---

## Приёмка фазы 4b

1. `bun run check` зелёный; CI зелёный на ubuntu, macos и windows.
2. Все перечисленные Python-тесты перенесены. Тесты, не перенесённые с явной причиной, перечислены в отчётах. Тексты и коды совпадают с Python.
3. Сквозной тест задачи 8 зелёный.
4. Механическая сверка: каждый файл из «Карты файлов» существует, каждое имя из «Produces» экспортируется.

## Отложено

- **Фаза 5:** `/theme` и темы, интерактивные пикеры (TUI).
- **Фаза 6:**
  - `/agents`, `/subagents`, `luna mcp`, `luna agents`;
  - MCP-часть реестра;
  - инструменты `task`, `task_status`, `task_cancel`;
  - уведомления автопрофилей.
- **Фаза 8:** `luna update`.
