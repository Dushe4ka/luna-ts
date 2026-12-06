# Фаза 6a: MCP, инструменты расширений, веб-поиск — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** агент Luna получает инструменты MCP-серверов из `mcp.json` пользователя и проекта (stdio, streamable HTTP, SSE, OAuth), сам расширяет себя через `manage_mcp` / `manage_skills`, ищет в вебе через `web_search`; появляется `luna mcp list|add|remove|test`. **Бесшовность (решение пользователя 2026-12-06):** добавленный агентом MCP-сервер или скил доступен модели **в том же ходе**, со следующего шага, без `/reload` и без пересборки агента.

**Architecture:**
- Ядро (`packages/core/src/mcp/`): конфиг (`${VAR}`, слияние, редактирование), `McpManager` (параллельное подключение, таймауты, статус, инструменты, закрытие), OAuth (хранилище токенов 0600, одноразовый callback на `127.0.0.1`), свой stdio-транспорт поверх `platform/process.ts`.
- SDK — `@modelcontextprotocol/client` 2.4.0: `Client`, `StreamableHTTPClientTransport`, `SSEClientTransport`, OAuth. Его `StdioClientTransport` **не используется**: процессы запускаются только через `platform/process.ts` (stdin/окно/дерево процессов/Job Objects, явный env).
- Приложение (`apps/luna/src/extensions/`): пути `mcp.json`, MCP-часть реестра, инструменты `manage_mcp` / `manage_skills` / `web_search`, подкоманда `luna mcp`, подключение в `buildAgent`.

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, zod 4.6.7, `@modelcontextprotocol/client` 2.4.0, smol-toml 1.9.1.

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` — раздел «Фаза 6. Расширения» (MCP stdio + streamable HTTP, OAuth, `manage_mcp`, скилы `manage_skills`, реестр, web search). Фаза 6 разбита на 6a (этот план), 6b (субагенты), 6c (ACP + LSP); по решению пользователя 2026-12-05 фаза 6 идёт **до** фазы 5. Приёмка спеки «MCP-сервер из `mcp.json` пользователя работает» относится к этому плану.

Поведенческая спецификация — Python-версия `~/Desktop/MyProjects/Обучение/Luna_pi` (`PY/…`, только чтение).

## Global Constraints

- **Окружение.**
  - Рабочий каталог `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-6a-mcp` от `main` (`ac0811a`).
  - Перед командами bun — `export PATH="$HOME/.bun/bin:$PATH"`.
  - TS strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`.
  - `bun run check` зелёный после каждой задачи; `bun run build` и `bun run smoke` — в задаче 6; CI на ubuntu/macos/windows зелёный перед слиянием.
- **Зависимости.** Точные версии без `^`: `@modelcontextprotocol/client` `2.4.0` (в `packages/core`). Новых зависимостей кроме неё нет; для веб-поиска — только `fetch`.
- **Паритет с Python.** Перенос 1:1: тексты ошибок/предупреждений/результатов инструментов, имена инструментов, формат `mcp.json` (Claude-совместимый `mcpServers`), порядок слияния (пользовательский, затем проектный — проектный побеждает), лимиты (`connect` 30 с, вызов 120 с, закрытие 5 с, имя инструмента ≤ 64, описание ≤ 1024, нетекстовый элемент ≤ 5000 символов).
- **Безопасность фаз 3–4b сохраняется:**
  - процессы — только через `platform/process.ts` (Biome уже запрещает `node:child_process`/`Bun.spawn` в остальных файлах — не ослаблять);
  - окружение stdio-сервера: безопасный базовый список переменных (как `DEFAULT_INHERITED_ENV_VARS` SDK) + `spec.env`; **не** весь `process.env`;
  - проектный `.luna/mcp.json` запускает код — читается только для доверенной папки (`buildAgent` уже вызывается только для неё; `luna mcp` проверяет доверие сам, как `luna skills`);
  - значения, раскрытые из `${VAR}`, заменяются обратно на `${VAR}` в предупреждениях, статусе и ошибках инструментов;
  - токены OAuth — файл 0600 через `restrict`/`O_CREAT` с режимом, имя сервера не выходит из каталога токенов;
  - `fetch` к MCP-серверам и поисковикам: ключевые заголовки не уходят при переадресации на другой origin (урок T3 фазы 4b);
  - ключи (`TAVILY_API_KEY`, `BRAVE_API_KEY`, заголовки из `mcp.json`) не попадают в логи, argv, тексты ошибок.
