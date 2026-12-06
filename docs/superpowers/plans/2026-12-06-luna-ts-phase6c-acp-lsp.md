# Фаза 6c: ACP и LSP-навигация — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** в Luna появляются:
- **LSP-навигация:** четыре инструмента — `goto_definition`, `find_references`, `hover` и `symbol_range`. Они работают через свой LSP-клиент поверх `vscode-jsonrpc` и язык-серверы из `PATH`.
- **ACP:** команда `luna acp` — агент Agent Client Protocol для редакторов (Zed, JetBrains и др.) поверх `@agentclientprotocol/sdk`. Ходы в ACP идут через тот же конвейер, что и на сервере: undo, `@file`, `@name`-субагенты, хуки format/diagnose/verify, автопрофили.

**Architecture:**
- **Ядро, `packages/core/src/lsp/`:**
  - `transport.ts` — кадры `Content-Length` поверх `PipedProcess`;
  - `client.ts` — `LspClient`: старт, `initialize`, запросы, корректное закрытие;
  - `servers.ts` — определение языка по файлам-маркерам и таблица серверов, которые ищутся в `PATH`;
  - `pool.ts` — `LspPool`: один сервер на пару (корень, язык) в процессе, ленивый старт, простой, перезапуск после падения, убийство при выходе;
  - `tools.ts` — четыре инструмента с текстами Python.
- **Приложение:**
  - `buildAgent` добавляет LSP-инструменты, когда язык известен и сервер найден;
  - `luna doctor` показывает найденный сервер;
  - `apps/luna/src/acp/` содержит три файла:
    - `bridge.ts` — чистое отображение событий хода в ACP;
    - `agent.ts` — `createAcpApp`: обработчики SDK поверх `RuntimeRegistry` сервера;
    - `run.ts` — `luna acp` поверх stdio.

**Tech Stack:**
- Bun 1.4.2, TypeScript 7 strict, zod 4.6.7.
- Новые зависимости, точные версии:
  - `vscode-jsonrpc` 10.0.2 и `vscode-languageserver-protocol` 3.18.7 — в `@luna/core`; второй пакет нужен только для типов;
  - `@agentclientprotocol/sdk` 2.12.1 — в `apps/luna`. Используется стабильный вход `.` (протокол v1, билдер `agent()`).

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`. Нужные места:
- таблица решений: «ACP | `@agentclientprotocol/sdk`»;
- раздел «Фаза 6. Расширения»: «LSP-навигация (свой клиент поверх `vscode-jsonrpc` вместо `multilspy`)», «ACP (`luna acp`)», приёмка «ACP-сессия в Zed»;
- строка 4 таблицы «Затыки»: дочерние процессы с закрытым stdin, ACP висел.

Фаза 6 разбита на 6a (готово), 6b (готово) и 6c (этот план). Поведенческая спецификация — Python-версия `~/Desktop/MyProjects/Обучение/Luna_pi` (`PY/…`, только чтение):
- `PY/packages/luna-core/src/luna_core/acp.py`;
- `PY/luna/core/acp_app.py`;
- `PY/luna/extensions/lspnav.py`;
- тесты `PY/packages/luna-core/tests/test_acp.py` и `PY/tests/test_lspnav.py`.

## Global Constraints

- **Окружение.**
  - Рабочий каталог `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-6c-acp-lsp` от `main` (`c6d770e`).
  - Перед командами bun выполнить `export PATH="$HOME/.bun/bin:$PATH"`.
  - TS strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`.
  - После каждой задачи `bun run check` должен быть зелёным.
  - `bun run build` и `bun run smoke` — в задачах 1 и 6.
  - Перед слиянием CI должен быть зелёным на ubuntu, macos и windows.
- **Зависимости:** ровно три новые, в точных версиях без `^`: `vscode-jsonrpc@10.0.2`, `vscode-languageserver-protocol@3.18.7`, `@agentclientprotocol/sdk@2.12.1`.
  - `bun.lock` коммитится.
  - Импорт `vscode-jsonrpc/node` не допускается: работаем только с общим входом `vscode-jsonrpc` (`AbstractMessageReader`/`AbstractMessageWriter`, `createMessageConnection`). Иначе Node-потоки в `bun build --compile` и Biome-запрет `node:child_process` создают лишние риски.
- **Паритет с Python.**
  - Имена инструментов и параметров, описания (docstring Python) и тексты результатов переносятся 1:1: `LSP unavailable`, `LSP unavailable: <причина>`, `no definition found`, `no references found`, `no hover info`, `no symbol named '<s>' found in <file>`, `multiple symbols named '<s>' found in <file> (lines a-b, c-d) — pass line= to disambiguate`, `no symbol named '<s>' found containing line <n> in <file>`, `'<s>' in <file> has no range information`, заголовок `<file>:<start>-<end>`.
  - ACP:
    - таблица `KINDS` и таблица `STOPS`;
    - тексты `Allow` / `Always allow (<правила через ", ">)` / `Reject`, `rejected in the editor`, `cancelled in the editor`, `permission request failed: <ошибка>`;
    - уведомления `\n_<text>_\n` и `\n**Error:** <message>\n`;
    - `agentInfo` `{name:"luna", title:"Luna"}`, `loadSession: true`, `promptCapabilities {image:true, embeddedContext:true}`;
    - повтор транскрипта при `session/load`: только текст `user`/`assistant`;
    - ошибка неизвестной сессии — `invalid_params` (`-32602`) с `data: {sessionId, reason: "unknown session: create it with session/new or open it with session/load"}`.
  - Отличия от Python — только перечисленные в «Решениях» ниже.
