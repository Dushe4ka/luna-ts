# Фаза 5b: экраны TUI — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `luna` без аргументов (и `luna --resume <id>` / `luna --continue`) открывает полноэкранный TUI на OpenTUI + React поверх локального сервера. Он повторяет Python-версию по раскладке, поведению и внешнему виду: сайдбар сессий по дням (Ctrl+B), чат с потоковым Markdown и строками инструментов, поле ввода в рамке со slash-автодополнением, статус-бар под вводом, модалки (подтверждение, выбор, тема с живым просмотром, подтверждение да/нет, ввод ключа), баннер луны, тосты фоновых задач, Ctrl+G / Esc / Ctrl+N.

**Architecture:**
- Всё в `apps/luna/src/tui/`.
- Состояние — из `@luna/react` (`SessionStore`, `SessionsStore`, хуки; фаза 5a), темы — `apps/luna/src/ui/themes` + `termbg` (5a).
- Тема переводится в цвета OpenTUI одним модулем `tui/theme.ts`: роли токенов fg/bg, `RGBA`, `SyntaxStyle` на рендерере. Компоненты берут цвета из React-контекста `ThemeContext`, поэтому смена темы перерисовывает всё.
- Один общий таймер анимации на приложение (`PulseGlyph`). При выключенной анимации его нет.
- Приложение — `LunaApp` (`tui/app.tsx`). Запуск — `tui/run.tsx`: определение фона → тема → `createCliRenderer` → `createRoot(renderer).render(<LunaApp/>)`.
- Подкоманда — в `cli.ts`, ленивым импортом.

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, React 19.2.9, `@opentui/core` / `@opentui/react` 0.9.13 (уже в зависимостях). Новых зависимостей нет.

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md`, раздел «Фаза 5. TUI на OpenTUI»:
- визуальные решения от 2026-11-30;
- приёмка — снапшоты `captureCharFrame` каждого экрана и ручная проверка в Windows Terminal, iTerm, терминале VS Code.

Итоги 5a:
- `docs/superpowers/notes/2026-12-06-opentui-spike.md` (заметки спайка);
- заметки финального ревью 5a в этом плане, раздел «Решения».

Поведенческая и визуальная спецификация — Python `~/Desktop/MyProjects/Обучение/Luna_pi` (только чтение):
- `luna/tui/*.py` и `luna/tui/luna.tcss` (эталон вида: фоны, полосы слева, отступы, ширины);
- `luna/ui/splash.py` (`_WORDMARK`, `_TAGLINE`, градиент), `luna/ui/motion.py`, `luna/ui/diffview.py`, `luna/ui/approve.py` (`describe_action`);
- `luna/cli.py` (`_run_tui_path`, `run_tui`, `_terminal_is_dark`);
- тесты `tests/test_tui_*.py` и `tests/test_cli_tui_entry.py` (162 теста — сценарии переносятся).

## Global Constraints

- **Окружение.**
  - Каталог `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-5b-tui-screens` от `main` (`cf70a32`).
  - `export PATH="$HOME/.bun/bin:$PATH"`.
  - TS strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`).
  - После каждой задачи `bun run check` зелёный. В задачах 1 и 6 — ещё `bun run build` и `bun run smoke`.
  - CI на трёх ОС зелёный перед слиянием.
- **Зависимости** — новых нет.
- **Визуальный паритет с Python** (решения пользователя 2026-11-30 — не менять):
  - раскладка «сайдбар слева (ширина 30, фон `panel`) + чат на всю оставшуюся ширину»; правой колонки нет;
  - инструменты — строками в ленте;
  - статус-бар под полем ввода, внутри колонки чата;
  - блоки выделяются фоном и полосой слева (`border-left: outer` → в OpenTUI рамка только слева, символ `▌`/`▎` или `border={["left"]}` — выбрать по виду, максимально близкому к Textual `outer`);
  - скруглённых рамок нет; рамка только у поля ввода;
  - цвета полос и фонов — дословно из `luna.tcss`: пользователь — `primary`, инструмент бегущий — `muted`, ok — `ok`, ошибка — `err`, модалка подтверждения — `warn`, текущая сессия — `primary` на `element`;
  - тексты интерфейса — русские строки Python дословно («Разрешить», «Разрешить всегда», «Изменить», «Отклонить», «Ключ для …», «Enter сохранить · Esc отмена», «Сегодня» и т. д.).
- **Дизайн-скилы (правило пользователя):**
  - визуальное направление задано брифом и Python-эталоном; frontend-design и ui-ux-pro-max уже применены при планировании (UX: видимый фокус в модалках, уважение reduced motion, одна анимация на экран, стриминг вместо спиннера);
  - перед показом экранов пользователю — `critique` и `polish` (задача 6);
  - менять только то, что в плане; «улучшения» вида — только с вопросом пользователю.
- **Анимация.** Анимирован один элемент — `PulseGlyph` (бегущий инструмент и «думает…»).
  - «Дыхание» цвета — по `luna/ui/motion.py` (`breath`, синус, `period`, `floor`), общий таймер `GLYPH_SECONDS` Python.
  - Выключена при `ui.motion = false`, `NO_MOTION` или `TEXTUAL_ANIMATIONS=none`: глиф тогда статичный.
- **Безопасность.**
  - Ключ в модалке ввода ключа не рендерится, не логируется и не хранится в состоянии дольше отправки (`client.setKey`).
  - Текст команд и диффов выводится как литерал, без разметки.
  - TUI — клиент сервера: доверие папки проверяется до запуска, как `luna run`.
- **Тесты.**
  - `testRender` + `captureCharFrame` (снапшоты строк кадра; для `ansi`-тем и цветов — `captureSpans`).
  - Без сети: сервер Luna в процессе (`createApp` + `FakeProvider`, как `server-*.test.ts`) или подменённый `LunaClient`.
  - Уничтожение рендерера — `act(() => setup.renderer.destroy())`.
  - Esc приходит через ~20 мс: ждать `Bun.sleep(50)`, а не `renderOnce`.
- **Код.** Комментарии и JSDoc по-русски; `assertNever` в `switch` по событиям и эффектам.

## Решения (из спайка и ревью 5a; обязательны)

- **R1. Токены темы → OpenTUI.**
  - `#rrggbb` → `RGBA.fromHex`.
  - `ansi_<name>` → `RGBA.fromIndex(n)`: black 0, red 1, green 2, yellow 3, blue 4, magenta 5, cyan 6, white 7, `bright_*` +8.
  - `default` → `RGBA.defaultForeground()` для текстовых токенов, `RGBA.defaultBackground()` для `bg`/`panel`/`element`/`add_bg`/`del_bg`.
  - Таблица ролей токенов задаётся явно в `tui/theme.ts`.
  - Если имена API в 0.9.13 другие — по `.d.ts`, отметить в отчёте.
- **R2. `SyntaxStyle`** создаётся только при живом рендерере (`useRenderer()`, `renderer.nativeScene`), в хуке. При смене темы старый стиль освобождается (`destroy`/`dispose` по `.d.ts`). Рендерер один на процесс.
- **R3. Порядок запуска.** `detectDark()` вызывается до `createCliRenderer`, затем `resolveTheme` — так два OSC-запроса не конфликтуют. Предупреждения тем показываются тостами после монтирования. `renderer.themeMode` OpenTUI не используется: свой `termbg` уже паритетен с Python.
- **R4. Поле ввода** — `<textarea>`. Enter отправляет, Shift+Enter (или Ctrl+J, если терминал не различает) вставляет перевод строки. Вставка пути к картинке (`.png .jpg .jpeg .gif .webp`, файл внутри проекта) превращается в `@путь ` (Python `ChatInput._on_paste`).
- **R5. `SessionStore` / `SessionsStore`** создаются один раз на сессию (`useMemo` по `sessionId`); `dispose()` — при размонтировании или смене сессии. `LunaClient` — один на приложение (стабильная ссылка для `useCommands`).
- **R6. Наблюдение вне хода.** `store.startWatching()` вызывается:
  - при открытии сессии;
  - когда опрос `/agents` видит у открытой сессии `waiting`-запуск или живую задачу (Python `poll_agents` → `watch_out_of_turn`).

  Ошибки редьюсера в наблюдателе не глотаются молча: `SessionStore` пишет их в `console.error` (через подменяемый `onError`). В TUI `console.error` уходит в лог, не на экран.
- **R7. `/theme`** уже есть в реестре команд TS. В TUI она открывает `ThemeModal` по эффекту `pick_theme` (или `theme`), как Python `_render_command_result`. Если сервер `/theme` не обрабатывает (эффекта нет) — задача 5 добавляет на сервере команду `/theme` с эффектами, как в Python (`luna/commands` `/theme`), и тест. Запись выбора — `ui.theme` в `config.toml` через существующий `setConfigValues`.

## Review Focus

1. **Узкий терминал и ресайз.** На 60×20 и при изменении размера во время стриминга раскладка не ломается: сайдбар скрывается автоматически, если ширина < 80 (как Python? — сверить с `luna.tcss`/`app.py`; если в Python такого нет — сайдбар остаётся, а чат сжимается до минимума 30). Тест (задача 5): `setup.resize(60, 20)` посреди хода — кадр без обрезанных рамок поля ввода, статус-бар виден.
2. **Длинный вывод и прокрутка.** 2000 строк ответа: лента прилипает к низу, пока пользователь не прокрутил вверх. Прокрутка вверх отключает прилипание, новый ход включает его снова. Тест (задача 2).
3. **Модалка поверх стриминга.** Подтверждение приходит, пока ответ ещё печатается. Фокус уходит в модалку, Enter не отправляет сообщение из поля ввода, после ответа фокус возвращается в поле. Тест (задача 4).
4. **Разметка в данных.** Команда `echo "[/]" ${arr[$i]} **x**`, путь с кириллицей, вывод с ANSI-escape: в строке инструмента и в модалке показываются литерально, без интерпретации и без поломки кадра. ESC-последовательности из вывода не уходят в терминал. Тест (задачи 2 и 4).
5. **ANSI-тема и «default».** Тема `ansi-dark` рендерится без исключений; фон блоков — цвет терминала по умолчанию; полосы — индексные цвета. Тест (задача 1) через `captureSpans`.

---

### Task 1: тема, анимация и базовые примитивы

**Files:**
- Create:
  - `apps/luna/src/tui/theme.ts` — роли токенов, `toRgba`, `ThemeContext`, `useTheme`, `useSyntaxStyle`;
  - `apps/luna/src/tui/motion.ts` — `breath`, `motionEnabled` (перенос `luna/ui/motion.py`);
  - `apps/luna/src/tui/pulse.tsx` — `PulseProvider` с одним таймером и `PulseGlyph`;
  - `apps/luna/src/tui/blocks.tsx` — `StripeBlock`: фон + полоса слева, общий для сообщения пользователя, инструмента, модалки и строки сессии.
- Test: `apps/luna/test/tui-theme.test.tsx`, `apps/luna/test/tui-motion.test.ts`

**Interfaces:**
- Consumes: `ThemeSpec`, `ThemeToken`, `TOKENS` (`apps/luna/src/ui/themes`), `RGBA`, `SyntaxStyle` (`@opentui/core`), `useRenderer` (`@opentui/react`).
- Produces:
  ```ts
  export type TokenRole = "fg" | "bg";
  export const TOKEN_ROLES: Readonly<Record<ThemeToken, TokenRole>>;
  export function toRgba(value: string, role: TokenRole): RGBA;
  export interface TuiTheme { spec: ThemeSpec; color: Readonly<Record<ThemeToken, RGBA>> }
  export function buildTuiTheme(spec: ThemeSpec): TuiTheme;
  export const ThemeContext: React.Context<TuiTheme>;
  export function useTheme(): TuiTheme;
  export function useSyntaxStyle(): SyntaxStyle | null; // по теме; старый освобождается
  export function breath(elapsedSec: number, periodSec: number, low: string, high: string, opts?: { floor?: number }): string;
  export function motionEnabled(env: Env, setting: boolean): boolean;
  export function PulseProvider(props: { enabled: boolean; children: React.ReactNode }): React.ReactElement;
  export function PulseGlyph(props: { label: string; glyph?: string }): React.ReactElement;
  export function StripeBlock(props: { stripe: ThemeToken; background?: ThemeToken; children: React.ReactNode }): React.ReactElement;
  ```

- [ ] **Step 1: Написать падающие тесты.**
  - `toRgba` для `#rrggbb`, всех `ansi_*` из 6 тем и `default` в обеих ролях (Review Focus 5).
  - `buildTuiTheme` для каждой встроенной темы без исключений.
  - `breath` — перенос тестов Python `motion` (`tests/test_motion*.py`, если есть, иначе по docstring: `period/4` — гребень `high`, ANSI — `high`).
  - `motionEnabled` — три выключателя.
  - `PulseGlyph`: при `enabled=false` кадр не меняется между `renderOnce`; при `true` цвет глифа меняется (подменённое время).
  - `StripeBlock`: в кадре полоса слева на каждой строке блока, фон блока — `panel` (`captureSpans`).
  - `ansi-dark`: кадр рендерится, фон — default.
- [ ] **Step 2: Запустить.** Ожидается FAIL.
- [ ] **Step 3: Реализовать** (R1, R2; документация OpenTUI — context7 `/websites/opentui`).
- [ ] **Step 4: `bun run check`, `bun run build`.**
- [ ] **Step 5: Коммит.** `feat(tui): theme colors, motion and stripe blocks`

### Task 2: лента чата

**Files:**
- Create:
  - `apps/luna/src/tui/transcript.tsx` — `Transcript` по `SessionView.items`: прокрутка, прилипание к низу;
  - `apps/luna/src/tui/messages.tsx` — `UserMessage`, `LunaMessage` (markdown со `SyntaxStyle`), `SystemMessage`, `NoticeRow`, `ThoughtLine`, `ThinkingRow`;
  - `apps/luna/src/tui/tool-row.tsx`;
  - `apps/luna/src/tui/banner.tsx` — луна и вордмарк;
  - `apps/luna/src/tui/text.ts` — `literal(text)`: убрать ESC/управляющие символы, кроме `\n` и `\t`.
- Test: `apps/luna/test/tui-transcript.test.tsx`, `apps/luna/test/tui-banner.test.tsx`

**Interfaces:**
- Consumes: `SessionView`, `Item` (`@luna/react`); `useTheme`, `useSyntaxStyle`, `PulseGlyph`, `StripeBlock` (задача 1).
- Produces:
  ```ts
  export function Transcript(props: { view: SessionView; banner?: boolean }): React.ReactElement;
  export function ToolRow(props: { item: Extract<Item, { kind: "tool" }>; startedAt?: number }): React.ReactElement;
  export function LunaBanner(props: { version: string }): React.ReactElement;
  export function literal(text: string): string;
  ```

**Поведение** (перенос `chat.py` `_LiveReply` и `render_history`, `tool_row.py`, `banner.py`):
- **`ToolRow`.** Пока работает — `PulseGlyph` с подписью `name  «preview»`. После завершения:
  - строка `✓`/`✗` (цвета `ok`/`err`) + имя жирным + `  «preview»` (`muted`);
  - строка `  └ detail · 1.2s`: длительность только у живых, у истории её нет;
  - полоса `muted`/`ok`/`err`.
- **Индикатор работы.** Пока `busy` и нет текста, показывается `ThinkingRow` (пульсирующий глиф). Под ним `ThoughtLine` (`thought`, приглушённо).
- **Баннер.** Луна — поле расстояний (`_ROWS 13`, `_COLS 31`, `_ASPECT 2.05`, полосы `█▓▒░`, свет сверху слева), цвета `strong`→`border`, для ANSI — половины. Затем вордмарк `_WORDMARK` с градиентом `primary, strong, accent, primary`, `_TAGLINE` и версия — как `banner.py` / `splash.py`.
- **Прилипание и литералы.** Прилипание к низу — Review Focus 2. Все тексты данных — через `literal` (Review Focus 4).

- [ ] **Step 1: Написать падающие тесты.**
  - Снапшоты кадров 80×24 для: сообщения пользователя; ответа с markdown; текста → инструмента → текста (два блока); инструмента бегущего, ok и с ошибкой (`└ detail · 0.0s`); уведомлений каждого уровня; истории (`render_history`).
  - Баннер на тёмной и светлой теме: строки луны совпадают со строками Python-баннера. Сгенерировать эталон один раз скриптом через `python3 -c` из `Luna_pi` и положить в `apps/luna/test/fixtures/banner-*.txt`.
  - Review Focus 2 (прокрутка) и Review Focus 4 (литералы и ESC).
- [ ] **Step 2: Запустить.** Ожидается FAIL.
- [ ] **Step 3: Реализовать.**
- [ ] **Step 4: `bun run check`.**
- [ ] **Step 5: Коммит.** `feat(tui): chat transcript, tool rows and the moon banner`

### Task 3: поле ввода, автодополнение, статус-бар, сайдбар

**Files:**
- Create:
  - `apps/luna/src/tui/input.tsx` — `ChatInput` (textarea в рамке, R4) и `Autocomplete`;
  - `apps/luna/src/tui/status-bar.tsx` — `formatStatusLine` (перенос) и `StatusBar`;
  - `apps/luna/src/tui/sidebar.tsx` — `SessionsSidebar`, `shortPath`.
- Test: `apps/luna/test/tui-input.test.tsx`, `apps/luna/test/tui-status-bar.test.ts`, `apps/luna/test/tui-sidebar.test.tsx`

**Interfaces:**
- Consumes: `filterCommands`, `useCommands`, `useSessions`, `SessionsStore` (`@luna/react`); задача 1.
- Produces:
  ```ts
  export function ChatInput(props: { workdir: string; commands: readonly CommandInfo[]; busy: boolean; focused: boolean;
    onSubmit(text: string): void; onCancel(): void }): React.ReactElement;
  export function formatStatusLine(s: { model: string; provider: string; costUsd: number; usageSummary: string;
    contextFile: string | null; planMode: boolean; undoDepth: number; pinned: number }): string;
  export function StatusBar(props: Parameters<typeof formatStatusLine>[0]): React.ReactElement;
  export function shortPath(path: string, width: number, home?: string): string;
  export function SessionsSidebar(props: { store: SessionsStore; workdir: string; currentId: string;
    focused: boolean; onSelect(id: string): void; onNew(): void }): React.ReactElement;
  ```

**Поведение:**
- **Автодополнение** (перенос `chat.py` `on_input_changed` / `on_key` / `_accept_highlighted_command`):
  - список появляется, только когда строка начинается с `/`; до 10 строк; первая выделена;
  - Up/Down — по списку, Tab/Enter — подставить, Esc — закрыть;
  - Esc без списка во время хода — `onCancel`.
- **Во время хода** разрешены только `/help`, `/clear`, `/exit`, `/quit` и команды вида `read` (`_allowed_while_busy`). Остальное — тост «Дождитесь окончания ответа…» (текст Python).
- **Статус-бар.** `formatStatusLine` дословно повторяет Python (`model (provider)`, «модель по умолчанию», `$0.00`, `@file`, `plan: on|off`, `pinned: n`, `undo: n`, разделитель ` · `).
- **Сайдбар:**
  - заголовок `◐ <имя папки>`, путь `shortPath(…, 28)`;
  - строка `+ новая сессия`;
  - группы по дням, затем строки: название слева, время справа; `●` — бегущая, `◌` — фоновая (по `raw.background`); текущая — фон `element` + полоса `primary`;
  - Up/Down/Enter при фокусе;
  - всё по `sidebar_sessions.py` и `luna.tcss`.

- [ ] **Step 1: Написать падающие тесты.** Перенос:
  - `test_tui_commands.py` (UI-часть), `test_tui_status_bar.py`, `test_tui_sidebars.py`;
  - вставки картинки и текста из `test_tui_chat.py`.

  Плюс:
  - Enter / Shift+Enter (R4);
  - снапшоты кадров поля ввода со списком;
  - сайдбар с тремя группами и текущей сессией.
- [ ] **Step 2: Запустить.** Ожидается FAIL.
- [ ] **Step 3: Реализовать.**
- [ ] **Step 4: `bun run check`.**
- [ ] **Step 5: Коммит.** `feat(tui): chat input with slash autocomplete, status bar and sessions sidebar`

### Task 4: модалки

**Files:**
- Create:
  - `apps/luna/src/tui/modals/approval.tsx` — `ApprovalModal`;
  - `apps/luna/src/tui/modals/choice.tsx` — `ChoiceModal` и `ThemeModal`;
  - `apps/luna/src/tui/modals/confirm.tsx`;
  - `apps/luna/src/tui/modals/key.tsx`;
  - `apps/luna/src/tui/modals/layer.tsx` — `ModalLayer`: стек модалок, перехват фокуса и клавиш, затемнение фона, если OpenTUI это умеет; иначе — без затемнения.
  - `apps/luna/src/tui/diff.tsx` — перенос `luna/ui/diffview.py`.
  - `apps/luna/src/tui/describe.ts` — перенос `describe_action`, если его ещё нет в TS. Сначала поискать: `luna run` в 4b печатает подтверждения — переиспользовать.
- Test: `apps/luna/test/tui-modals.test.tsx`

**Interfaces:**
- Consumes: `ApprovalRequest`, `WireDecision`; `checkRuleSafe`, `suggestRule` из `@luna/core` (приложению разрешено); `loadThemes`; задача 1.
- Produces:
  ```ts
  export function ApprovalModal(props: { request: ApprovalRequest; onDecide(d: WireDecision): void }): React.ReactElement;
  export function ChoiceModal(props: { title: string; items: readonly { value: string; label: string }[]; current?: string;
    filter?: boolean; onPick(value: string | null): void; onHighlight?(value: string): void }): React.ReactElement;
  export function ThemeModal(props: { current: string; onPreview(id: string): void; onPick(id: string | null): void }): React.ReactElement;
  export function ConfirmModal(props: { question: string; onAnswer(yes: boolean): void }): React.ReactElement;
  export function KeyModal(props: { need: { provider: string; env_var?: string; path?: string; hint?: string };
    save(key: string): Promise<void>; onDone(saved: boolean): void }): React.ReactElement;
  export function ModalLayer(props: { children: React.ReactNode }): React.ReactElement;
  ```

**Поведение** — дословно Python (`approval_modal.py`, `pickers.py`, `key_modal.py`):
- **`ApprovalModal`:**
  - кнопки «Разрешить», «Разрешить всегда», «Изменить» (только для `execute`), «Отклонить»; Tab и стрелки — между кнопками; видимый фокус (UX);
  - подсказка «Будет сохранено: …» или «правило не будет сохранено (небезопасно)»;
  - «Изменить» показывает поле с командой. Enter — `{type:"edit", args}`; пустая команда — «Команда пуста — …»; Esc — назад к кнопкам;
  - отказ — `{type:"reject", message:"rejected in TUI"}`;
  - дифф `edit_file` — цветами темы; длинное тело прокручивается, кнопки остаются на экране;
  - полоса `warn`, фон `element`.
- **`ChoiceModal`:** фильтр по вводу, текущее значение отмечено, Esc → `null`.
- **`ThemeModal`:** первая строка — «Авто (по фону терминала)», затем темы. Выделение — живой просмотр (`onPreview`), Esc возвращает прежнюю.
- **`KeyModal`:** поле с маской. После `save` поле очищается. Ошибка сервера — строкой в модалке, модалка не закрывается. Ключ никуда не попадает (тест: после сохранения нет ни в кадре, ни в состоянии).

- [ ] **Step 1: Написать падающие тесты.** Перенос `test_tui_approval_modal.py`, `test_tui_key_modal.py`, `test_tui_themes.py` (модальная часть) и пикеров. Плюс Review Focus 3 (модалка поверх стриминга) и Review Focus 4 (литералы в модалке).
- [ ] **Step 2: Запустить.** Ожидается FAIL.
- [ ] **Step 3: Реализовать.**
- [ ] **Step 4: `bun run check`.**
- [ ] **Step 5: Коммит.** `feat(tui): approval, choice, theme, confirm and key modals`

### Task 5: приложение `LunaApp`

**Files:**
- Create:
  - `apps/luna/src/tui/app.tsx` — `LunaApp`: раскладка, фокус, клавиши, команды и эффекты, опрос `/agents`, тосты, смена сессии;
  - `apps/luna/src/tui/toasts.tsx`.
- Modify: при необходимости `apps/luna/src/commands/*` — `/theme` (R7).
- Test: `apps/luna/test/tui-app.test.tsx` — реальный сервер в процессе (`createApp` + `makeSessionBuild` с `FakeProvider`) и настоящий `LunaClient` через `fetch` приложения Hono. Приём — как в `server-turn-flow.test.ts`.

**Interfaces:**
- Consumes: задачи 1–4; `SessionStore`, `SessionsStore`, `useLunaSession`, `useSessions`, `useCommands` (`@luna/react`); `LunaClient`.
- Produces:
  ```ts
  export interface LunaAppProps { client: LunaClient; workdir: string; sessionId: string; provider: string; model: string | null;
    themeChoice: string; darkTerminal: boolean; motion: boolean; env: Env; themeWarnings?: readonly string[] }
  export function LunaApp(props: LunaAppProps): React.ReactElement;
  ```

**Поведение** — перенос `app.py` и `chat.py`:
- **Клавиши:**
  - Ctrl+B — скрыть или показать сайдбар;
  - Ctrl+N — новая сессия;
  - Ctrl+G — текст поля отправляется в фон (`client.background`), тост;
  - Esc — отмена хода;
  - Tab — фокус между сайдбаром и вводом.
- **Слэш-команды** идут через `client.runCommand`. Результат:
  - текст — `SystemMessage`;
  - тост, если команда выполнялась во время хода;
  - эффекты:
    - `theme` — применить и запомнить;
    - `pick_theme` — открыть `ThemeModal`;
    - `need_key` — открыть `KeyModal`;
    - `session` — переключиться на сессию;
    - `reload_after_turn` — передать в следующий `send`;
    - `clear` — очистить ленту;
    - `exit` — выйти.

  Набор эффектов — по TS `commands/base.ts`; `switch` с `assertNever` по известным именам.
- **Опрос `/agents`** раз в 3 с, пока что-то живо или только что запущено (`_tick`, `poll_agents`):
  - тосты «Фоновая сессия «…» завершена|ошибка|отменена» и «… больше не отслеживается»;
  - тосты задач;
  - перечитывание истории открытой сессии, когда она простаивает;
  - `startWatching()` по R6.
- **Смена сессии** из сайдбара:
  - `dispose` старого `SessionStore`, новый, `loadHistory`, `startWatching`;
  - во время хода смена запрещена (тост).
- **Тосты.** Справа сверху, до 3 сразу, исчезают через 4 с; уровни `info`/`warn`/`error` с полосой цвета уровня. Предупреждения тем (R3) — тостами при старте.
- **Ресайз и узкий терминал** — Review Focus 1.

- [ ] **Step 1: Написать падающие тесты.** Перенос `test_tui_app.py` и `test_tui_background.py` (тосты, опрос, перечитывание истории, наблюдение), а также переключения тем из `test_tui_themes.py`. Плюс:
  - сквозной ход: ввод «привет» → Enter → ответ `FakeProvider` в кадре → статус-бар со стоимостью;
  - подтверждение `write_file` через модалку → файл записан;
  - `/theme` → модалка → выбор «Дневная луна» → цвета кадра сменились, `ui.theme` записан;
  - Ctrl+B;
  - Review Focus 1.
- [ ] **Step 2: Запустить.** Ожидается FAIL.
- [ ] **Step 3: Реализовать.**
- [ ] **Step 4: `bun run check`.**
- [ ] **Step 5: Коммит.** `feat(tui): LunaApp — layout, keys, commands, background polling and toasts`

### Task 6: запуск `luna`, документация, critique и polish

**Files:**
- Create: `apps/luna/src/tui/run.tsx` — `runTui(argv, deps)`
- Modify:
  - `apps/luna/src/cli.ts`: `luna` без аргументов, `luna --resume <id>`, `luna --continue` → `runTui`; в `USAGE` строка `luna [--resume ID | --continue] [--provider NAME] [--model ID]`;
  - `README.md` — раздел «TUI»: клавиши, темы, `ui.motion`, `NO_MOTION`, отличия от Python;
  - `AGENTS.md` — `apps/luna/src/tui/`;
  - `docs/superpowers/specs/…` — отметка о фазе 5.
- Test: `apps/luna/test/cli-tui-entry.test.ts` (перенос `test_cli_tui_entry.py`)

**Поведение** — перенос `_run_tui_path` и `run_tui`:
- **Проверки до запуска:**
  - stdin и stdout — TTY, иначе `luna: the TUI needs a terminal; use luna run "…"` и код 2;
  - доверие папки (`ensureTrusted`);
  - провайдер, модель и ключ проверяются заранее (`buildProvider`), ошибка — `luna: <message>` и код 2.
- **Сессия:**
  - `--resume`/`--continue` — выбор сессии, как у `luna run` / `sessions` (переиспользовать существующий резолвер; если его нет — перенести `_resolve_resume`);
  - иначе — новая сессия через `client.createSession`.
- **Запуск:**
  - `ensureRunning` (сервер, как у `luna run`);
  - `detectDark` → `resolveTheme` → `createCliRenderer({ exitOnCtrlC: false, … })` → `createRoot(renderer).render(<LunaApp …/>)`;
  - ждать выхода;
  - `renderer.destroy()`; терминал восстановлен.
- **Выход:** код 0; Ctrl+C дважды — выход 130.
- **Самопроверка.** `__tui-selfcheck` дополнительно рендерит `LunaApp` с подменённым клиентом на 80×24 (смоук сборки экранов).

- [ ] **Step 1: Написать падающие тесты** (перенос `test_cli_tui_entry.py`: не-TTY, недоверенная папка, плохой провайдер, `--resume` неизвестной сессии, `--continue` без сессий).
- [ ] **Step 2: Реализовать, обновить README, AGENTS.md и спеку.**
- [ ] **Step 3: `bun run check`, `bun run build`, `bun run smoke`.**
- [ ] **Step 4: Снять кадры для critique/polish.**
  - Скрипт `apps/luna/test/tui-frames.ts` (не тест) печатает кадры `captureCharFrame` всех экранов на тёмной и светлой теме в `docs/superpowers/notes/2026-12-06-tui-frames.md`: пустой старт с баннером, ход с инструментами, модалка подтверждения, тема, ключ, сайдбар с группами, узкий терминал.
  - Скилы `critique` и `polish` по этим кадрам прогоняет **контроллер** (инструмент Skill, правило пользователя) после задачи. Найденное в пределах решений Python исправляется отдельным коммитом; то, что меняет решения, уходит пользователю вопросом.
- [ ] **Step 5: Коммит.** `feat(tui): luna opens the TUI; docs`