- **Тесты.**
  - Не ходят в сеть. Исключение — `127.0.0.1` своих тестовых серверов (MCP HTTP/SSE, OAuth, поддельные поисковики).
  - stdio MCP-сервер для тестов — свой скрипт-фикстура на Bun, говорящий JSON-RPC по stdin/stdout (без `@modelcontextprotocol/server`).
  - Временные `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `LUNA_DB`; `FakeProvider`; порождённые процессы и серверы останавливаются в `finally`.
  - Windows: канонические временные пути (`realpathSync.native`), очистка с `maxRetries` после закрытия дескрипторов.
- **Код.** `LunaError`; `assertNever`; мутирующий инструмент обязан иметь `describe`; Python-хелперы — из `@luna/protocol`/`pystr.ts`; общие fs-хелперы — `util/fsx.ts`.

## Review Focus

1. **MCP-сервер не запускается или виснет.** Неверная команда, сервер, который не отвечает на `initialize`, сервер, который падает посреди работы: агент собирается без его инструментов, предупреждение с текстом Python (`MCP server 'x' did not start: …`), процесс сервера убит (нет сирот), остальные серверы работают. Тесты: задачи 2, 4.
2. **Секреты в `mcp.json`.** `${GITHUB_TOKEN}` в `env`/`headers`: значение не видно в предупреждениях, статусе, `/reload`, тексте ошибки вызова; stdio-сервер не получает остальные переменные окружения Luna (`OPENAI_API_KEY` и т. п.). Тесты: задачи 1, 2.
3. **Windows-команды MCP.** `npx`/`uvx` на Windows — это `.cmd`/`.exe` в `PATH`: stdio-сервер с командой `npx` запускается, аргументы с пробелами и кавычками доходят без искажений и без интерпретации `cmd.exe` (`&`, `|`, `^` в аргументе не исполняются). Тест на CI Windows с `.cmd`-фикстурой: задача 1.
4. **OAuth-поток.** Первый вход открывает браузер на `http(s)`-URL (другие схемы — отказ), callback принимает только `127.0.0.1`, повторный запуск берёт токены из файла 0600, отказ авторизации даёт `authorisation denied: …`, зависший вход укладывается в `connect`-таймаут и закрывает слушатель. Тесты: задача 3.
5. **`manage_mcp` / `manage_skills` во время хода.** Требуют подтверждения; после успеха новый MCP-сервер подключён сразу и его инструменты есть в запросе к модели на **следующем шаге того же хода**; удалённый сервер закрыт и его инструменты исчезли со следующего шага; установленный скил виден в системном промпте со следующего шага. `reload_requested` шлётся только как запасной путь, если горячее подключение не удалось. Пересборка агента после хода не перезапускает уже подключённые серверы без нужды. Тесты: задачи 4, 5, 6.

---

## Карта файлов

| Файл | Ответственность | Задача |
|---|---|---|
| `packages/core/src/platform/process.ts` | `spawnPiped` — долгоживущий процесс с pipe stdin/stdout, stderr в ограниченный буфер, `kill()` дерева | 1 |
| `packages/core/src/mcp/stdio.ts` | `ProcessStdioTransport` (`Transport` SDK) поверх `spawnPiped`, безопасное окружение | 1 |
| `packages/core/src/mcp/config.ts` | `expandEnv`, `envRedactions`, `loadMcpConfig`, `addServer`, `removeServer`, `transportOf`, `McpConfigError` | 1 |
| `packages/core/src/mcp/manager.ts` | `McpManager`: start/status/tools/close, маппинг инструментов, редакция | 2 |
| `packages/core/src/mcp/oauth.ts` | `FileTokenStorage`, `callbackListener`, `LunaOAuthProvider`, `openBrowser`, `tokenFile` | 3 |
| `packages/core/src/mcp/index.ts`, `packages/core/src/index.ts` | реэкспорт | 1–3 |
| `apps/luna/src/extensions/mcp.ts` | `mcpFiles`, `loadMcp`, `mcpRedactions`, `addMcpServer`, `removeMcpServer` | 4 |
| `apps/luna/src/extensions/registry.ts` + `registry.toml` | `MCP_REGISTRY`, `knownMcp`, `resolveMcp` | 4 |
| `apps/luna/src/cli/mcp.ts`, `apps/luna/src/cli.ts`, `apps/luna/src/cli/args.ts` | `luna mcp list|add|remove|test` | 4 |
| `apps/luna/src/agent.ts` | `McpManager` в `buildAgent`, закрытие в `AgentBundle.close`, `LiveExtensions` | 4 |
| `packages/core/src/loop.ts` | `Agent.addTools` / `removeTools` / `invalidateSystem` — смена набора инструментов и системного промпта между шагами хода | 4 |
| `apps/luna/src/extensions/tools.ts` | `manageMcp`, `manageSkills`, `EXTENSION_TOOLS`, `EXTENSION_APPROVALS` | 5 |
| `apps/luna/src/extensions/websearch.ts` | `webSearch`: Tavily → Brave → DuckDuckGo HTML | 5 |
| `README.md`, `AGENTS.md`, `docs/protocol.md` (если менялся), спека | документация, e2e | 6 |

---

### Task 1: Процесс с pipe, stdio-транспорт MCP, конфиг `mcp.json`

**Files:** Modify `packages/core/src/platform/process.ts`, `packages/core/package.json` (зависимость `@modelcontextprotocol/client` `2.4.0`), `packages/core/src/index.ts`; Create `packages/core/src/mcp/{stdio,config,index}.ts`, `packages/core/test/mcp-config.test.ts`, `packages/core/test/mcp-stdio.test.ts`, `packages/core/test/fixtures/mcp-echo-server.ts`, `packages/core/test/process-piped.test.ts`.

**Behaviour spec:**
- `PY/packages/luna-core/src/luna_core/mcp.py`: `expand_env`, `_referenced_vars`, `env_redactions` (значения короче 4 символов не редактируются), `_read` (нет файла → `{}`, битый JSON → `MCPConfigError("cannot read <path>: …")`, не-объект `mcpServers` → `{}`), `load_config` (позже — побеждает), `add_server` / `remove_server` (JSON с отступом 2, `ensure_ascii=False`, `\n` в конце; создать каталог), `transport_of` (текст ошибки дословно).
- Тесты — из `PY/packages/luna-core/tests/test_mcp.py`, относящиеся к конфигу и `transport_of`, и `PY/tests/test_mcp_config.py` (5). Неперенесённые — в отчёте с причиной.
- Фикстура `mcp-echo-server.ts` — порт `PY/packages/luna-core/tests/mcp_echo_server.py`: инструменты `echo` (текст), `image` (картинка), `fail` (`isError`), `slow` (спит дольше таймаута), `readonly_echo` (`annotations.readOnlyHint: true`), пагинация `tools/list` (две страницы, `nextCursor`), режим «не отвечать на `initialize`» по аргументу, вывод в stderr. Пишет JSON-RPC построчно в stdout.

**Interfaces — Produces:**
- `process.ts`:
  ```ts
  export interface PipedOptions { cwd: AbsPath; env: Record<string, string | undefined>; maxStderr?: number }
  export interface PipedProcess {
    readonly pid: number;
    readonly stdout: ReadableStream<Uint8Array>;
    write(chunk: string): Promise<void>;   // в stdin
    stderrText(): string;                  // последние maxStderr (по умолчанию 16_000) символов
    readonly exited: Promise<{ exitCode: number | null; signal?: NodeJS.Signals }>;
    kill(): void;                          // дерево процессов (killTree / Job Object), идемпотентно
  }
  export function spawnPiped(argv: readonly string[], opts: PipedOptions): PipedProcess;
  ```
  Сбой запуска (нет команды) → `exited` резолвится с `exitCode: null` и `stderrText()` содержит причину; `spawnPiped` не бросает асинхронно. Окно скрыто, на POSIX — лидер группы, на Windows — в Job Object (как `runArgv`).
- **Windows-резолв команды:** `resolveWindowsCommand(command, env)` ищет по `PATH`×`PATHEXT`; `.exe`/`.com` запускаются напрямую; `.cmd`/`.bat` — через `cmd.exe /d /s /c` с экранированием каждого аргумента по правилам `cmd` (метасимволы `^ & | < > ( ) % !` и кавычки экранируются; алгоритм — как `cross-spawn` `escapeArgument`/`escapeCommand` с двойным экранированием мета-символов для `.cmd`). Тест на Windows: `.cmd`-фикстура печатает свои аргументы; аргументы `a b`, `"q"`, `x&echo PWNED`, `100%` доходят буквально, `PWNED` не появляется отдельной командой. На POSIX тест пропускается.
- `mcp/stdio.ts`:
  ```ts
  export const SAFE_ENV_VARS: readonly string[]; // POSIX: HOME LOGNAME PATH SHELL TERM USER; Windows: APPDATA HOMEDRIVE HOMEPATH LOCALAPPDATA PATH PROCESSOR_ARCHITECTURE SYSTEMDRIVE SYSTEMROOT TEMP USERNAME USERPROFILE PROGRAMFILES
  export function stdioEnv(specEnv: Record<string, string> | undefined, parent: Record<string, string | undefined>): Record<string, string>;
  export class ProcessStdioTransport implements Transport { constructor(spec: { command: string; args?: string[]; env?: Record<string,string>; cwd?: string }, opts: { cwd: AbsPath; parentEnv: Record<string, string | undefined> }); start(); send(msg); close(); onmessage?; onerror?; onclose? }
  ```
  `stdioEnv`: значения родителя, начинающиеся с `()` (функции bash), не передаются — как SDK. Построчный разбор stdout (буфер до 4 MiB на строку, иначе `onerror` и закрытие). `close()` убивает дерево, вызывает `onclose` один раз. Неожиданный выход процесса → `onerror(Error(<stderr tail>))` + `onclose`.
- `mcp/config.ts`: `McpConfigError extends LunaError`; `expandEnv(value, environ)`; `envRedactions(files, environ): Map<string,string>`; `loadMcpConfig(files, environ): Record<string, McpServerSpec>`; `addServer(path, name, spec): string`; `removeServer(path, name): boolean`; `transportOf(name, spec): "stdio" | "http" | "sse"`; `type McpServerSpec = Record<string, unknown>` (проверка полей — в `transportOf`).
  - Чтение файла ограничено (`readBounded`, 1 MiB); запись — атомарно (tmp + rename) через безопасный писатель проекта для проектного файла и обычной атомарной записью для пользовательского.

- [ ] Тесты (конфиг, env, redactions, transportOf, piped-процесс, Windows `.cmd`, транспорт против фикстуры: initialize + `tools/list`) → реализация → `bun run check` → commit `feat(mcp): piped processes, stdio transport, mcp.json config`.

---

### Task 2: `McpManager`

**Files:** Create `packages/core/src/mcp/manager.ts`, `packages/core/test/mcp-manager.test.ts`, `packages/core/test/fixtures/mcp-http-server.ts` (streamable HTTP + SSE поверх `Bun.serve` на `127.0.0.1:0`, тот же набор инструментов, что stdio-фикстура); Modify `packages/core/src/mcp/index.ts`.

**Behaviour spec:**
- `PY/.../mcp.py` `MCPManager`: `start` (все серверы параллельно; ни одного сервера → `[]` без предупреждений), `_connect` (таймаут `connect`, при сбое: статус `failed: <редактированный текст>`, предупреждение `MCP server '<name>' did not start: <текст>` — кавычки как Python `repr` (`'name'`), транспорт закрыт, процесс убит), `_serve` (пагинация `listTools` до конца), `_tool`, `close` (всем закрыться, через `closeTimeout` — принудительно).
- `_tool`: имя `<server>_<tool>` с заменой `[^A-Za-z0-9_-]` на `_`, обрезка до 64; описание `(description || name)[:1024]`; схема `inputSchema ?? {type:"object",properties:{}}`; `mutating = !annotations.readOnlyHint`; результат: `text` (в `isError` — с редакцией), `image` → часть-картинка, прочее → JSON до 5000 символов, пусто + `structuredContent` → JSON, совсем пусто → `(no output)`; `detail` — `<server>.<tool>`; таймаут вызова → `<server>.<tool> timed out after 120s` (число как Python `:g`); исключение → `<server>.<tool> failed: <Тип>: <текст>` с редакцией; отмена хода (`ctx.signal`) прерывает ожидание и шлёт `notifications/cancelled` (SDK `signal` в `callTool`).
- `describe(args)` MCP-инструмента — `<server>.<tool> <argsPreview(args)>`.
- Тесты — оставшиеся из `PY/.../tests/test_mcp.py` (подключение, пагинация, ошибки, таймауты, редакция, закрытие) против stdio- и HTTP-фикстур, плюс: зависший `initialize` → `failed`, процесс убит (проверка `processAlive(pid) === false`); один сломанный сервер не мешает второму; HTTP-сервер отвечает 302 на другой origin → заголовок `Authorization`/из `headers` туда не уходит (второй тестовый сервер фиксирует полученные заголовки).

**Interfaces — Produces:**
```ts
export interface McpManagerOptions {
  onWarn?: (text: string) => void;
  connectTimeoutMs?: number;  // 30_000
  callTimeoutMs?: number;     // 120_000
  closeTimeoutMs?: number;    // 5_000
  tokenDir?: string;          // по умолчанию join(userConfigDir(env), "mcp-tokens")
  openBrowser?: (url: string) => void;
  redactions?: ReadonlyMap<string, string>;
  cwd: AbsPath;               // рабочий каталог stdio-серверов без своего `cwd`
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;       // для тестов; по умолчанию — fetch без межоригинных переадресаций
}
export class McpManager {
  constructor(servers: Record<string, McpServerSpec>, opts: McpManagerOptions);
  start(): Promise<Tool[]>;
  status(): Record<string, string>;   // "connected" | "failed: …"
  readonly tools: readonly Tool[];
  close(): Promise<void>;
}
export function safeFetch(base?: typeof fetch): typeof fetch; // redirect: "manual"; тот же origin — следовать (≤ 5), другой — ошибка без повторной отправки заголовков
```

- [ ] Тесты → реализация → `bun run check` → commit `feat(mcp): MCP manager with redaction, timeouts and clean shutdown`.

---

### Task 3: OAuth для streamable HTTP

**Files:** Create `packages/core/src/mcp/oauth.ts`, `packages/core/test/mcp-oauth.test.ts`, `packages/core/test/fixtures/oauth-server.ts` (поддельный authorization server + защищённый MCP на `127.0.0.1:0`: metadata, dynamic client registration, `authorize` редиректит на `redirect_uri` с `code`/`state`, `token`, refresh); Modify `packages/core/src/mcp/manager.ts` (`spec.oauth` → `authProvider`), `packages/core/src/mcp/index.ts`.

**Behaviour spec:**
- `PY/.../mcp.py`: `FileTokenStorage` (файл 0600, создан сразу с этим режимом, `fchmod` для существующего; битый файл → как пустой), `_callback_listener` (одноразовый, `127.0.0.1:0`, путь `/callback`, тексты ответа дословно: `Luna: authorisation finished, you can close this tab.` / `Luna: authorisation failed.`, `error` → `authorisation denied: <error_description|error>`), `_token_file` (пустое имя, `.`, `..`, `/`, `\` → `MCPConfigError("MCP server name '<name>' cannot name a token file")`), `_oauth` (`client_name: "Luna"`, `grant_types`, `response_types`, `scope` из спеки, `server_url` без хвоста `/mcp`, предупреждение `MCP server '<name>' needs authorisation; opening <url>`).
- Поток SDK v2: `connect` → `UnauthorizedError` → дождаться callback → `transport.finishAuth(params)` → переподключиться новым транспортом. Всё — внутри `connect`-таймаута McpManager; по таймауту слушатель закрыт.
- `openBrowser(url)`: только `http:`/`https:` (иначе отказ без запуска); macOS `open <url>`, Linux `xdg-open <url>`, Windows `rundll32 url.dll,FileProtocolHandler <url>` — через `spawnDetached`, без shell.
- Тесты: первый вход (браузер-заглушка сама «переходит» по URL и шлёт callback) → инструменты доступны, токены в файле 0600 (на POSIX `stat.mode & 0o777 === 0o600`); второй запуск без браузера (токены из файла); отказ (`error=access_denied`) → `failed: authorisation denied: …`; зависший вход → `failed` за короткий тестовый таймаут, порт слушателя закрыт; `javascript:`/`file:` URL не открывается; имя `../x` отклонено.

**Interfaces — Produces:** `FileTokenStorage`, `callbackListener(): Promise<{ redirectUri: string; result: Promise<URLSearchParams>; close(): void }>`, `tokenFile(dir, name): string`, `openBrowser(url): void`, класс `LunaOAuthProvider implements OAuthClientProvider`.

- [ ] Тесты → реализация → `bun run check` → commit `feat(mcp): OAuth for streamable HTTP servers`.

---

### Task 4: MCP в приложении — конфиг, реестр, `buildAgent`, `luna mcp`

**Files:** Create `apps/luna/src/extensions/mcp.ts`, `apps/luna/src/cli/mcp.ts`, `apps/luna/test/extensions-mcp.test.ts`, `apps/luna/test/cli-mcp.test.ts`, `apps/luna/test/agent-mcp.test.ts`; Modify `apps/luna/src/extensions/registry.ts`, `apps/luna/src/extensions/registry.toml`, `apps/luna/src/agent.ts`, `apps/luna/src/cli.ts`, `apps/luna/src/cli/args.ts`, `apps/luna/src/commands/session.ts` (`/tools` показывает MCP-инструменты, если ещё не показывает — сверить с Python).

**Behaviour spec:**
- `PY/luna/extensions/mcp.py` — 1:1: `mcp_files` (пользовательский `<config>/mcp.json`, затем `<workdir>/.luna/mcp.json`), `load_mcp_config` (`McpConfigError` → `LunaConfigError`), `mcp_redactions` (ошибка → пустая карта), `add_server` / `remove_server` (`project` выбирает файл; битый JSON → `LunaConfigError("Invalid JSON in <path>: …")`).
- `PY/luna/extensions/registry.py` — MCP-часть: `MCP_REGISTRY` (все записи дословно), `[mcp.*]` в пользовательском `registry.toml` перекрывает встроенные, `known_mcp`, `resolve_mcp` (неизвестное имя → `LunaConfigError` с текстом Python).
- `PY/luna/core/agent.py`: MCP-менеджер создаётся, только если серверы есть; `on_warn` — тот же, что у агента; инструменты MCP добавляются к инструментам агента; сбой сборки после старта MCP закрывает менеджер; `AgentBundle.close()` закрывает и песочницу, и MCP (обе ошибки не теряются — первая бросается после попытки закрыть второе).
- `PY/luna/cli.py` `_run_mcp` / `_mcp_probe` — 1:1: `list`, `add <name> [--json <spec>] [--project] [-- cmd args…]`, `remove <name> [--project]`, `test <name>` (код 1, если инструментов нет). Тексты вывода дословно. `--project` и `test` с проектным конфигом требуют доверенной папки (как `luna skills --project`, текст из 4b).
- Тесты: `PY/tests/test_mcp_config.py` (оставшиеся), CLI-сценарии из `PY/tests/test_cli*.py` про `mcp` (список имён — в отчёте), плюс: агент в доверенной папке с `.luna/mcp.json` → инструмент `echo_echo` в `agent.tools`; сломанный сервер → предупреждение и агент без него; `bundle.close()` убивает процесс stdio-сервера; `/reload` после изменения `mcp.json` закрывает старый процесс и запускает новый.

**Горячее подключение (решение пользователя 2026-12-06 — отличие от Python, где нужен `/reload`):**
- `packages/core/src/loop.ts`: `Agent.addTools(tools: readonly Tool[]): void` (имя уже занято встроенным или другим инструментом — `LunaError`, ничего не добавлено; вызывающий сообщает модели), `Agent.removeTools(names: readonly string[]): void`, `Agent.invalidateSystem(): void` — следующий шаг текущего хода пересобирает системный промпт (кэш «один раз за ход» из 4b сбрасывается). Изменения видны начиная со следующего запроса к модели; текущий шаг (уже отправленный запрос и его вызовы) не затрагивается. Вызов инструмента, удалённого посреди шага, получает обычную ошибку «unknown tool» как в Python.
- `McpManager.connect(name, spec): Promise<Tool[]>` и `McpManager.disconnect(name): Promise<string[]>` (имена убранных инструментов) — одиночное подключение/отключение с теми же таймаутами, статусом, редакцией и предупреждениями, что у `start`. Повторный `connect` уже подключённого имени сначала отключает старый.
- `apps/luna/src/agent.ts`: `interface LiveExtensions { mcpAdded(name: string, spec: McpServerSpec): Promise<{ tools: string[] } | { error: string }>; mcpRemoved(name: string): Promise<void>; skillsChanged(): void }` — создаётся в `buildAgent` поверх агента и менеджера (менеджер создаётся лениво, если серверов не было), передаётся инструментам задачи 5; `skillsChanged` = `agent.invalidateSystem()`; `save_skill` и `remember` тоже вызывают `invalidateSystem` (скил/память видны со следующего шага).
- Пересборка агента (`/reload`, авто-reload после хода): если набор серверов и их спеки не изменились по сравнению с живыми, новый бандл **переиспользует** работающий `McpManager` вместо закрытия и нового запуска (передача владения, старый бандл его не закрывает).
- Тесты: `FakeProvider` на шаге 1 вызывает инструмент, который через `LiveExtensions.mcpAdded` подключает stdio-фикстуру; запрос шага 2 содержит `echo_echo` в списке инструментов, и вызов на шаге 2 проходит; `mcpRemoved` → на шаге 3 инструмента нет в запросе, процесс фикстуры убит; `skillsChanged` → системный промпт шага 2 содержит новый скил; пересборка без изменений `mcp.json` не меняет pid stdio-сервера.

**Interfaces — Consumes:** `McpManager`, `loadMcpConfig`, `envRedactions`, `addServer`, `removeServer` (задачи 1–2). **Produces:** `mcpFiles(workdir, env)`, `loadMcp(workdir, env)`, `mcpRedactions(workdir, env)`, `addMcpServer(name, spec, { project, workdir, env })`, `removeMcpServer(name, { project, workdir, env })`, `knownMcp(env)`, `resolveMcp(name, env)`, `runMcp(argv, deps): Promise<number>`; `AgentBundle` получает `mcp?: McpManager`.

- [ ] Тесты → реализация → `bun run check` → commit `feat(mcp): mcp.json wiring, registry entries, luna mcp`.

---

### Task 5: `manage_mcp`, `manage_skills`, `web_search`

**Files:** Create `apps/luna/src/extensions/tools.ts`, `apps/luna/src/extensions/websearch.ts`, `apps/luna/test/extension-tools.test.ts`, `apps/luna/test/websearch.test.ts`; Modify `apps/luna/src/agent.ts` (`EXTENSION_TOOLS`, полный `EXTENSION_APPROVALS`), `apps/luna/src/ui/approve.ts` (если описание подтверждения для новых инструментов отличается от Python `luna/ui/approve.py`), `apps/luna/src/cli/skills.ts` (вынести `listSkills`/`installSkill`/`removeSkill` в `apps/luna/src/extensions/skills.ts`, если инструмент не может их импортировать без CLI-зависимостей).

**Behaviour spec:**
- `PY/luna/extensions/extension_tools.py` — 1:1: схемы параметров (`action: add|remove|list`, `name`, `command`, `command_args` / `source`), тексты результатов и ошибок дословно, **кроме** горячего подключения (решение пользователя 2026-12-06): после записи в `mcp.json` `manage_mcp add` вызывает `LiveExtensions.mcpAdded` и отвечает `added MCP server '<name>'; its tools are available now: <имена через «, »>`; при сбое подключения — `added MCP server '<name>', but it did not start: <редактированная причина>` и `reload_requested` как запасной путь; `remove` вызывает `mcpRemoved` (текст результата — как Python); `manage_skills add/remove` вызывает `skillsChanged` и отвечает текстом Python без хвоста про перезагрузку (если он есть); `EXTENSION_APPROVALS = {manage_mcp, manage_skills, remember, save_skill}`. `manage_mcp add` пишет в **пользовательский** `mcp.json` (как Python: `project=False`). `describe` — действие и имя (`add MCP server 'x': npx -y …`).
- `PY/luna/extensions/websearch.py` — порядок Tavily (`TAVILY_API_KEY`) → Brave (`BRAVE_API_KEY`) → бесплатный запасной; `max_results` зажат в 1…10; формат `Results for '<q>' (via <source>):` / `- <title> — <url>\n  <snippet>`; `No results for '<q>' (via <source>).`; все упали → `Web search failed on every configured backend: <name>: <err>; …`; ни одного → текст Python с заменой подсказки про `pip install ddgs` на подсказку TS-версии (см. Ruling ниже). Таймаут 15 с на бэкенд, 10 с на запасной.
- **Ruling (бесплатный запасной поиск):** библиотеки `ddgs` в TS нет. Запасной бэкенд — `POST https://html.duckduckgo.com/html/` с `q=<query>`, разбор результатов (`a.result__a` — заголовок и URL, `a.result__snippet` — сниппет; переадресационные URL `//duckduckgo.com/l/?uddg=` раскодируются), без ключа. Если разметка не распознана — бэкенд считается упавшим с текстом `unrecognised response`. Цена ошибки: при смене разметки DuckDuckGo бесплатный поиск перестанет работать, а Tavily/Brave — нет. Подсказка «ни одного бэкенда» тогда: `No web search backend is available: set TAVILY_API_KEY or BRAVE_API_KEY.`.
- Безопасность веб-поиска: `safeFetch` из задачи 2; ответ читается ограниченно (1 MiB); HTML-теги и сущности в заголовке/сниппете вычищаются (`&amp;` → `&`), результат — простой текст; ключ не попадает в текст ошибки (ошибка — `HTTP <status>` / класс ошибки сети).
- Тесты — `PY/tests/test_extension_tools.py` (8), `PY/tests/test_websearch.py` (7), бэкенды подменяются поддельным `fetch` (запросы проверяются: заголовок Tavily `Authorization: Bearer`, Brave `X-Subscription-Token`, параметры), плюс записанная HTML-фикстура DuckDuckGo в `apps/luna/test/fixtures/ddg.html` (сделать вручную, без сети в тесте), плюс: снипет с `<b>` и `&amp;` выдаётся чистым текстом; ключ отсутствует в тексте ошибки при 401.

