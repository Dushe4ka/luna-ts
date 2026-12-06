# Фаза 5a: фундамент TUI (спайк OpenTUI, темы, `@luna/react`) — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** подготовить всё для экранов TUI, не рисуя их:
1. Спайк OpenTUI + React из спеки. Он проверяет кириллицу, широкие символы, вставку, markdown, скорость стриминга и сборку в один бинарник на трёх ОС, а заканчивается решением «идём / не идём».
2. Темы из TOML (те же файлы, что у Python) и определение фона терминала.
3. Пакет `@luna/react` с независимым от рендерера состоянием сессии и списка сессий и с хуками над ним.

Экраны — отдельный план 5b. Его пишут после результатов спайка и прогона дизайн-скилов.

**Architecture:**
- `packages/react` (`@luna/react`) содержит:
  - `SessionStore` — чистое состояние ленты одной сессии поверх `LunaClient`: редьюсер событий хода с `assertNever`, пакетирование дельт до ~30 обновлений в секунду, подтверждения, события вне хода;
  - `SessionsStore` — список сессий, сгруппированный по дням;
  - `filterCommands` — slash-автодополнение;
  - тонкие хуки `useLunaSession` / `useSessions` / `useCommands` на `useSyncExternalStore`.
- Темы и `termbg` лежат в `apps/luna/src/ui/`. Они отдают токены цвета и ничего не знают о рендерере; отображение токенов в цвета OpenTUI — в 5b.
- Спайк живёт в `apps/luna/src/tui/` как скрытая подкоманда `luna __tui-selfcheck`. Она рендерит кадр с кириллицей, эмодзи, CJK и markdown во внеэкранный буфер и выходит с кодом 0. Смоук CI запускает её на собранном бинарнике на трёх ОС; так она останется проверкой сборки и после спайка.

**Tech Stack:**
- Bun 1.4.2, TypeScript 7 strict, Biome 2.6.9.
- Новые зависимости, точные версии:
  - `react` 19.2.9 — `@luna/react` (peer + dev) и `apps/luna`;
  - `@opentui/core` 0.9.13 и `@opentui/react` 0.9.13 — `apps/luna`.

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`. Нужные места:
- таблица решений: строки TUI, Монорепо (`packages/react`), Клиенты;
- раздел «Фаза 5. TUI на OpenTUI»;
- «Риски»: спайк в начале фазы 5 (кириллица, широкие символы, вставка, Windows Terminal) и замер стриминга до начала экранов, запасной вариант — Ink;
- «Затыки», строки 2 и 11: `assertNever` в каждом `switch` и тесты через `captureCharFrame`.

Поведенческая спецификация — Python `~/Desktop/MyProjects/Обучение/Luna_pi` (только чтение):
- `luna/ui/themes/` (6 TOML и `__init__.py`), `luna/ui/termbg.py`;
- `luna/tui/chat.py` (`_LiveReply`, `render_history`), `luna/tui/sidebar_sessions.py` (`GROUP_LABELS`), `luna/tui/commands.py`, `luna/tui/app.py` (фон, тосты);
- тесты `tests/test_themes.py`, `tests/test_termbg.py`, `tests/test_tui_chat.py`, `tests/test_tui_sidebars.py`, `tests/test_tui_commands.py`, `tests/test_tui_background.py`.

## Global Constraints

- **Окружение.**
  - Каталог `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-5a-tui-foundation` от `main` (`8392428`).
  - Перед bun — `export PATH="$HOME/.bun/bin:$PATH"`.
  - TS strict: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`.
  - После каждой задачи `bun run check` зелёный. В задаче 1 и в последней — ещё `bun run build` и `bun run smoke`.
  - CI на ubuntu, macos и windows зелёный перед слиянием.