- **Решения (рулинги плана):**
  - **R1.** ACP живёт в приложении (`apps/luna/src/acp/`), а не в ядре: ему нужны конвейер хода, `RuntimeRegistry` и доверие приложения. Ядро от SDK ACP не зависит.
  - **R2.** Ход в ACP идёт через машинерию сервера: `RuntimeRegistry` + `makeSessionBuild` + `prepareTurn` / `beforeTurn` + `runtime.lock` + `afterTurn`. В Python ACP вызывал голый `agent.run`, и в редакторе не было `@file`, `@name`, undo-журнала и уведомлений автопрофилей. Здесь — паритет с `luna serve`.
  - **R3.** Доверие. `session/new` и `session/load` для недоверенной папки отказывают ошибкой `invalid_params` с `data: {cwd, reason: "luna: this folder is not trusted yet; open it once with `luna` and confirm"}` (`NOT_TRUSTED_MESSAGE` из `cli.ts`). В Python ACP доверие не проверял: открыть в редакторе чужой репозиторий значило запустить его `.luna`-хуки и MCP-серверы. Это баг Python, о нём скажем пользователю.
  - **R4.** `mcpServers` от клиента в `session/new` и `session/load` игнорируются, как в Python. Это описывается в README.
  - **R5.** LSP-серверы берутся только из `PATH`, без автоскачивания (`multilspy` скачивал их сам; это риск цепочки поставок). Таблица серверов фиксирована (задача 2). `[agent] language` выбирает язык, иначе язык определяется по маркерам. Если сервер не найден, инструментов нет, а `luna doctor` пишет, что поставить.
  - **R6.** Окружение LSP-сервера — `scrubEnv(process.env)`, без секретов, как у `execute`. Python передавал полное окружение.
  - **R7.** Аргумент `file` LSP-инструментов разрешается через `Workspace.resolve`. Путь вне проекта даёт `LSP unavailable: <текст ошибки Workspace>`. Python читал любой путь.
  - **R8.** Перед каждым запросом идёт `didOpen` со свежим текстом файла (version 1), после ответа — `didClose`. Состояние документов между вызовами не хранится. Таймауты: `initialize` — 60 с, запрос — 30 с, `shutdown` при закрытии — 2 с, затем kill.
  - **R9.** Пул LSP:
    - один сервер на пару (`realpath` корня, язык) на процесс;
    - простой 10 минут без запросов — `close()`;
    - после падения следующий вызов перезапускает сервер; после 3 падений за 5 минут вызовы отвечают `LSP unavailable: the language server keeps crashing` до конца этого 5-минутного окна;
    - `process.once("exit")` синхронно убивает все серверы (`PipedProcess.kill()`).
  - **R10.** `luna acp` перенаправляет `console.log` / `console.info` / `console.debug` в stderr до любого импорта ядра, потому что stdout — канал протокола. Предупреждения сборки агента тоже идут в stderr.
  - **R11.** `session/cancel` выполняет `session.cancelTurn()`, прерывает сигнал хода и отменяет висящие `session/request_permission` (`cancellationSignal`). Отменённое подтверждение считается отказом `cancelled in the editor`.
  - **R12.** Второй `session/prompt` в ту же сессию, пока идёт ход, получает `invalid_request` (`-32600`) с `data: {sessionId, reason: "session is busy"}`. В Python поведение не определено.
- **Нагрузка на LLM:** ACP не добавляет автоматических запросов, только ходы, которые запустил пользователь в редакторе. LSP-инструменты к LLM не обращаются.
- **Безопасность фаз 3–6b сохраняется:**
  - процессы запускаются только через `platform/process.ts` (`spawnPiped` для LSP-серверов);
  - stdin детей закрыт или подключён pipe;
  - пути — через `Workspace`/`AbsPath`;
  - LSP-инструменты read-only (`mutating: false`), подтверждений не требуют, как в Python.
