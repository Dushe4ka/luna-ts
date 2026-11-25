# Luna (TypeScript)

Перенос CLI-агента для кода [Luna](../Luna_pi) с Python на Bun + TypeScript.
Сейчас готова **фаза 1 (фундамент)**: протокол, ядро (цикл агента, инструменты,
журнал событий, провайдер OpenAI-совместимого chat API) и одна команда `luna run`.
План и спецификация: `docs/superpowers/`.

## Установка и сборка

Нужен [Bun](https://bun.sh) 1.4.2.

    bun install
    bun run check    # tsc + biome + тесты
    bun run build    # бинарник dist/luna

## Использование

    luna run [--json] [--provider deepseek|openai|openrouter|ollama] [--model M] [--yes] "запрос"
    luna --version

- `--provider` — пресет провайдера (по умолчанию `deepseek`), `--model` — модель
  вместо модели пресета.
- `--yes` — выполнять изменяющие инструменты без подтверждения; без него
  разрешены только инструменты чтения.
- `--json` — печатать события хода построчно в JSON (протокол v1, `docs/protocol.md`).

### API-ключ

Сначала берётся переменная окружения пресета (`DEEPSEEK_API_KEY`,
`OPENAI_API_KEY`, `OPENROUTER_API_KEY`; для `ollama` ключ не нужен), затем
секция `[провайдер]` с `api_key` в `credentials.toml` каталога настроек:

    [deepseek]
    api_key = "..."

Каталог настроек: `$XDG_CONFIG_HOME/luna` → `%APPDATA%\luna` → `~/.config/luna`.

### Журнал сессий

События хода пишутся в SQLite-файл `luna.db` в том же каталоге; путь можно
переопределить переменной `LUNA_DB`.

### Коды выхода

- `0` — успех;
- `1` — ошибка хода или нет ключа/некорректный `credentials.toml`;
- `2` — неверное использование (аргументы, неизвестный провайдер, пустой запрос).

## Структура

- `packages/protocol` — zod-схемы сообщений и событий хода, JSON Schema (`schema/`)
- `packages/core` — ядро: пути и процессы, журнал, инструменты, провайдеры, цикл агента
- `apps/luna` — CLI (`luna run`)

## Статус

Фаза 1. Остальное (REPL/TUI, сервер, субагенты, MCP, режим команды) — следующие
фазы. Проверка на Windows ожидает CI.
