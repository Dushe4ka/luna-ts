# Luna (TypeScript)

Перенос CLI-агента для кода [Luna](../Luna_pi) с Python на Bun + TypeScript.
Сейчас готова **фаза 3b (контекст)**: протокол, ядро (цикл агента, инструменты,
журнал событий), 16 пресетов провайдеров, слоистый конфиг, правила доступа, доверие
к папке, журнал /undo, песочница, хуки, память, скилы, компакция, format/diagnose/verify
и одна команда `luna run` на полном агенте Luna.
План и спецификация: `docs/superpowers/`.

## Установка и сборка

Нужен [Bun](https://bun.sh) 1.4.2.

    bun install
    bun run check    # tsc + biome + тесты
    bun run build    # бинарник dist/luna

## Использование

    luna run [--json] [--provider NAME] [--model M] [--yes] "запрос"
    luna --version

- `--provider` — один из 16 пресетов (таблица ниже) или свой `[provider.custom.*]`.
  По умолчанию берётся из конфига (`[model] provider`, `LUNA_PROVIDER`), иначе `anthropic`.
- `--model` — модель вместо `[model] name` / `LUNA_MODEL` / модели пресета.
- `--yes` — режим yolo (как `[agent] yolo = true` / `LUNA_YOLO=1`): изменяющие
  инструменты выполняются без подтверждения, но правила `deny` и `ask` всё равно
  действуют. Без него всё, что требует подтверждения, отклоняется с подсказкой
  `<tool> needs approval; rerun with --yes to allow changes` (интерактивные
  подтверждения появятся в REPL/TUI).
- `--json` — печатать события хода построчно в JSON (протокол v1, `docs/protocol.md`).
- После хода (без `--json`) в stderr печатается строка
  `· <модель> · <in> in / <out> out · $<стоимость>` (стоимость — если цена модели известна).

## Провайдеры

| Пресет        | API                | Переменная ключа       | Модель по умолчанию                           |
| ------------- | ------------------ | ---------------------- | --------------------------------------------- |
| `anthropic`   | Anthropic Messages | `ANTHROPIC_API_KEY`    | `claude-sonnet-5`                             |
| `deepseek`    | OpenAI chat        | `DEEPSEEK_API_KEY`     | `deepseek-flash`                              |
| `openai`      | OpenAI Responses   | `OPENAI_API_KEY`       | `gpt-6-astra`                                 |
| `google`      | Gemini             | `GOOGLE_API_KEY`       | `gemini-3.1-pro-preview`                      |
| `ollama`      | OpenAI chat        | не нужен               | `qwen3-coder`                                 |
| `openai_chat` | OpenAI chat        | `OPENAI_API_KEY`       | `gpt-6.1-sol`                                 |
| `gigachat`    | GigaChat           | `GIGACHAT_CREDENTIALS` | `GigaChat-2-Max`                              |
| `yandex`      | OpenAI chat        | `YANDEX_API_KEY`       | `yandexgpt/latest`                            |
| `mistral`     | OpenAI chat        | `MISTRAL_API_KEY`      | `mistral-large-latest`                        |
| `xai`         | OpenAI chat        | `XAI_API_KEY`          | `grok-4.7`                                    |
| `groq`        | OpenAI chat        | `GROQ_API_KEY`         | `openai/gpt-oss-120b`                         |
| `fireworks`   | OpenAI chat        | `FIREWORKS_API_KEY`    | `accounts/fireworks/models/qwen3p5-397b-a17b` |
| `together`    | OpenAI chat        | `TOGETHER_API_KEY`     | `Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8`     |
| `openrouter`  | OpenAI chat        | `OPENROUTER_API_KEY`   | `anthropic/claude-sonnet-5`                   |
| `perplexity`  | OpenAI chat        | `PPLX_API_KEY`         | `sonar`                                       |
| `cerebras`    | OpenAI chat        | `CEREBRAS_API_KEY`     | `gpt-oss-120b`                                |

Ошибка конфига или отсутствие ключа — `error: …` и подсказка, где взять ключ, код 1.

### Конфиг и ключи

Каталог настроек: `$XDG_CONFIG_HOME/luna` → `%APPDATA%\luna` → `~/.config/luna`.
В нём лежат `config.toml` (настройки) и `credentials.toml` (ключи, права 0600).
Слои настроек (выше — главнее): флаги CLI > переменные окружения > `./.luna.toml`
проекта > `config.toml` > значения по умолчанию.

Ключ берётся из переменной окружения провайдера, затем из секции `[провайдер]` с
`api_key` в `credentials.toml`:

    [deepseek]
    api_key = "..."

Проектный `.luna.toml` не может ни перенаправить встроенный провайдер, ни прочитать
переменную окружения: ключ проектного провайдера берётся только из `credentials.toml`
и только для того же `base_url`.

Свой OpenAI-совместимый провайдер:

    [provider.custom.local]
    base_url = "http://localhost:8080/v1"
    env_var = "LOCAL_API_KEY"   # необязательно: без него ключ не нужен
    default_model = "my-model"

Модели по ролям (`[model]`): `fast`, `plan`, `vision`, `summarize`, `strong`.
Значение — имя модели текущего провайдера или `провайдер:модель`.
Цены и окна моделей берутся из встроенного каталога. Запись `[model.pricing]`
в конфиге заменяет цены каталога **целиком** (без подстановки отдельных цен: нет цен —
стоимость неизвестна), а окно контекста, `max_output`, `vision` и `reasoning`, если
их не указать, берутся из встроенной записи этой модели.

### Доверие к папке

Перед первым запуском в папке Luna спрашивает в терминале
`Доверять папке <путь>? Luna сможет читать и менять файлы в ней. [y/N]`
(`y`/`yes`/`д`/`да` — да; остальное, Ctrl+C и EOF — нет, код 1). Ответ хранится в
`luna.db` (таблица `luna_projects`, ключ — реальный путь папки). Без терминала
недоверенная папка — отказ с кодом 1. До доверия проектные `.luna.toml` и
`.luna/permissions.toml` не читаются. После доверия проектный `.luna.toml` читается
полностью, как в Python: в том числе он может включить yolo (`[agent] yolo = true`).

Бинарник `dist/luna` собирается без автозагрузки `.env`, `bunfig.toml`, `tsconfig.json` и
`package.json` из текущей папки: иначе `.env` подменил бы `LUNA_DB`/`LUNA_YOLO`, а
`preload` из `bunfig.toml` выполнил бы код ещё до проверки доверия (смоук —
`bun run smoke`). Режим разработки (`bun apps/luna/src/cli.ts`) их по-прежнему
подхватывает — не запускайте его в недоверенных папках.

### Правила доступа

Правила берутся из секции `[permissions]` пользовательского `config.toml` и из
`.luna/permissions.toml` проекта (списки сливаются):

    [permissions]
    allow = ["execute:git status", "execute:bun test *"]
    ask   = ["write:src/**"]
    deny  = ["fs:.env", "execute:rm *"]

Правило — `<инструмент|группа>:<шаблон fnmatch>`; группы: `write` (`write_file`,
`edit_file`, `delete`) и `fs` (они же + `read_file`, `ls`, `glob`, `grep`), `*` — любой
инструмент. Для файловых инструментов шаблон сверяется с путём относительно проекта, для
`execute` — с командой. `deny` сильнее `ask`, `ask` сильнее `allow`. Битый файл правил —
`error: …`, код 1 (без deny-правил Luna не работает).

`deny` для `execute` — фильтр строки команды по мере сил, а не песочница: команды,
которые запускаются косвенно (`xargs rm`, `sh` с командой из stdin, `find -exec`,
имя команды в переменной), он не видит. Для изоляции — песочница Docker (ниже).

### Откат правок (/undo)

Каждый ход снимается до изменений. Всё состояние отката лежит вне проекта, в каталоге
состояния Luna (`$XDG_STATE_HOME/luna`, на Windows `%LOCALAPPDATA%\luna\state`, иначе
`~/.local/state/luna`): `undo/<хеш пути проекта>/`. В git-репозитории снимки — деревья
в собственном теневом репозитории Luna (`undo/<хеш>/git`, `refs/luna/undo/<сессия>`),
иначе — копии файлов в журнале. Журнал ходов — `undo/<хеш>/sessions/<сессия>/journal.json`.
Git самой Luna никогда не читает `.git` проекта: ни конфиг, ни хуки, ни подмодули, ни
`.git/info/exclude` и глобальные исключения (действуют только `.gitignore` рабочего
дерева); вложенные репозитории снимаются как ссылки на коммит, внутрь undo не заходит.
Снимки и восстановление — байт-в-байт: атрибуты EOL, `ident`, фильтров и
`working-tree-encoding` из `.gitattributes` на них не действуют. Если каталог состояния
оказался внутри проекта (например, проект — это `$HOME`), undo в этом запуске выключен
с предупреждением: задайте `XDG_STATE_HOME` вне проекта.
Перед каждым `luna run` журналы старше 7 дней удаляются, а из оставшихся хранятся
20 последних сессий (вместе с их ref в теневом репозитории). Прежние `.luna/undo/` и
`refs/luna/undo/*` в репозитории проекта больше не используются, их можно удалить вручную.
Команды `/undo` и `/redo` появятся в REPL.

### Агент Luna

`luna run` собирает агента так же, как Python-версия (`build_agent`): системный промпт
Luna, затем окружение (папка, ОС, оболочка, дата), `AGENTS.md` проекта, память и список
скилов. Промпт пересобирается перед каждым запросом модели, так что новая заметка или
скил видны сразу. Инструменты: `ls`, `read_file`, `write_file`, `edit_file`, `delete`,
`glob`, `grep`, `execute`, `write_todos`, `remember`, `skill`, `save_skill`. Через
подтверждение (или `--yes`) идут `write_file`, `edit_file`, `delete`, `execute`,
`remember` и `save_skill`. `@путь` в запросе прикладывает файл (каталог — списком,
картинку — изображением). MCP, субагенты и LSP-навигация — в фазе 6.

### Песочница

Команды `execute` по умолчанию идут на этой машине (`kind = "local"`), в своей группе
процессов; по таймауту и Ctrl+C убивается всё дерево. Docker:

    [sandbox]
    kind = "docker"             # "local" (по умолчанию) или "docker"
    image = "python:3.12-slim"  # образ по умолчанию
    network = "none"            # "none" (по умолчанию) или "bridge"

Один контейнер на запуск (`docker run -d --rm`, проект смонтирован в `/workspace`);
при выходе — в том числе после ошибки, Ctrl+C, SIGTERM и SIGHUP — он удаляется
(`docker rm -f`).

Ни команды `execute`, ни хуки, ни format/diagnose/verify не получают секретных
переменных окружения (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD` и т. п.). Нужные
явно перечисляются:

    [execute]
    pass_env = ["GITHUB_TOKEN"]

В Docker такие переменные передаются по имени (`docker exec -e NAME`): значения в argv
нет. Проектные `[sandbox]`, `[execute]` и `[[hooks]]` читаются только после доверия к
папке.

### Хуки

Командные хуки — таблицы `[[hooks]]` в `config.toml` или `.luna.toml`:

    [[hooks]]
    event = "pre_tool"      # session_start | pre_tool | post_tool | turn_end | pre_compact
    match = "execute"       # fnmatch по имени инструмента; нет — любой
    command = "./scripts/check-command.sh"
    timeout = 60            # секунды, по умолчанию 60

Команда запускается в папке проекта оболочкой (`sh`, на Windows Git Bash); payload —
JSON на stdin, `event` — имя точки:

- `session_start` — `{"event", "session_id", "workdir"}` (первый ход сессии);
- `pre_tool` — `{"event", "session_id", "tool", "args"}` (до вызова, после подтверждения);
- `post_tool` — `{"event", "session_id", "tool", "args", "ok", "output"}` (`output` — первые
  20 000 символов);
- `turn_end` — `{"event", "session_id", "turn_id", "text"}` (ответ без вызовов инструментов);
- `pre_compact` — `{"event", "session_id", "messages"}` (перед сводкой истории).

Код выхода `0` — продолжить: stdout — контекст (для `session_start` дописывается к
сообщению, для `post_tool` — к результату инструмента). `2` — заблокировать: вызов
`pre_tool` не выполняется, `turn_end` возвращает модели stderr (или stdout) как новое
сообщение, `pre_compact` отменяет сводку; текст блокировки — stderr, иначе stdout.
Любой другой код и таймаут — только уведомление в stderr, работа продолжается.

### Память

Заметки проекта — `.luna/memory/*.md`; все файлы оттуда (каждый до 20 000 символов)
попадают в системный промпт. Агент дописывает их инструментом `remember`
(`kind` — `project`, `conventions`, `decisions` или `failures`): раздел
`## <дата> — <тема>` в `.luna/memory/<kind>.md`. `AGENTS.md` в корне проекта тоже
читается в промпт. Ссылки, ведущие за пределы проекта, не читаются.

### Скилы

Скил — каталог с `SKILL.md` (Anthropic Agent Skills: YAML-заголовок `name` и
`description`, ниже — инструкции). Пользовательские — в `<каталог настроек>/skills/`,
проектные — в `.luna/skills/`; проектный скил перекрывает пользовательский с тем же
именем. Список (`- имя: описание`) — в системном промпте; инструкции агент загружает
инструментом `skill`, а удачный многошаговый приём сохраняет `save_skill` (по умолчанию
в проект, `project = false` — к пользователю).

### Компакция

Когда запрос к модели занимает 80 % окна контекста, старая история заменяется сводкой;
последние 4 хода остаются как есть. Сводку пишет модель роли `summarize` (`[model]
summarize`), иначе основная. Неудачная попытка не повторяется, пока история не
вырастет; хук `pre_compact` с кодом 2 откладывает её.

### Format, diagnose, verify

После хода, изменившего файлы (успешный `write_file`, `edit_file`, `delete` или
`execute`), Luna:

1. форматирует изменённые ходом файлы — `[agent] format_command` (по умолчанию
   `"auto"`: `ruff format`, `black -q`, `prettier -w`, `gofmt -w` или `rustfmt` по
   маркерам проекта; `""` — выключено);
2. запускает диагностику — `[agent] diagnose_command` (`"auto"`: `ruff check`,
   `pyright`, `tsc --noEmit --pretty false`, `go vet ./...`, `cargo check`); находки
   приходят модели в начале следующего хода;
3. запускает `[agent] verify_command` (по умолчанию пусто — выключено). Если он упал,
   его вывод (последние 40 строк) один раз отдаётся модели на исправление; провал после
   этой попытки — только уведомление `verify still failing after 1 retry`.

В git-репозитории обрабатываются только файлы, ставшие изменёнными за ход: то, что вы
уже правили, не трогается.

### Журнал сессий

События хода пишутся в SQLite-файл `luna.db` в том же каталоге; путь можно
переопределить переменной `LUNA_DB`.

### Коды выхода

- `0` — успех;
- `1` — ошибка хода, конфига, правил или ролей моделей, нет ключа, некорректный
  `credentials.toml` или папка не доверена;
- `2` — неверное использование (аргументы, неизвестный провайдер, пустой запрос);
- `130` — ход отменён (Ctrl+C, SIGINT); `143` — SIGTERM; `129` — SIGHUP.

## Структура

- `packages/protocol` — zod-схемы сообщений и событий хода, JSON Schema (`schema/` в корне репозитория)
- `packages/core` — ядро: пути и процессы, журнал, инструменты, провайдеры, цикл агента,
  песочница, хуки, контекст, память, скилы, компакция
- `apps/luna` — CLI (`luna run`), сборка агента (`agent.ts`), pipeline хода (`turn/`)

## Статус

Фазы 1–3b. Остальное (REPL/TUI, сервер, субагенты, MCP, режим команды) — следующие
фазы. Проверка на Windows ожидает CI.