- **Тесты.**
  - Не ходят в сеть; `FakeProvider`; временные `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `LUNA_DB`.
  - Настоящий язык-сервер в CI не нужен: фикстура `packages/core/test/fixtures/fake-lsp.ts` (задача 1).
  - ACP тестируется в процессе: `agent()`-приложение соединяется с `client()`-приложением SDK (`AgentApp.connect(clientApp)`), stdio не нужен. Один e2e-тест запускает настоящий `luna acp` подпроцессом (задача 6).
  - Windows: канонические временные пути (`realpathSync.native`), очистка с `maxRetries`.
- **Код:**
  - ошибки — `LunaError`, `assertNever`;
  - Python-хелперы — из `@luna/protocol` / `pystr.ts`;
  - инструменты на JSON Schema — `jsonTool` ядра;
  - комментарии и JSDoc — по-русски, как во всём репозитории.

## Review Focus

1. **Повреждение stdout в `luna acp`.** Любой `console.log` (предупреждение MCP, сборки, автопрофилей) в stdout ломает JSON-RPC редактора. Тест (задача 6): подпроцесс `luna acp` с битым `mcp.json` проекта. Stdout содержит только строки JSON, а предупреждение есть в stderr.
2. **Сироты LSP-серверов.** Если `luna serve`, `luna run --no-server` или `luna acp` выходит, а язык-сервер (своя группа процессов) остаётся жить, это утечка процессов. Тест (задача 2): после `pool.killAll()` процесс фикстуры мёртв (`processAlive(pid) === false`). Ещё один тест проверяет, что `exit`-обработчик установлен ровно один раз на процесс.
3. **Подвисший язык-сервер.** Сервер, который не отвечает, не должен вешать ход. Тест (задача 1): режим фикстуры `hang` — вызов завершается `LSP unavailable: timed out after …` за таймаут запроса, подменённый в тесте на 300 мс.
4. **Отмена в редакторе во время подтверждения.** Пользователь нажал «Стоп», пока висит диалог разрешения. Ход должен закончиться `stopReason: "cancelled"`, а вызов — отказом. Тест (задача 5): клиент не отвечает на `requestPermission`, затем приходит `session/cancel`, и `prompt` резолвится в `cancelled`, а не висит.
5. **Не-BMP символы и CRLF.** Позиция символа в строке с эмодзи и в файле с CRLF. Колонка LSP — UTF-16, номер строки считается по `\n` с отрезанным `\r`. Тест (задача 2): `symbol_range` и `goto_definition` в файле с CRLF и `😀` перед символом возвращают точные строки и правильную колонку (фикстура логирует полученную позицию).

---

### Task 1: LSP-клиент поверх `vscode-jsonrpc`

**Files:**
- Modify: `packages/core/package.json` (зависимости `vscode-jsonrpc` 10.0.2, `vscode-languageserver-protocol` 3.18.7), `bun.lock`
- Create: `packages/core/src/lsp/transport.ts`, `packages/core/src/lsp/client.ts`, `packages/core/src/lsp/index.ts`
- Modify: `packages/core/src/index.ts` (реэкспорт `./lsp/index.ts`)
- Create: `packages/core/test/fixtures/fake-lsp.ts`
- Test: `packages/core/test/lsp-client.test.ts`

**Interfaces:**
- Consumes: `spawnPiped(argv, {cwd, env})` → `PipedProcess` (`platform/process.ts`); `AbsPath`, `toAbsPath`; `LunaError`.
- Produces:
  ```ts
  // transport.ts
  export class PipedMessageReader extends AbstractMessageReader implements MessageReader {
    constructor(stdout: ReadableStream<Uint8Array>);
  }
  export class PipedMessageWriter extends AbstractMessageWriter implements MessageWriter {
    constructor(write: (chunk: string) => Promise<void>);
  }
  // client.ts
  export interface LspLocation { path: AbsPath; line: number; character: number } // 0-based
  export interface LspSymbol { name: string; startLine: number; endLine: number } // 0-based, плоский список
  export interface LspDocument { path: AbsPath; text: string; languageId: string }
  export interface LspClientOptions {
    argv: readonly string[];
    root: AbsPath;
    env: Record<string, string | undefined>;
    initTimeoutMs?: number;     // по умолчанию 60_000
    requestTimeoutMs?: number;  // по умолчанию 30_000
  }
  export class LspTimeout extends LunaError {}
  export class LspClient {
    static start(opts: LspClientOptions): Promise<LspClient>; // spawn + initialize + initialized
    readonly pid: number;
    get alive(): boolean;                 // процесс жив и соединение не закрыто
    readonly exited: Promise<void>;
    definition(doc: LspDocument, line: number, character: number): Promise<LspLocation[]>;
    references(doc: LspDocument, line: number, character: number): Promise<LspLocation[]>;
    hover(doc: LspDocument, line: number, character: number): Promise<string | null>;
    documentSymbols(doc: LspDocument): Promise<LspSymbol[]>;
    close(): Promise<void>;               // shutdown (2 с) → exit → kill; повтор — ничего
    kill(): void;                         // синхронно
  }
  ```

**Что делает клиент (поведение):**
- **Кадры.**
  - `PipedMessageWriter` пишет `Content-Length: <байты UTF-8>\r\n\r\n<json>`. Длина считается как `new TextEncoder().encode(json).length`.
  - `PipedMessageReader` читает поток байтов (`stdout.getReader()`), копит `Uint8Array` и парсит заголовки, регистр имени не важен. Тело берётся ровно на `Content-Length` байт, сообщение декодируется UTF-8 и передаётся в `callback`.
  - Конец потока — `fireClose()`; ошибка разбора — `fireError()`.
  - Сообщение больше 64 МиБ — `fireError` и закрытие.
- **Старт.**
  - `spawnPiped(argv, {cwd: root, env})`, затем `createMessageConnection(reader, writer)` и `listen()`.
  - `initialize` — с `processId: process.pid`, `rootUri`, `workspaceFolders: [{uri, name: basename(root)}]` и `capabilities`:
    - `general.positionEncodings: ["utf-16"]`;
    - `textDocument.definition.linkSupport: true`;
    - `textDocument.references: {}`;
    - `textDocument.hover.contentFormat: ["markdown","plaintext"]`;
    - `textDocument.documentSymbol.hierarchicalDocumentSymbolSupport: true`;
    - `workspace.configuration: true`.
  - Затем уведомление `initialized` `{}`.
  - Сбой запуска (процесс вышел до ответа) — `LunaError` с хвостом stderr. Таймаут — `LspTimeout("timed out after <ms> ms")`.
- **Запросы сервера к клиенту.**
  - `workspace/configuration` — массив `null` длиной `items.length`.
  - `window/workDoneProgress/create`, `client/registerCapability`, `client/unregisterCapability` — `null`.
  - Любой другой запрос — ошибка `MethodNotFound`.
  - Уведомления (`window/logMessage`, `textDocument/publishDiagnostics`, `$/progress`) игнорируются.
- **Документ.** Вокруг каждого запроса — `textDocument/didOpen {uri, languageId, version: 1, text}`, потом запрос, потом `didClose` (в `finally`). URI — `pathToFileURL(path).href`.
- **Ответы.**
  - `definition` и `references`: `Location | Location[] | LocationLink[] | null` → `LspLocation[]`. Для `LocationLink` берутся `targetUri` и `targetSelectionRange ?? targetRange`; путь — через `fileURLToPath`.
  - `hover`:
    - `MarkupContent` → `value`;
    - `MarkedString` → строка или `.value`;
    - массив → значения через `"\n\n"`;
    - `null` или пустое → `null`.
  - `documentSymbols`:
    - `DocumentSymbol[]` обходится рекурсивно по `children` (порядок — pre-order), берётся `range`;
    - для `SymbolInformation[]` берётся `location.range`;
    - результат — плоский список `LspSymbol`.
  - Таймаут каждого запроса — `requestTimeoutMs`: отменить запрос (`$/cancelRequest` через `CancellationTokenSource`) и бросить `LspTimeout`.
- **Закрытие.** `shutdown` с таймаутом 2 с, уведомление `exit`, затем `kill()` и `connection.dispose()`. Ошибки закрытия глушатся.

**Фикстура `fake-lsp.ts`.** Это самостоятельный скрипт для `bun`, без зависимостей, кадры `Content-Length` разбираются вручную.
- Режим задаётся `FAKE_LSP_MODE`: `ok` (по умолчанию), `links`, `hang`, `crash`, `no-init`.
- Лог — в `FAKE_LSP_LOG`: каждая принятая строка JSON-сообщения пишется одной строкой.
- **Поведение:**
  - `initialize` возвращает `{capabilities: {definitionProvider: true, referencesProvider: true, hoverProvider: true, documentSymbolProvider: true}}`. В режиме `no-init` ответа нет.
  - После `initialized` фикстура сама шлёт клиенту запрос `workspace/configuration` с `items: [{section: "x"}]` и логирует ответ.
  - Открытые документы хранятся по URI. Слово под позицией — символы `[A-Za-z0-9_]`, индексы UTF-16.
  - `definition` — первая строка документа, содержащая `function <слово>`. Ответ — `Location`; в режиме `links` — `[LocationLink]`.
    - В режиме `crash` фикстура делает `process.exit(3)`.
    - В режиме `hang` ответа нет.
    - Слово не найдено — `null`.
  - `references` — все строки, где встречается слово.
  - `hover` — `{contents: {kind: "markdown", value: "**<слово>**"}}`; слово не найдено — `null`.
  - `documentSymbol` — `DocumentSymbol` для каждой строки `function X(`. Конец диапазона — первая следующая строка, равная `}`. Вложенные `function` внутри блока становятся `children`.
  - `shutdown` → `null`; `exit` → `process.exit(0)`.

- [ ] **Step 1: Добавить зависимости.** `cd packages/core && bun add vscode-jsonrpc@10.0.2 vscode-languageserver-protocol@3.18.7 --exact`. Проверить в `package.json`, что версии без `^`.
- [ ] **Step 2: Написать фикстуру `fake-lsp.ts`** по описанию выше.
- [ ] **Step 3: Написать падающие тесты `lsp-client.test.ts`.** Каждый тест запускает `LspClient.start({argv: [process.execPath, FIXTURE], root, env: {...process.env, FAKE_LSP_MODE, FAKE_LSP_LOG}})`, а в `afterEach` — `close()`.
  ```ts
  test("definition находит функцию и закрывает документ", async () => {
    const c = await start("ok");
    const doc = { path: file("a.ts"), text: "function foo() {\n}\nfoo();\n", languageId: "typescript" };
    expect(await c.definition(doc, 2, 0)).toEqual([{ path: file("a.ts"), line: 0, character: 0 }]);
    const methods = readLog().map((m) => m.method);
    expect(methods).toContain("textDocument/didOpen");
    expect(methods.lastIndexOf("textDocument/didClose")).toBeGreaterThan(methods.indexOf("textDocument/definition"));
  });
  test("LocationLink разворачивается в путь и строку", async () => { /* mode links → тот же результат */ });
  test("references — все строки со словом", async () => { /* 2 вхождения → строки 0 и 2 */ });
  test("hover — markdown value; нет слова — null", async () => {});
  test("documentSymbols — плоский pre-order с вложенными", async () => {
    // "function outer() {\nfunction inner() {\n}\n}\n" → [{outer,0,3},{inner,1,2}]
  });
  test("на workspace/configuration клиент отвечает массивом null", async () => {
    // в логе фикстуры: ответ с result [null]
  });
  test("hang: запрос падает LspTimeout за requestTimeoutMs", async () => {
    // requestTimeoutMs: 300 → rejects.toBeInstanceOf(LspTimeout), < 3 с
  });
  test("no-init: start падает LspTimeout за initTimeoutMs", async () => {});
  test("crash: запрос падает LunaError, alive === false, exited резолвится", async () => {});
  test("кадр с кириллицей и эмодзи: Content-Length в байтах", async () => {
    // текст документа "// привет 😀\nfunction foo() {\n}\n" → definition работает
  });
  test("close() дважды — без ошибки; процесс мёртв", async () => {});
  ```
  Плюс юнит-тесты `PipedMessageReader` на `ReadableStream`, собранном в тесте:
  - два сообщения в одном куске;
  - одно сообщение, разрезанное посередине заголовка и посередине многобайтового символа;
  - заголовок `content-length` в нижнем регистре.
- [ ] **Step 4: Запустить тесты** — `bun test packages/core/test/lsp-client.test.ts`. Ожидается FAIL (модуля нет).
- [ ] **Step 5: Реализовать `transport.ts` и `client.ts`** по поведению выше. Добавить `lsp/index.ts` с реэкспортом и реэкспорт в `packages/core/src/index.ts`.
- [ ] **Step 6: Прогнать тесты, `bun run check`, `bun run build`.** Бинарник должен собраться. Проверить, что `./dist/luna --version` работает.
- [ ] **Step 7: Коммит.** `feat(lsp): JSON-RPC client over piped language servers`

### Task 2: серверы, пул и четыре инструмента

**Files:**
- Create: `packages/core/src/lsp/servers.ts`, `packages/core/src/lsp/pool.ts`, `packages/core/src/lsp/tools.ts`
- Modify: `packages/core/src/lsp/index.ts`
- Test: `packages/core/test/lsp-tools.test.ts`, `packages/core/test/lsp-pool.test.ts`

**Interfaces:**
- Consumes: `LspClient`, `LspTimeout` (задача 1); `Workspace` (`resolve`, `rel`, `root`); `scrubEnv`; `jsonTool`, `ok`; `processAlive`.
- Produces:
  ```ts
  // servers.ts
  export const LANGUAGE_MARKERS: readonly (readonly [string, string])[]; // порядок Python
  export function detectLanguage(workdir: string): string | null;
  export const LSP_SERVERS: Readonly<Record<string, readonly (readonly string[])[]>>;
  export function findServer(language: string, env: Record<string, string | undefined>): string[] | null;
  export function languageIdFor(path: string, language: string): string;
  // pool.ts
  export interface LspPoolOptions {
    idleMs?: number;                 // 600_000
    crashWindowMs?: number;          // 300_000
    maxCrashes?: number;             // 3
    start?: (opts: LspClientOptions) => Promise<LspClient>; // тесты
    initTimeoutMs?: number; requestTimeoutMs?: number;
  }
  export class LspPool {
    constructor(opts?: LspPoolOptions);
    client(root: AbsPath, language: string, argv: readonly string[], env: Record<string, string | undefined>): Promise<LspClient>;
    closeAll(): Promise<void>;
    killAll(): void;                 // синхронно
    readonly size: number;
  }
  export function defaultLspPool(): LspPool; // один на процесс; ставит process.once("exit", killAll) один раз
  // tools.ts
  export interface LspToolsOptions {
    workspace: Workspace;
    language: string;
    argv: readonly string[];         // результат findServer
    pool?: LspPool;                  // по умолчанию defaultLspPool()
    env?: Record<string, string | undefined>; // по умолчанию process.env; в сервер идёт scrubEnv(env)
  }
  export const LSP_TOOL_NAMES: readonly string[]; // ["goto_definition","find_references","hover","symbol_range"]
  export function lspTools(opts: LspToolsOptions): Tool[];
  ```

**Данные (копировать как есть):**
```ts
export const LANGUAGE_MARKERS = [
  ["pyproject.toml", "python"], ["setup.py", "python"], ["tsconfig.json", "typescript"],
  ["package.json", "javascript"], ["go.mod", "go"], ["Cargo.toml", "rust"],
] as const;
export const LSP_SERVERS = {
  python: [["pyright-langserver", "--stdio"], ["basedpyright-langserver", "--stdio"], ["pylsp"], ["jedi-language-server"]],
  typescript: [["typescript-language-server", "--stdio"]],
  javascript: [["typescript-language-server", "--stdio"]],
  go: [["gopls"]],
  rust: [["rust-analyzer"]],
};
// languageIdFor: .py→python, .pyi→python, .ts/.mts/.cts→typescript, .tsx→typescriptreact,
// .js/.mjs/.cjs→javascript, .jsx→javascriptreact, .go→go, .rs→rust, иначе — language
```
`findServer` возвращает первый кандидат, у которого `Bun.which(argv[0], {PATH: env.PATH ?? ""})` не `null`. Возвращается argv с абсолютным путём к программе. На Windows `.cmd`-шимы обрабатывает `spawnPiped`.

**Поведение инструментов** (описания — docstring из `PY/luna/extensions/lspnav.py`, раздел `make_tools`, дословно; аргументы — `file` (string), `line` (integer ≥ 1), `symbol` (string); у `symbol_range` `line` необязателен):
- **Общее.** `path = workspace.resolve(file)`, ошибка даёт `LSP unavailable: <message>`. Текст читается как UTF-8; ошибка чтения — `LSP unavailable: <message>`. Строки делятся по `\n`, хвостовой `\r` отрезается (CRLF). Клиент — `pool.client(workspace.root, language, argv, scrubEnv(env))`; ошибка старта или запроса — `LSP unavailable: <message>`.
- **Колонка.** `character = max(0, lines[line-1].indexOf(symbol))`; если строки нет — 0. Это индексы UTF-16, их LSP и ждёт.
- **Формат строки результата.** Местоположение печатается как `<путь>:<line+1>`. Путь — `workspace.rel(p)`, если файл внутри проекта, иначе абсолютный.
- **`goto_definition`.** Пустой результат — `no definition found`, иначе строки через `\n`.
- **`find_references`.** Пустой результат — `no references found`, иначе строки через `\n`.
- **`hover`.** `null` — `no hover info`.
- **`symbol_range`.** Точно как Python `_symbol_range`:
  - фильтр по `name === symbol`;
  - нет совпадений — `no symbol named '<s>' found in <file>`;
  - несколько совпадений без `line` — `multiple symbols named '<s>' found in <file> (lines <a+1>-<b+1>, …) — pass line= to disambiguate`;
  - с `line` — первое совпадение, чей диапазон содержит `line-1`, иначе `no symbol named '<s>' found containing line <line> in <file>`;
  - ответ — `<file>:<start+1>-<end+1>\n<строки start..end, соединённые \n>`. Здесь `<file>` — аргумент как передан.
- **Свойства.** Все четыре — `mutating: false`; результат — `ok(text)`, никогда не `isError` (паритет: Python возвращает строки).

**Поведение пула (R9):**
- Ключ — `${root}\0${language}`. Конкурентные `client()` с одним ключом делят один `Promise` старта.
- Каждый вызов перезапускает таймер простоя (`setTimeout(...).unref()`); по таймеру — `close()` и удаление из пула.
- Клиент `!alive` удаляется, его падение записывается во время. При `maxCrashes` падений в окне `crashWindowMs` бросается `LunaError("the language server keeps crashing")` до выхода из окна.
- Падение `start()` (не запустился) тоже считается падением.
- `defaultLspPool()` ставит `process.once("exit", () => pool.killAll())` ровно один раз за процесс.

- [ ] **Step 1: Написать падающие тесты `lsp-tools.test.ts`.** Использовать фикстуру задачи 1 через пул с `start` по умолчанию и `argv = [process.execPath, FIXTURE]`. Временный проект: `a.ts` с функциями. Тесты:
  - `goto_definition("a.ts", 3, "foo")` → `"a.ts:1"`;
  - `find_references` → две строки;
  - `hover` → `"**foo**"`;
  - `goto_definition` для отсутствующего слова → `no definition found`;
  - `symbol_range`:
    - одно совпадение — точный текст с заголовком `a.ts:1-2`;
    - два `function dup(` без `line` — сообщение `multiple … (lines 1-2, 4-5) — pass line= to disambiguate`;
    - с `line=4` — второе;
    - `line=10` — `no symbol named 'dup' found containing line 10 in a.ts`;
    - отсутствующий символ — `no symbol named 'zzz' found in a.ts`;
  - `file: "../outside.ts"` → начинается с `LSP unavailable: `;
  - Review Focus 5: файл с CRLF и `const s = "😀"; foo();` во второй строке. `goto_definition("a.ts", 2, "foo")` — фикстура залогировала `position.character`, равный UTF-16 индексу (`'const s = "😀"; '.length`); `symbol_range` возвращает строки без `\r`;
  - режим `crash` → `LSP unavailable: …`;
  - режим `hang` с `requestTimeoutMs: 300` → `LSP unavailable: timed out after 300 ms`.
- [ ] **Step 2: Написать падающие тесты `lsp-pool.test.ts`:**
  - два параллельных `client()` → один процесс (`pid` равны), `size === 1`;
  - `idleMs: 100` → через 300 мс `size === 0` и процесс мёртв;
  - `killAll()` → `processAlive(pid) === false` (Review Focus 2);
  - три падения подряд (режим `crash`, `maxCrashes: 3`) → четвёртый `client()` бросает `the language server keeps crashing`; с `crashWindowMs: 200`, через 300 мс — снова стартует;
  - `defaultLspPool()` дважды → тот же объект, `process.listenerCount("exit")` вырос ровно на 1;
  - `detectLanguage` для каждого маркера и `null` без маркеров (перенос `test_detect_language_*`);
  - `findServer` с `PATH`, где лежит исполняемый `pyright-langserver` (временный скрипт; на Windows — `.cmd`) → абсолютный путь; пустой `PATH` → `null`.
- [ ] **Step 3: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 4: Реализовать `servers.ts`, `pool.ts` и `tools.ts`; дополнить `index.ts`.**
- [ ] **Step 5: Прогнать тесты и `bun run check`.**
- [ ] **Step 6: Коммит.** `feat(lsp): language detection, server pool and navigation tools`

### Task 3: LSP в агенте Luna, `luna doctor`, README

**Files:**
- Modify: `apps/luna/src/agent.ts` (сборка набора инструментов), `apps/luna/src/doctor.ts`, `README.md` (новый раздел «LSP-навигация» после «manage_mcp, manage_skills и web_search»), `AGENTS.md` (строка про `packages/core/src/lsp/`)
- Test: `apps/luna/test/agent-lsp.test.ts`, `apps/luna/test/doctor.test.ts`

**Interfaces:**
- Consumes: `detectLanguage`, `findServer`, `lspTools`, `LSP_SERVERS`, `defaultLspPool` (задача 2); `config.language` (уже есть в `LunaConfig`).
- Produces: в `BuildAgentOptions` — необязательные `lspPool?: LspPool` и `lspFind?: (language: string, env: Env) => string[] | null` (тесты). Ничего больше.

**Поведение:**
- **Выбор языка в `buildAgent`.** Язык берётся так: `const language = config.language || detectLanguage(workdir)`. Если язык есть и `argv = (opts.lspFind ?? findServer)(language, env)` не `null`, в набор добавляются `lspTools({workspace, language, argv, pool: opts.lspPool ?? defaultLspPool(), env})` — после встроенных и до MCP. Имена конфликтуют с MCP так же, как остальные встроенные.
- **Нет инструментов.** Язык не определён или сервер не найден — инструментов нет, предупреждений нет (паритет: Python молча не добавлял).
- **Жизненный цикл пула.** `close()` бандла пул **не** закрывает: он общий на процесс и умирает по `exit` или простою.
- **Строка `luna doctor`.** Для текущей папки выводится одна строка `LSP` в стиле остальных проверок:
  - язык не определён — `LSP: язык проекта не определён ([agent] language)`;
  - сервер найден — `LSP: <language> → <путь>`;
  - не найден — `LSP: <language> — сервер не найден; установите один из: <argv[0] кандидатов через ", ">`.

  Строка информационная и на код выхода `doctor` не влияет. Формат статуса (ok/warn) — как у соседних строк `doctor.ts`.
- **README.** В README входят:
  - таблица языков и серверов;
  - «серверы не скачиваются — поставьте сами»;
  - примеры установки: `npm i -g typescript-language-server typescript`, `pip install pyright` / `npm i -g pyright`, `go install golang.org/x/tools/gopls@latest`, `rustup component add rust-analyzer`;
  - `[agent] language`;
  - четыре инструмента;
  - отличия от Python (R5–R7).

- [ ] **Step 1: Написать падающие тесты.**
  - `agent-lsp.test.ts`:
    - проект с `tsconfig.json` и `lspFind`, возвращающим `[process.execPath, FIXTURE]` → в `bundle.agent.tool("goto_definition")` инструмент есть, у всех четырёх `mutating === false`;
    - `lspFind` → `null` → инструментов нет;
    - без маркеров и без `language` → инструментов нет, `lspFind` не вызывался;
    - `config.language = "go"` при `tsconfig.json` → `lspFind` вызван с `"go"`;
    - ход `FakeProvider` с вызовом `goto_definition` отдаёт модели `a.ts:1` (сквозной путь через фикстуру).
  - `doctor.test.ts`: три варианта строки LSP (подмена поиска сервера тем же способом, каким `doctor.ts` подменяет остальные проверки в существующих тестах).
- [ ] **Step 2: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 3: Реализовать подключение в `agent.ts` и строку в `doctor.ts`; написать README и AGENTS.md.**
- [ ] **Step 4: Прогнать тесты и `bun run check`.**
- [ ] **Step 5: Коммит.** `feat(lsp): navigation tools in the Luna agent and luna doctor`

### Task 4: мост ACP (чистое отображение)

**Files:**
- Modify: `apps/luna/package.json` (`@agentclientprotocol/sdk` 2.12.1 exact), `bun.lock`
- Create: `apps/luna/src/acp/bridge.ts`
- Test: `apps/luna/test/acp-bridge.test.ts`

**Interfaces:**
- Consumes: `TurnEvent`, `ApprovalRequest`, `ImageBlock` из `@luna/protocol`; `ApprovalDecision` из `@luna/core`; типы `SessionUpdate`, `ContentBlock`, `ToolCallUpdate`, `PermissionOption`, `StopReason`, `RequestPermissionOutcome` из `@agentclientprotocol/sdk` (только `import type`).
- Produces:
  ```ts
  export const KINDS: Readonly<Record<string, ToolKind>>;
  export const STOPS: Readonly<Record<string, StopReason>>;
  export function promptToInput(blocks: readonly ContentBlock[]): { text: string; images: ImageBlock[] };
  export function updatesFor(event: TurnEvent, window: number | null): SessionUpdate[];
  export function permissionFor(request: ApprovalRequest): { toolCall: ToolCallUpdate; options: PermissionOption[] };
  export function decisionFor(outcome: RequestPermissionOutcome | null, request: ApprovalRequest): ApprovalDecision;
  export function stopReasonFor(events: readonly TurnEvent[]): StopReason;
  export function textChunk(kind: "user_message_chunk" | "agent_message_chunk", text: string): SessionUpdate;
  ```

**Код (перенос `AcpBridge`; события TS на проводе — `snake_case` поле `event`):**
```ts
export const KINDS = {
  read_file: "read", ls: "read", write_file: "edit", edit_file: "edit", delete: "delete",
  glob: "search", grep: "search", execute: "execute", task: "think",
} as const satisfies Record<string, ToolKind>;
export const STOPS = {
  end: "end_turn", tool_use: "end_turn", max_steps: "max_turn_requests",
  max_tokens: "max_tokens", refusal: "refusal",
} as const satisfies Record<string, StopReason>;

const text = (t: string) => ({ type: "text" as const, text: t });
const kindOf = (name: string): ToolKind => (Object.hasOwn(KINDS, name) ? KINDS[name as keyof typeof KINDS] : "other");

export function promptToInput(blocks: readonly ContentBlock[]) {
  const parts: string[] = [];
  const images: ImageBlock[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text": parts.push(block.text); break;
      case "image": images.push({ type: "image", media_type: block.mimeType || "image/png", data: block.data }); break;
      case "resource": {
        const r = block.resource as { uri?: string; text?: string };
        parts.push(`\n<attached: ${r.uri ?? ""}>\n${r.text ?? ""}\n</attached>`);
        break;
      }
      case "resource_link": parts.push(`\n(see ${block.uri})`); break;
      default: break; // audio и будущие типы — пропуск, как в Python
    }
  }
  return { text: parts.join(""), images };
}