- `apps/luna/src/prompts.ts`: строку «…then tell them to run `/reload` to activate what you added» заменить на «…what you add is available right away, in this same turn». `/reload` остаётся ручной командой.

**Interfaces — Consumes:** `LiveExtensions` (задача 4). **Produces:** `makeExtensionTools(live: LiveExtensions): Tool[]` (`manage_mcp`, `manage_skills`, `web_search`), `webSearch: Tool`, `EXTENSION_APPROVALS: ReadonlySet<string>`; `searchWeb(query, maxResults, deps: { env; fetch }): Promise<string>` (для тестов).

- [ ] Тесты → реализация → `bun run check` → commit `feat(extensions): manage_mcp, manage_skills and web_search tools`.

---

### Task 6: Документация, сквозная проверка, сверка дерева

**Files:** Modify `README.md`, `AGENTS.md`, `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` (дорожная карта: порядок 6 → 5, разбиение 6a/6b/6c), `docs/protocol.md` (только если протокол менялся); Create `apps/luna/test/mcp-e2e.test.ts`.

**Requirements:**
- E2E через сервер (`create_app` + клиент, как `commands-e2e.test.ts`): доверенная папка с `.luna/mcp.json` → stdio-фикстура; `FakeProvider` вызывает `echo_echo` (мутирующий → подтверждение → approve) → результат в журнале; `echo_readonly_echo` проходит без подтверждения; `FakeProvider` вызывает `manage_mcp add` с `command` → подтверждение → на следующем шаге **того же хода** вызывает инструмент нового сервера, и вызов проходит (без `/reload`); `manage_mcp remove` → со следующего шага инструмента нет, процесс сервера закрыт.
- README: раздел MCP (`mcp.json` формат и пути, `${VAR}`, OAuth, `luna mcp`), `web_search` (ключи), `manage_*`. AGENTS.md — карта новых файлов.
- Механическая сверка: каждая строка «Карты файлов» и каждого `Interfaces — Produces` существует в дереве — список в отчёте.
- `bun run check`, `bun run build`, `bun run smoke` — зелёные.
- Ручная приёмка (не в CI, отметить в отчёте как задачу пользователю): реальный MCP-сервер пользователя (например `npx -y @modelcontextprotocol/server-filesystem <dir>`) через `luna mcp test`.

- [ ] Тесты → документация → проверки → commit `docs: MCP, web search and extension tools; e2e`.
