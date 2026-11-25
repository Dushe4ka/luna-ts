# Luna (TypeScript)

Перенос CLI-агента для кода [Luna](../Luna_pi) с Python на Bun + TypeScript.
Сейчас готова **фаза 2 (провайдеры)**: протокол, ядро (цикл агента, инструменты,
журнал событий), 16 пресетов провайдеров, слоистый конфиг и одна команда `luna run`.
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
- `--yes` — выполнять изменяющие инструменты без подтверждения; без него
  разрешены только инструменты чтения.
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

### Журнал сессий

События хода пишутся в SQLite-файл `luna.db` в том же каталоге; путь можно
переопределить переменной `LUNA_DB`.

### Коды выхода

- `0` — успех;
- `1` — ошибка хода, конфига, нет ключа или некорректный `credentials.toml`;
- `2` — неверное использование (аргументы, неизвестный провайдер, пустой запрос);
- `130` — ход отменён (Ctrl+C).

## Структура

- `packages/protocol` — zod-схемы сообщений и событий хода, JSON Schema (`schema/` в корне репозитория)
- `packages/core` — ядро: пути и процессы, журнал, инструменты, провайдеры, цикл агента
- `apps/luna` — CLI (`luna run`)

## Статус

Фазы 1–2. Остальное (REPL/TUI, сервер, субагенты, MCP, режим команды) — следующие
фазы. Проверка на Windows ожидает CI.