export function updatesFor(event: TurnEvent, window: number | null): SessionUpdate[] {
  switch (event.event) {
    case "text_delta": return [{ sessionUpdate: "agent_message_chunk", content: text(event.text) }];
    case "thinking_delta": return [{ sessionUpdate: "agent_thought_chunk", content: text(event.text) }];
    case "tool_started":
      return [{ sessionUpdate: "tool_call", toolCallId: event.call_id,
        title: `${event.name} ${event.args_preview}`.trim(), kind: kindOf(event.name),
        status: "in_progress", rawInput: event.args }];
    case "tool_finished": {
      const u: SessionUpdate = { sessionUpdate: "tool_call_update", toolCallId: event.call_id,
        status: event.ok ? "completed" : "failed" };
      if (event.detail) Object.assign(u, { content: [{ type: "content", content: text(event.detail) }] });
      return [u];
    }
    case "todos":
      return [{ sessionUpdate: "plan", entries: event.todos.map((t) => ({
        content: String(t.content ?? ""), priority: "medium",
        status: t.status === "in_progress" || t.status === "completed" ? t.status : "pending" })) }];
    case "notice":
      return event.level === "warn" || event.level === "error"
        ? [{ sessionUpdate: "agent_message_chunk", content: text(`\n_${event.text}_\n`) }] : [];
    case "error":
      return [{ sessionUpdate: "agent_message_chunk", content: text(`\n**Error:** ${event.message}\n`) }];
    case "usage_delta":
      return window === null ? [] : [{ sessionUpdate: "usage_update",
        used: event.usage.input + event.usage.output, size: window }];
    default: return [];
  }
}
```
Поля `usage_update` (`used`, `size`) сверить с `SessionUpdate` SDK 2.12.1. Если у стабильной схемы другие обязательные поля — заполнить их по схеме и записать отличие в отчёт. `permissionFor`, `decisionFor` и `stopReasonFor` — дословный перенос `AcpBridge.permission/decision/stop_reason`:
- `decisionFor(null | {outcome:"cancelled"})` → `{type:"reject", message:"cancelled in the editor"}`;
- `allow_once` → `{type:"approve"}`;
- `allow_always` → `{type:"approve", always: request.suggested_rule}`;
- иначе → `{type:"reject", message:"rejected in the editor"}`;
- `stopReasonFor` идёт с конца: `cancelled` → `"cancelled"`, `turn_done` → `STOPS[stop_reason] ?? "end_turn"`, по умолчанию `"end_turn"`.

Форму `ApprovalDecision` (`always`) сверить с `packages/core`; если поле называется иначе — использовать имя ядра.

- [ ] **Step 1: Добавить зависимость.** `cd apps/luna && bun add @agentclientprotocol/sdk@2.12.1 --exact`.
- [ ] **Step 2: Написать падающие тесты** — перенос `test_bridge_updates`, `test_permission_round_trip`, `test_stop_reasons_and_prompt_input`, `test_permission_always_label_names_every_rule` (метка `Always allow (execute:cd *, execute:ls *)`). Плюс:
  - `usage_delta` без окна → `[]`;
  - неизвестный инструмент → `kind: "other"`;
  - `todos` с неизвестным статусом → `pending`;
  - `notice` уровня `info` → `[]`;
  - `resource` и `resource_link` дают текст в формате Python;
  - каждое обновление проходит zod-схему SDK. Если пакет экспортирует валидатор `SessionNotification` — использовать его; иначе проверить типами на этапе `tsc` (тест с `satisfies`).
- [ ] **Step 3: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 4: Реализовать `bridge.ts`.**
- [ ] **Step 5: Прогнать тесты и `bun run check`.**
- [ ] **Step 6: Коммит.** `feat(acp): bridge between Luna turn events and ACP updates`

### Task 5: ACP-агент поверх машинерии сервера

**Files:**
- Create: `apps/luna/src/acp/agent.ts`
- Test: `apps/luna/test/acp-agent.test.ts`

**Interfaces:**
- Consumes:
  - `bridge.ts` (задача 4);
  - `agent()`, `client()`, `RequestError`, `PROTOCOL_VERSION` из `@agentclientprotocol/sdk`;
  - `RuntimeRegistry`, `SessionRuntime`, `SessionBuild` (`server/runtime.ts`);
  - `prepareTurn`, `beforeTurn` (`turn/engine.ts`);
  - `makeTitle` — тот же, что в `server/turns.ts`;
  - `EventLog`; `isTrusted` (`trust.ts`); `NOT_TRUSTED_MESSAGE` (`cli.ts`); `VERSION` (`version.ts`);
  - `catalog.lookup` — окно контекста модели бандла. Тот же вызов, что `loop.ts` делает для `modelInfo`; если у `Agent` уже есть публичный доступ к окну — использовать его.
- Produces:
  ```ts
  export interface AcpAgentOptions {
    log: EventLog;
    registry: RuntimeRegistry;          // собран вызывающим (run.ts / тесты) с makeSessionBuild
    env: Env;
    trusted?: (cwd: string) => boolean; // по умолчанию (cwd) => isTrusted(cwd, env)
    turnDeps?: Pick<TurnDeps, "prepareTurn" | "beforeTurn" | "deliverNotices">; // по умолчанию defaultTurnDeps(env)
  }
  export function createAcpApp(opts: AcpAgentOptions): AgentApp;
  ```

**Поведение (Python `LunaAcpAgent` + R2/R3/R11/R12):**
- **`initialize`** — `{protocolVersion: PROTOCOL_VERSION, agentCapabilities: {loadSession: true, promptCapabilities: {image: true, embeddedContext: true}}, agentInfo: {name: "luna", title: "Luna", version: VERSION}}`.
- **`session/new {cwd}`:**
  - `cwd` не доверена — `RequestError.invalidParams({cwd, reason: NOT_TRUSTED_MESSAGE})`;
  - иначе `id = log.create(realpath(cwd))`, затем `await registry.get(id, cwd)` (бандл собирается лениво при первом ходе, как на сервере). Ответ — `{sessionId: id}`.
- **`session/load {sessionId, cwd}`:**
  - нет в журнале — `invalidParams({sessionId, reason: "unknown session: …"})`;
  - папка сессии (`log.info(id).workdir`) не доверена — отказ R3 с `cwd` сессии;
  - `registry.get(id, <workdir сессии>)`. `cwd` клиента игнорируется: паритет с Python, тест `test_load_session_uses_session_workdir`;
  - затем повтор: для каждого сообщения `runtime.session.messages()` с ролью `user`/`assistant` и непустым текстом (текстовые блоки, соединённые `""`) — `textChunk(...)` через `ctx.client.notify("session/update", {sessionId, update})`. Ответ — `{}`.
- **`session/prompt {sessionId, prompt}`:**
  - неизвестна этому соединению (не создана/не загружена здесь) — `invalidParams` (unknown session);
  - `runtime.lock.locked || registry.running(id)` — `RequestError.invalidRequest({sessionId, reason: "session is busy"})` (R12);
  - **подготовка** под `runtime.lock.run(...)`, как `launch` сервера:
    - `promptToInput(prompt)`;
    - `runtime.config()`;
    - `bundle = await runtime.bundle()`;
    - `prepared = prepareTurn(runtime.state, text, {workdir: runtime.workdir, subagentNames: bundle.subagents.names()})`;
    - `await beforeTurn(runtime.state)`;
    - заголовок сессии, если пуст: `log.setTitle(id, makeTitle(prepared.titleLine))`.

    Ошибка подготовки — одно `agent_message_chunk` с текстом `Не удалось подготовить ход: <Name>: <message>` (как сервер) и `stopReason: "end_turn"`.
  - **ход:**
    - `controller = new AbortController()`;
    - `for await (const event of bundle.agent.run(runtime.session, {text: prepared.text, images: [...prepared.images, ...images]}, controller.signal))`;
    - каждое событие — `updatesFor(event, window)` → `notify`;
    - `approval_needed` — для каждого запроса из `event.value.action_requests` запускается `ask(...)` (не ждать: ход сам ждёт `session.decide`);
    - уведомления автопрофилей — как `WithNotices` сервера: перед `turn_done`/`error` вызвать `turnDeps.deliverNotices`, каждое уведомление записать в журнал (`LUNA_NOTICE`) и отправить как `notice`-событие через мост.
  - **после хода:** `await runtime.afterTurn()` (ошибка логируется в stderr и не ломает ответ). Ответ — `{stopReason: stopReasonFor(seen)}`.
- **`ask(sessionId, runtime, request)`:**
  - `permissionFor(request)` → `ctx.client.request("session/request_permission", {sessionId, toolCall, options}, {cancellationSignal: turnAbort.signal})`;
  - ошибка запроса или ответа — исход `null`;
  - любая другая ошибка — `{type:"reject", message: "permission request failed: <message>"}`;
  - в конце, если `runtime.session.pendingApprovals()` содержит `call_id`, — `runtime.session.decide(call_id, decision)`. Это работает и для id субагента `<child>:<call>`: `decide` родителя маршрутизирует сам, тест `test_acp_child_approval_reaches_the_subagent`.
- **`session/cancel {sessionId}`** (уведомление): `runtime.session.cancelTurn()`, `controller.abort()`, отмена всех висящих `request_permission` этой сессии (R11).
- **Закрытие соединения** (`connection.signal`): отменить все ходы, как `session/cancel`. Реестр закрывает вызывающий.
- **Состояние соединения:** набор `sessionId`, созданных или загруженных в нём; текущие `AbortController` по сессии. Хранится в замыкании `createAcpApp` (одно соединение на процесс).

- [ ] **Step 1: Написать падающие тесты `acp-agent.test.ts`.** Обвязка теста:
  - `registry = new RuntimeRegistry(makeSessionBuild({env, providerFactory: () => fake}), {...})` — опции как в `server-runtime.test.ts`;
  - `const app = createAcpApp({log, registry, env, trusted: () => true})`;
  - тестовый клиент: `client()` с обработчиками `session/update` (копит обновления) и `session/request_permission` (ответ задаётся тестом);
  - соединение через `app.connect(clientApp)` и вызовы `ctx.request(...)`.

  Тесты:
  1. `initialize` возвращает `agentInfo` и `loadSession: true`.
  2. **Полный ход:**
     - `FakeProvider` вызывает `write_file` в доверенной папке, клиент отвечает `allow_once`;
     - пришли `tool_call`, `tool_call_update` (`completed`) и `agent_message_chunk`;
     - `stopReason` — `end_turn`;
     - файл записан;
     - в журнале undo сессии есть ход (`await runtime.session.undoDepth() === 1`) — доказательство R2.
  3. `allow_always` сохраняет правило: второй такой же вызов не спрашивает.
  4. Отказ клиента → `tool_call_update` `failed`, файл не создан.
  5. **Review Focus 4:** клиент не отвечает на `request_permission`, тест шлёт `session/cancel`. Ожидается: `prompt` резолвится в `cancelled` < 5 с, висящий запрос разрешения отменён.
  6. Ошибка обработчика `request_permission` у клиента → отказ `cancelled in the editor` (перенос `test_ask_failure_rejects_instead_of_hanging`).
  7. `session/prompt` неизвестной сессии → `RequestError`, код `-32602`, `data.sessionId === "nope"`. То же для `session/load`.
  8. `session/load` повторяет транскрипт (`user_message_chunk`, затем `agent_message_chunk`) и строит рантайм в папке сессии, даже если клиент прислал другой `cwd`.
  9. Недоверенная папка (`trusted: () => false`) → `session/new` отказывает `-32602` с `data.reason === NOT_TRUSTED_MESSAGE`.
  10. Второй `prompt` во время первого → `-32600`, `reason: "session is busy"`.
  11. `@file`: промпт `посмотри @a.txt` → в ход ушло содержимое `a.txt` (запрос `FakeProvider` содержит текст файла). Доказательство `prepareTurn`.
  12. Подтверждение субагента `<child>:<call>` доходит до ребёнка (перенос `test_acp_child_approval_reaches_the_subagent`). Через реальный `task` с `FakeProvider` или через `Session.adopt`, как в Python-тесте.
  13. Картинка в промпте (`{type:"image", mimeType:"image/png", data}`) доходит до провайдера как `ImageBlock`.
- [ ] **Step 2: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 3: Реализовать `agent.ts`.**
- [ ] **Step 4: Прогнать тесты и `bun run check`.**
- [ ] **Step 5: Коммит.** `feat(acp): ACP agent on the server's session runtime`