- **Зависимости** — ровно `react@19.2.9`, `@opentui/core@0.9.13`, `@opentui/react@0.9.13`, точные версии без `^`; `bun.lock` коммитится. Если для типов JSX нужен `@types/react`, его точную версию (последняя 19.2.x) записать в отчёт задачи 1. Других новых зависимостей нет.
- **JSX.** Файлы `.tsx` только в `apps/luna/src/tui/` и `apps/luna/test/`; `@luna/react` пишется без JSX, хуки на `.ts`. В корневом `tsconfig.json` — `"jsx": "react-jsx"`, `"jsxImportSource": "@opentui/react"`. Если OpenTUI документирует другие настройки, брать по его документации (context7 `/websites/opentui`) и записать в отчёт.
- **Паритет с Python.** Переносятся 1:1:
  - темы: 6 TOML дословно, токены `TOKENS`, `READABLE`, `SURFACES`, `MIN_CONTRAST` 4.5, `BUILTIN_ORDER`, `AUTO` `"auto"`, `AUTO_TITLE` `"Авто (по фону терминала)"`, шаг подтягивания 0.05 × до 20 шагов, тексты всех предупреждений и ошибок тем (русские), `extends`, запрет теней встроенных, пользовательские темы из `<config>/themes/*.toml`;
  - `termbg`: OSC 11 + DA1-сторож, затем `COLORFGBG` (тёмные индексы `0–6, 8`, светлые `7, 15`), затем «тёмный»; кэш; таймаут 1 с;
  - группы сессий `today/yesterday/week/older` → «Сегодня / Вчера / На этой неделе / Ранее»;
  - `FALLBACK_COMMANDS` и `filterCommands` (префикс по имени).
- **Рендерер-независимость.** `@luna/react` не импортирует `@opentui/*` и `@luna/core`, только `@luna/client`, `@luna/protocol` и `react`. Biome `noRestrictedImports` это закрепляет. Хуки должны работать в будущем веб-клиенте.
- **Безопасность.** Процессы запускаются только через `platform/process.ts`. Запрос OSC 11 работает с TTY текущего процесса и всегда восстанавливает режим терминала, как в Python.
- **Тесты.** Не ходят в сеть, `LunaClient` подменяется своим `fetch`. Временные `HOME` и `XDG_*`. Кадры OpenTUI проверяются через `testRender` + `captureCharFrame`. Комментарии и JSDoc — по-русски.
- **Дизайн-скилы** (правило пользователя) нужны при визуальных решениях: шрифт, палитра, раскладка. В 5a таких решений нет: темы переносятся дословно, спайк технический. Скилы применяются в 5b; в 5a задачи ничего не «украшают».

## Review Focus

1. **Компиляция с нативной библиотекой OpenTUI.** `bun build --compile` должен встроить нативную либу OpenTUI на каждой ОС. Если не встроит, бинарник упадёт у пользователя при запуске TUI. Тест (задача 1): `luna __tui-selfcheck` в `scripts/ci/smoke-tui.sh` на собранном бинарнике в CI на трёх ОС, выход 0 и маркер в stdout.
2. **Ширина символов.** Кириллица, эмодзи и CJK внутри блока с рамкой не должны ломать выравнивание. Тест (задача 1): кадр 40×8 с рамкой и строками `Привет, мир`, `日本語`, `😀 ок`. Правая граница рамки стоит в одной колонке во всех строках.
3. **Поток дельт и частота рендера.** Тысячи `text_delta` по одному символу не должны вызывать тысячи перерисовок. Тест (задача 3): 2000 дельт за 0 мс дают ≤ 2 уведомления подписчиков при планировщике «по кадрам» (подменённый таймер), а итоговый текст точно совпадает с суммой дельт.
4. **Ход оборвался без финального события.** Сеть упала, поток закончился без `turn_done`: незакрытые инструменты становятся `failed` с деталью `прервано`, `busy` сбрасывается. Тест (задача 3): поток из `tool_started` без `tool_finished` и без финального события.
5. **Битая пользовательская тема и неизвестный выбор.** Ни одно из этого не должно ронять TUI: битая тема пропускается с предупреждением, неизвестный `ui.theme` даёт «Авто» с предупреждением. Тест (задача 2): каталог тем с битым TOML, неизвестным токеном, тенью встроенной темы и нечитаемым каталогом.

---