### Task 6: `luna acp` поверх stdio, e2e, документация

**Files:**
- Create: `apps/luna/src/acp/run.ts`
- Modify: `apps/luna/src/cli.ts` (подкоманда `acp` в `SUBCOMMANDS`, ленивый импорт; строка в `USAGE`), `README.md` (раздел «ACP (редакторы)» после «LSP-навигация»: настройка Zed `agent_servers` с `{"command": "luna", "args": ["acp"]}`, доверие R3, `mcpServers` R4, отличия), `AGENTS.md`, `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` (в разделе «Фаза 6» отметить отличия R2/R3/R5)
- Test: `apps/luna/test/acp-e2e.test.ts`, `apps/luna/test/cli.test.ts`

**Interfaces:**
- Consumes: `createAcpApp` (задача 5); `ndJsonStream` из SDK; `RuntimeRegistry`, `makeSessionBuild`; `RateGate`; `EventLog`, `appDbPath`; `defaultLspPool`.
- Produces: `export async function runAcp(argv: string[], deps: CliDeps): Promise<number>`.

**Поведение (Python `acp_app.run` + R10):**
- **Перенаправление вывода.** Первым делом, до ленивых импортов ядра, `console.log`, `console.info` и `console.debug` перенаправляются в `console.error`.
- **Аргументы.** Лишние — `luna acp: unexpected arguments` в stderr, выход 2.
- **Проверка stdout.** Если stdout — TTY (`process.stdout.isTTY`): `luna acp: stdin and stdout must be pipes; this command is launched by an editor` в stderr, выход 2. Это перенос `_stdout_is_a_stream`. Проверку `_stdin_is_readable_stream` заменяет обработка EOF: пустой stdin сразу закрывает соединение и даёт выход 0.
- **Потоки:**
  - `input = Bun.stdin.stream()`;
  - `output = new WritableStream<Uint8Array>({ write: (chunk) => new Promise((res, rej) => process.stdout.write(chunk, (e) => (e ? rej(e) : res()))) })`;
  - `stream = ndJsonStream(output, input)`.
- **Сборка:**
  - `log = new EventLog(appDbPath(env))`;
  - `registry = new RuntimeRegistry(makeSessionBuild({env, gate: new RateGate(null)}), {...})` — опции как в `server/run.ts`;
  - `connection = createAcpApp({log, registry, env}).connect(stream)`;
  - `await connection.closed`.
- **`finally`:** `await registry.aclose()`, `await defaultLspPool().closeAll()`, `log.close()`.
- **Выход:** 0; `SIGINT` → 130 (обработчик `process.once("SIGINT")` закрывает соединение).

- [ ] **Step 1: Написать падающие тесты.**
  - `cli.test.ts`:
    - `luna acp extra` → 2;
    - TTY-stdout (подмена `isTTY` через `deps`, если `CliDeps` это позволяет; иначе вынести проверку в функцию `stdoutIsPipe(stream)` и тестировать её) → 2 с текстом.
  - `acp-e2e.test.ts` — подпроцесс `bun apps/luna/src/cli.ts acp`:
    - временные `HOME` / `XDG_CONFIG_HOME` / `XDG_STATE_HOME` / `LUNA_DB`;
    - папка проекта доверена заранее через `ProjectIndex(db).trust(dir)`;
    - провайдер — пользовательский OpenAI-совместимый на локальном `Bun.serve` (тот же приём, что в `cli-subagents.test.ts`), отвечает одним текстовым SSE-ответом;
    - клиент на стороне теста: `client()` SDK + `ndJsonStream(proc.stdin → WritableStream, proc.stdout)`.

    Сценарий: `initialize` → `session/new {cwd: dir}` → `session/prompt "привет"`. Ожидается `agent_message_chunk` с текстом заглушки и `stopReason: "end_turn"`. Затем stdin закрывается, и процесс выходит с кодом 0 за 10 с.
  - **Review Focus 1:** в той же папке лежит битый `.luna/mcp.json` или другое условие, на котором сборка шлёт предупреждение. Каждая строка stdout парсится как JSON, а текст предупреждения есть в stderr.
  - Пустой stdin (сразу закрыт) → выход 0.
- [ ] **Step 2: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 3: Реализовать `run.ts`, подкоманду и README.** Ручная проверка Zed в план не входит: это пункт для пользователя в отчёте.
- [ ] **Step 4: Прогнать тесты, `bun run check`, `bun run build`, `bun run smoke`.** Плюс ручной прогон собранного бинарника: `printf '' | ./dist/luna acp; echo $?` → `0`.
- [ ] **Step 5: Коммит.** `feat(acp): luna acp over stdio`