### Task 1: спайк OpenTUI + React, сборка и `luna __tui-selfcheck`

**Files:**
- Modify: `apps/luna/package.json` (`react` 19.2.9, `@opentui/core` 0.9.13, `@opentui/react` 0.9.13), `bun.lock`, `tsconfig.json` (`jsx`, `jsxImportSource`), `biome.json` (если нужно для `.tsx`)
- Create: `apps/luna/src/tui/selfcheck.tsx`, `scripts/ci/smoke-tui.sh`, `docs/superpowers/notes/2026-12-06-opentui-spike.md`
- Create: `apps/luna/test/tui-spike.test.tsx`, `apps/luna/test/tui-stream-bench.ts` (скрипт, не тест)
- Modify: `apps/luna/src/cli.ts` (скрытая подкоманда `__tui-selfcheck`, ленивый импорт; в `USAGE` её нет), `package.json` (`smoke` дополнительно запускает `smoke-tui.sh`), `.github/workflows/ci.yml` (только если `smoke` ещё не идёт на всех ОС)

**Interfaces:**
- Consumes: `CliDeps` и `SUBCOMMANDS` из `cli.ts`.
- Produces: `export async function runTuiSelfcheck(argv: string[], deps: CliDeps): Promise<number>`. Она рендерит компонент `SelfcheckFrame` (экспорт для тестов) через `createTestRenderer` / `testRender` во внеэкранный буфер 60×12, печатает в stdout `tui-selfcheck ok <ширина>x<высота>` и возвращает 0. При исключении — `tui-selfcheck failed: <message>` в stderr и 1.
- Produces для 5b (отчёт `docs/superpowers/notes/2026-12-06-opentui-spike.md`): ответы на вопросы спайка ниже и рабочие настройки JSX.

**Вопросы спайка** (каждый — тест или замер, ответ записывается в отчёт):
1. Кириллица, CJK и эмодзи в `<box border>` выравниваются (Review Focus 2).
2. Вставка. Многострочный текст, вставленный в `<input>` или `<textarea>` (событие paste test-renderer'а), приходит целиком: как в нём обрабатываются `\n` и `\r\n`, что лучше брать для поля ввода чата.
3. Markdown. `<markdown>` (или `MarkdownRenderable`) рендерит заголовок, список, `**жирный**`, блок кода с подсветкой. Можно ли передать цвета токенов темы (`SyntaxStyle`). Как он ведёт себя при дописывании текста: обновление `content` по частям.
4. Стриминг. Скрипт `tui-stream-bench.ts` гонит ответ на 50 000 символов дельтами по 8 символов в React-компонент `<markdown>` с пакетированием 30 Гц (свой `setInterval`-аккумулятор) в test-renderer 100×40. Он печатает число кадров, p50 и p95 времени `renderOnce()` и суммарное CPU (`process.cpuUsage()`). Цифры macOS — в отчёт; CI цифры не проверяет.
5. Сборка. `bun build --compile` (команда `build` из `package.json`) собирает бинарник с OpenTUI, а `./dist/luna __tui-selfcheck` выходит с 0 на macOS локально и на трёх ОС в CI (Review Focus 1).
6. Клавиши. Test-renderer доставляет Ctrl+B, Ctrl+G и Esc в `useKeyboard` (как их видит OpenTUI: `name`, `ctrl`).

**Критерий «идём»:**
- пункты 1, 2, 3, 5 и 6 работают;
- p95 кадра в п. 4 < 33 мс на macOS.

Иначе исполнитель ставит статус **BLOCKED** с отчётом: решение о запасном варианте (Ink) принимает пользователь.

- [ ] **Step 1: Добавить зависимости** (`bun add react@19.2.9 @opentui/core@0.9.13 @opentui/react@0.9.13 --exact` в `apps/luna`) и настройки JSX. Документацию OpenTUI брать через context7 (`/websites/opentui`): `testRender`, `useKeyboard`, `<markdown>`, `<input>`/`<textarea>`, paste, standalone executables.
- [ ] **Step 2: Написать падающие тесты `tui-spike.test.tsx`.** Все используют `testRender(node, {width, height})`, `await setup.renderOnce()`, `setup.captureCharFrame()` и `setup.renderer.destroy()` в `finally`.
  ```tsx
  test("кириллица, CJK и эмодзи не ломают рамку", async () => {
    // <box border width={40} height={8}> с тремя <text>; в кадре индекс правой "│"
    // одинаков во всех строках с текстом (считать по string-width, а не по .length)
  });
  test("вставка многострочного текста приходит целиком", async () => {
    // <textarea>/<input> с onPaste/onInput; setup.mockInput.pasteBracketedText("строка 1\nстрока 2")
    // (или API test-renderer'а из документации) → состояние содержит обе строки
  });
  test("markdown: заголовок, список, жирный, код", async () => {
    // кадр содержит текст заголовка, маркеры списка и строку кода без markdown-разметки
  });
  test("markdown дописывается по частям", async () => {
    // content растёт в 3 шага; последний кадр = кадру полного текста
  });
  test("Ctrl+B, Ctrl+G и Esc доходят до useKeyboard", async () => {});
  test("SelfcheckFrame рисует маркеры", async () => {});
  ```
- [ ] **Step 3: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 4: Реализовать `selfcheck.tsx`, подкоманду и `smoke-tui.sh`.** Скрипт запускает `"$bin" __tui-selfcheck` с пустым stdin, проверяет код 0 и строку `tui-selfcheck ok`. На Windows идёт через bash CI, как остальные смоуки.
- [ ] **Step 5: Прогнать тесты, `bun run check`, `bun run build`, `bun run smoke`, бенчмарк** (`bun apps/luna/test/tui-stream-bench.ts`). Написать отчёт спайка: ответы на 6 вопросов, цифры, настройки JSX, найденные ограничения и решение «идём / не идём».
- [ ] **Step 6: Коммит.** `feat(tui): OpenTUI spike, JSX toolchain and luna __tui-selfcheck`

### Task 2: темы и фон терминала

**Files:**
- Create: `apps/luna/src/ui/themes/{moonlight,daymoon,moonlight-cb,daymoon-cb,ansi-dark,ansi-light}.toml` (байт в байт из `PY/luna/ui/themes/`), `apps/luna/src/ui/themes/index.ts`, `apps/luna/src/ui/termbg.ts`, `apps/luna/src/ui/colors.ts` (hex↔rgb, lerp)
- Test: `apps/luna/test/themes.test.ts`, `apps/luna/test/termbg.test.ts`

**Interfaces:**
- Consumes: `userConfigDir(env)` (как в `config.ts`), `smol-toml`.
- Produces:
  ```ts
  // themes/index.ts
  export const TOKENS: readonly ThemeToken[]; // 20 имён в порядке Python
  export type ThemeToken = "bg" | "panel" | "element" | "border" | "border_subtle" | "text" | "muted" | "strong" | "primary" | "on_primary" | "accent" | "tool" | "code" | "ok" | "warn" | "err" | "add" | "del" | "add_bg" | "del_bg";
  export const READABLE: readonly ThemeToken[]; export const SURFACES: readonly ThemeToken[];
  export const MIN_CONTRAST = 4.5; export const BUILTIN_ORDER: readonly string[];
  export const AUTO = "auto"; export const AUTO_TITLE = "Авто (по фону терминала)";
  export interface ThemeSpec { id: string; title: string; dark: boolean; ansi: boolean; tokens: Readonly<Record<ThemeToken, string>> }
  export interface ThemeSet { themes: ThemeSpec[]; warnings: string[] } // встроенные в BUILTIN_ORDER, затем пользовательские
  export function loadThemes(env: Env): ThemeSet;
  export function resolveTheme(choice: string, opts: { darkTerminal: boolean; env: Env }): { theme: ThemeSpec; warnings: string[] };
  export function contrast(a: string, b: string): number;
  export function contrastIssues(spec: ThemeSpec): string[];
  // termbg.ts
  export function parseOsc11(reply: string): boolean | null;
  export function parseColorfgbg(value: string | undefined): boolean | null;
  export function queryOsc11(opts?: { timeoutMs?: number; io?: TtyIo }): Promise<string | null>;
  export interface TtyIo { isTty(): boolean; setRaw(on: boolean): void; write(bytes: string): void; read(timeoutMs: number): Promise<Uint8Array | null>; flushInput(): void }
  export function detectDark(opts?: { env?: Env; query?: () => Promise<string | null> }): Promise<boolean>; // кэш на процесс
  export function resetTermbgCache(): void;
  ```

**Поведение:**
- **Темы — дословный перенос `PY/luna/ui/themes/__init__.py`:**
  - проверка формата `#rrggbb` и `default|ansi_*`;
  - `extends` берёт `dark` и `ansi` родителя;
  - подтягивание контраста только у пользовательских не-ANSI тем;
  - тексты ошибок и предупреждений — те же русские строки.
- **Отличия от Python:**
  - нет глобального `_warnings` — предупреждения возвращаются в `ThemeSet` / `resolveTheme`;
  - нет `rich_theme` / `textual_theme` — отображение в OpenTUI делается в 5b;
  - нет `active()` / `set_active` — состояние темы живёт в TUI.
- **`termbg`:**
  - `queryOsc11` по умолчанию работает через `process.stdin` / `process.stdout`, только если оба — TTY. Включает raw-режим (`setRawMode(true)`), пишет `\x1b]11;?\x07\x1b[c` и читает до DA1 (`/\x1b\[\?[\d;]*c/`) или таймаута.
  - Если ответа нет, ввод сбрасывается. Raw-режим всегда восстанавливается в `finally`.
  - На Windows без TTY возвращает `null`.
  - `TtyIo` — точка подмены для тестов.

- [ ] **Step 1: Скопировать 6 TOML** (`cp`, проверить `cmp`).
- [ ] **Step 2: Написать падающие тесты** — перенос всех сценариев `PY/tests/test_themes.py`, кроме `rich_*`, `textual_*` и `active_roundtrip`, и всех сценариев `PY/tests/test_termbg.py` через подменённый `TtyIo`:
  - чтение до DA1;
  - таймаут сбрасывает ввод;
  - EOF и ошибка чтения восстанавливают терминал;
  - без TTY — `null`.

  Плюс `test_decision_button_contrast`, если он касается токенов. Плюс Review Focus 5 — один тест, где в каталоге тем лежат все виды брака сразу, а встроенные темы целы.
- [ ] **Step 3: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 4: Реализовать `colors.ts`, `themes/index.ts` и `termbg.ts`.** TOML-файлы читаются с диска рядом с модулем (`import.meta.dir`). В скомпилированном бинарнике файлов рядом нет. Поэтому встроить их через `import … with { type: "text" }` (как `models.toml` ядра — найти и повторить приём) и проверить `bun run build`.
- [ ] **Step 5: Прогнать тесты, `bun run check`, `bun run build`.**
- [ ] **Step 6: Коммит.** `feat(ui): TOML themes and terminal background detection`

### Task 3: `@luna/react` — `SessionStore` (лента одной сессии)

**Files:**
- Create: `packages/react/package.json` (`@luna/react`; deps `@luna/client`, `@luna/protocol` — workspace; `react` 19.2.9 как peer + dev), `packages/react/src/index.ts`, `packages/react/src/session-store.ts`, `packages/react/src/scheduler.ts`
- Modify: `tsconfig.json` не нужен (include уже `packages/*/src`), `biome.json` (`noRestrictedImports`: в `packages/react/**` запрещены `@opentui/*`, `@luna/core`, `node:*`, `bun:*`)
- Test: `packages/react/test/session-store.test.ts`

**Interfaces:**
- Consumes: `LunaClient` (`send`, `decide`, `cancel`, `history`, `attach`, `runCommand`), `TurnEvent`, `ApprovalRequest`, `WireDecision` из `@luna/protocol` / `@luna/client`.
- Produces:
  ```ts
  export type Item =
    | { kind: "user"; id: string; text: string }
    | { kind: "assistant"; id: string; text: string; done: boolean }
    | { kind: "tool"; id: string; callId: string; name: string; preview: string; status: "running" | "ok" | "failed"; detail: string }
    | { kind: "notice"; id: string; level: NoticeLevel; text: string }
    | { kind: "system"; id: string; text: string }; // ответы slash-команд, справка
  export interface SessionView {
    items: readonly Item[];
    busy: boolean;
    thought: string;                    // последняя непустая строка рассуждений
    approvals: readonly ApprovalRequest[];
    usage: Usage | null; cost: number | null;
    todos: readonly Record<string, unknown>[];
    error: string | null;
  }
  export interface Scheduler { schedule(fn: () => void): () => void } // по умолчанию — 33 мс таймер
  export class SessionStore {
    constructor(opts: { client: LunaClient; sessionId: string; workdir: string; scheduler?: Scheduler });
    getSnapshot(): SessionView;          // тот же объект, пока ничего не изменилось
    subscribe(fn: () => void): () => void;
    loadHistory(): Promise<void>;        // client.history → items (перенос render_history)
    send(text: string, opts?: { images?: WireImage[] }): Promise<void>; // стримит ход в items
    cancel(): Promise<void>;
    decide(callId: string, decision: WireDecision): Promise<void>;
    watchOutOfTurn(signal: AbortSignal): Promise<void>; // client.attach → события вне хода
    apply(event: TurnEvent): void;       // редьюсер (публичный для тестов и attach)
    dispose(): void;
  }
  ```

**Поведение** (перенос `_LiveReply` и обработки событий `ChatPane`):
- **Текст и мысли:**
  - `text_delta` дописывает последний незакрытый `assistant`, иначе создаёт новый;
  - `thinking_delta` копится, `thought` — последняя непустая строка; любой текст или инструмент сбрасывает `thought`.
- **Инструменты:**
  - `tool_started` закрывает текущий `assistant` (`done: true`) и добавляет `tool` со статусом `running`;
  - `tool_finished` ставит `ok`/`failed` и `detail`.
- **Уведомления и подтверждения:**
  - `notice` закрывает текущий `assistant` и добавляет `notice`;
  - `approval_needed` добавляет запросы в `approvals`, `decide` убирает решённый.
- **Учёт:**
  - `usage_delta` суммирует usage;
  - `turn_done` выставляет `usage`, `cost`, `busy: false`;
  - `todos` заменяет список.
- **Ошибки и завершение хода:**
  - `error` даёт `notice` уровня `error` и `busy: false`;
  - `cancelled` даёт `notice` уровня `warn` с текстом `прервано` и `busy: false`;
  - поток закончился без финального события (Review Focus 4) — все `running` инструменты становятся `failed` с деталью `прервано`, `busy: false`.
- **Остальные события.** `compacted`, `background_done`, `reload_requested`, `turn_started` — поведение как в Python TUI (перенести из `chat.py` / `app.py`: уведомление или сброс). Неизвестных нет: `switch` с `assertNever`.
- **Пакетирование.** Изменения копятся, подписчики уведомляются через `scheduler` не чаще одного раза за «кадр». `getSnapshot` возвращает новый неизменяемый объект только после изменения: `useSyncExternalStore` требует стабильности.
- **Отправка хода.** `send` добавляет `user`, ставит `busy`, затем `for await` по `client.send(...)` и `apply` каждого события; `ServerError` уходит в `error` и `notice`.

- [ ] **Step 1: Создать пакет и правило Biome.**
- [ ] **Step 2: Написать падающие тесты.** `LunaClient` подменяется своим `fetch`, отдающим SSE, или объектом с теми же методами, через интерфейс `Pick<LunaClient, …>`. Тесты:
  - сценарии `PY/tests/test_tui_chat.py` про ленту: текст до и после инструмента — два блока; мысли; уведомления; подтверждения; история (`render_history`);
  - Review Focus 3: 2000 дельт, ручной `Scheduler` — ≤ 2 уведомления и точный текст;
  - Review Focus 4: оборванный поток;
  - `getSnapshot` стабилен без изменений;
  - `cancel` и `decide` вызывают клиента;
  - `watchOutOfTurn`: `approval_needed` вне хода попадает в `approvals`, `background_done` даёт `notice`.
- [ ] **Step 3: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 4: Реализовать.**
- [ ] **Step 5: Прогнать тесты и `bun run check`.**
- [ ] **Step 6: Коммит.** `feat(react): SessionStore — renderer-independent session state`

### Task 4: `@luna/react` — список сессий, команды и хуки

**Files:**
- Create: `packages/react/src/sessions-store.ts`, `packages/react/src/commands.ts`, `packages/react/src/hooks.ts`
- Modify: `packages/react/src/index.ts`
- Test: `packages/react/test/sessions-store.test.ts`, `packages/react/test/commands.test.ts`, `apps/luna/test/react-hooks.test.tsx` (хуки через `testRender` OpenTUI — первый живой потребитель)

**Interfaces:**
- Consumes: `SessionStore` (задача 3); `LunaClient.listSessions`, `commands`, `deleteSession`, `createSession`.
- Produces:
  ```ts
  export const GROUP_LABELS: Readonly<Record<"today" | "yesterday" | "week" | "older", string>>;
  export interface SessionRow { id: string; title: string; group: string; time: string; running: boolean; raw: Record<string, unknown> }
  export interface SessionGroup { label: string; rows: SessionRow[] }
  export class SessionsStore {
    constructor(opts: { client: LunaClient; workdir: string; scheduler?: Scheduler });
    getSnapshot(): { groups: readonly SessionGroup[]; anyRunning: boolean; error: string | null; loading: boolean };
    subscribe(fn: () => void): () => void;
    refresh(): Promise<void>;
    create(opts?: SessionOptions): Promise<string>;
    remove(id: string): Promise<void>;
  }
  export const FALLBACK_COMMANDS: readonly CommandInfo[];
  export function filterCommands(prefix: string, commands?: readonly CommandInfo[]): Array<{ name: string; help: string }>;
  export function useLunaSession(store: SessionStore): SessionView;
  export function useSessions(store: SessionsStore): ReturnType<SessionsStore["getSnapshot"]>;
  export function useCommands(client: LunaClient, workdir: string): readonly CommandInfo[]; // FALLBACK, пока не пришёл список сервера
  ```

**Поведение:**
- **Группы сессий.**
  - Группировка — по полю `group` сервера, в порядке `today, yesterday, week, older`; неизвестная группа идёт в «Ранее».
  - Время — поле сервера: какое оно в `GET /sessions`, сверить по `apps/luna/src/server/sessions.ts`.
  - Пустые группы не показываются.
  - `anyRunning` — хотя бы одна сессия с `running`.
- **Команды.** `FALLBACK_COMMANDS` — перенос `PY/luna/tui/commands.py`: `HELP` берётся из TS-реестра команд, если он есть в `@luna/protocol`; иначе — статическая таблица того же содержания в `commands.ts`.
- **Ошибки.** `ServerError` уходит в `error` с текстом, как `luna/tui/errors.py` (`readable`). Перенести `readable` в `@luna/react`.

- [ ] **Step 1: Написать падающие тесты.**
  - Перенос `test_tui_sidebars.py` (группы, порядок, бегущая сессия) и `test_tui_commands.py`.
  - `react-hooks.test.tsx`: компонент на `useLunaSession` рисует последний текст. После `store.apply(text_delta)` и тика планировщика кадр обновился. `useCommands` сначала отдаёт `FALLBACK_COMMANDS`, затем список сервера.
- [ ] **Step 2: Запустить тесты.** Ожидается FAIL.
- [ ] **Step 3: Реализовать; `README.md` — короткий раздел про `@luna/react` в «Структуре»; `AGENTS.md` — строки про `packages/react` и `apps/luna/src/ui/`.**
- [ ] **Step 4: Прогнать тесты, `bun run check`, `bun run build`, `bun run smoke`.**
- [ ] **Step 5: Коммит.** `feat(react): sessions list, slash commands and hooks`
