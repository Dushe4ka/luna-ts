# Luna Desktop D1b: приложение — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Electron-приложение `apps/desktop` для Windows и macOS: окно «Мастерской» с проектами,
«Личным», параллельными задачами, лентой, подтверждениями, настройками, мастером первого запуска,
уведомлениями — поверх сервера `luna`, со сборками `.dmg` / `.exe` / `.zip` и e2e-проверкой в CI.

**Architecture:** главный процесс Electron находит или запускает сервер `luna` (бинарник внутри
приложения) и отдаёт окну адрес и токен через preload; окно — React 19 на `@luna/client` и
`@luna/react` (`ProjectsStore`, `SessionStore`), протокол v1 из D1a. Агент живёт только на
сервере. Визуал — токены Luna Desktop без изменений.

**Tech Stack:** Bun 1.4.2 (монорепо, тесты), Electron, electron-vite, Vite, React 19,
electron-builder, Playwright (Electron), happy-dom + Testing Library, `@fontsource-variable/inter`.
Точные версии фиксирует Task 1 (см. Global Constraints).

**Spec:** `docs/superpowers/specs/2026-12-08-luna-desktop-design.md` (разделы «Архитектура»,
«D1: приложение», «Сборка и распространение», «Ошибки», «Проверка»). D1a уже в `main`
(PR #12): сервер, протокол (`packages/protocol/src/desktop.ts`), `LunaClient`, `ProjectsStore`.

## Global Constraints

- Перед любой командой: `export PATH="$HOME/.bun/bin:$PATH"`. Проверки репозитория:
  `bun run check` (tsc + biome + тесты) зелёный перед каждым коммитом задачи.
- Новые зависимости — только в `apps/desktop` (и `playwright`/`@playwright/test`,
  `happy-dom`, `@testing-library/react` как dev там же); версии **точные** (без `^`/`~`),
  не моложе двух недель на момент установки; перед выбором версии/API — context7.
  Ориентир (как в `Luna_desktop/apps/desktop/package.json`): electron 44.x, electron-vite 6.x,
  electron-builder 26.x, vite 8.x, `@vitejs/plugin-react` 6.x, react/react-dom 19.x.
- Безопасность окна (спека): `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`;
  токен сервера приходит через preload, не пишется в DOM и логи; CSP: `connect-src` — только
  адрес локального сервера; внешние ссылки открываются системным браузером (в офлайне — не
  открываются, а копируются).
- Визуал: токены Luna Desktop (`/Users/pavelgolubinec/Desktop/MyProjects/Обучение/Luna_desktop/apps/desktop/src/renderer/src/styles/tokens.css`)
  переносятся как есть: обе палитры, радиусы, стекло, тени, `--full-access`; компоненты без
  литералов цвета; контраст текста ≥ 4.5:1; шрифт Inter и иконки — внутри приложения.
- Сеть: приложение само в интернет не ходит (кроме того, что делает сервер по настройкам);
  ни одного внешнего ресурса в окне.
- Тесты не ходят в сеть и не трогают настоящий `~/.config/luna`, `~/Documents`; e2e — с
  временными `HOME`/`XDG_*`/`APPDATA`/`LUNA_PERSONAL_DIR` и поддельным OpenAI-совместимым
  сервером на `127.0.0.1`.
- Платформы: Windows и macOS обязательны (CI собирает и гоняет e2e на обеих); Linux — сборка
  не требуется, но `bun run check` на Linux зелёный.
- Тексты интерфейса — по-русски, как в макетах; комментарии в коде — по-русски.
- Каждый коммит заканчивается строкой `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Существующие клиенты (TUI, `luna run`, ACP) не меняют поведение.

## Review Focus

1. Сервер `luna` уже запущен другой версией (например, TUI из старой сборки) и в нём идут
   задачи — окно не убивает его, показывает «Работает другая версия Luna (X)…» с «Повторить»
   (тест — Task 2).
2. Окно закрыли, пока идут задачи: на macOS приложение в доке, на Windows — в трее, сервер и
   задачи живут; повторный запуск приложения не создаёт второе окно/второй сервер (тест — Task 10).
3. Сервер упал посреди работы — баннер «Связь с Luna потеряна», один автоматический перезапуск,
   задачи получают `error` (сервер это уже делает); второй подряд сбой — экран ошибки с путём
   к логу (тест — Task 2, Task 3).
4. Пути с кириллицей и пробелами (проект `~/Мои проекты/сайт`, «Документы» на Windows) —
   добавление проекта, задача, «Личное» работают (тест — Task 12 e2e).
5. Узкое окно 720 px: сайдбар сворачивается, поле ввода и кнопки не обрезаются, модалки
   помещаются (тест — Task 5, скриншоты Task 13).

---

## File Structure

| Путь | Ответственность |
|---|---|
| `apps/desktop/package.json`, `electron.vite.config.ts`, `tsconfig.*.json`, `electron-builder.yml` | пакет и сборка |
| `apps/desktop/src/main/index.ts` | запуск: single-instance, окно, сервер, IPC, трей/док, уведомления |
| `apps/desktop/src/main/window.ts` | создание окна, безопасные `webPreferences`, CSP, внешние ссылки, размер/положение |
| `apps/desktop/src/main/server.ts` | найти/запустить `luna`, следить, перезапуск, остановка |
| `apps/desktop/src/main/ipc.ts` | обработчики IPC (выбор папки, открыть папку, файлы для `@`, уведомления) |
| `apps/desktop/src/main/notify.ts` | подписка на `/stream` в главном процессе → системные уведомления |
| `apps/desktop/src/main/lifecycle.ts` | закрытие окна при идущих задачах, трей (Windows), док (macOS), выход |
| `apps/desktop/src/preload/index.ts` | мост `window.luna` |
| `apps/desktop/src/shared/bridge.ts` | типы моста (общие для main/preload/renderer) |
| `apps/desktop/src/renderer/` | React: `main.tsx`, `App.tsx`, `styles/`, `components/`, `views/`, `state/` |
| `apps/luna/src/cli/server.ts` (новый) | `luna server ensure --json` |
| `apps/luna/src/server/permissions.ts` (новый) | `GET/PUT /permissions` (правила пользователя) |
| `apps/desktop/e2e/` | Playwright e2e |
| `.github/workflows/ci.yml`, `.github/workflows/release.yml` | CI десктопа и релизы по тегу |

---

### Task 1: каркас `apps/desktop`

**Files:**
- Create: `apps/desktop/package.json`, `apps/desktop/electron.vite.config.ts`,
  `apps/desktop/tsconfig.node.json`, `apps/desktop/tsconfig.web.json`,
  `apps/desktop/src/main/index.ts`, `apps/desktop/src/main/window.ts`,
  `apps/desktop/src/preload/index.ts`, `apps/desktop/src/shared/bridge.ts`,
  `apps/desktop/src/renderer/index.html`, `apps/desktop/src/renderer/src/main.tsx`,
  `apps/desktop/src/renderer/src/App.tsx`
- Modify: корневой `tsconfig.json` (исключить `apps/desktop` — у него свои tsconfig с
  `jsxImportSource: "react"`), корневой `package.json` (`typecheck` включает tsconfig
  десктопа; скрипты `desktop:dev`, `desktop:build`; `trustedDependencies: ["electron"]`),
  `biome.json` при необходимости
- Test: `apps/desktop/test/window.test.ts`

**Interfaces:**
- Produces:
  - `secureWebPreferences(preloadPath: string): Electron.WebPreferences` — `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`, `spellcheck: false`
  - `cspFor(serverOrigin: string | null): string` — `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' <serverOrigin>; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`
  - `isExternalUrl(url: string): boolean` — не `file:`/`app:`/origin окна
  - `apps/desktop/src/shared/bridge.ts`: `export interface LunaBridge { server(): Promise<ServerConnection>; onServerState(cb: (s: ServerState) => void): () => void; }` и типы `ServerConnection = { url: string; token: string; version: string }`, `ServerState = { kind: "starting" } | { kind: "ready"; url: string } | { kind: "lost"; retrying: boolean } | { kind: "failed"; message: string; logPath: string } | { kind: "busy-other"; version: string }`

- [ ] **Step 1: Write the failing test**

```ts
// apps/desktop/test/window.test.ts
import { describe, expect, test } from "bun:test";
import { cspFor, isExternalUrl, secureWebPreferences } from "../src/main/window.ts";

describe("окно", () => {
  test("безопасные webPreferences", () => {
    const p = secureWebPreferences("/x/preload.js");
    expect(p).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, preload: "/x/preload.js" });
  });
  test("CSP пускает соединения только к своему серверу", () => {
    const csp = cspFor("http://127.0.0.1:51234");
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:51234");
    expect(csp).not.toContain("https:");
    expect(csp).toContain("object-src 'none'");
    expect(cspFor(null)).toContain("connect-src 'self';");
  });
  test("внешние ссылки", () => {
    expect(isExternalUrl("https://example.com")).toBe(true);
    expect(isExternalUrl("mailto:a@b.c")).toBe(true);
    expect(isExternalUrl("file:///app/index.html")).toBe(false);
  });
});
```

- [ ] **Step 2:** `bun test apps/desktop/test/window.test.ts` — FAIL (нет модуля).
- [ ] **Step 3:** установить зависимости (точные версии, context7 для API electron-vite и
  Electron), реализовать `window.ts`, минимальный `index.ts` (одно окно 1100×760, минимум
  720×520, `titleBarStyle: "hiddenInset"` на macOS), preload с пустым мостом-заглушкой,
  `App.tsx` — экран «Luna запускается…». `electron.vite.config.ts`: preload собирается одним
  бандлом (`externalizeDeps: false`, sandbox); renderer — `@vitejs/plugin-react`; workspace-пакеты
  (`@luna/client`, `@luna/react`, `@luna/protocol`) бандлятся (не externals).
- [ ] **Step 4:** `bun test apps/desktop/test/window.test.ts` PASS; `bun run --cwd apps/desktop build`
  собирает `out/`; `bun run check` PASS; вручную `bun run desktop:dev` открывает окно.
- [ ] **Step 5: Commit** `feat(desktop): electron scaffold with secure window defaults`

---

### Task 2: сервер рядом — `luna server ensure --json` и `main/server.ts`

**Files:**
- Create: `apps/luna/src/cli/server.ts`; Modify: `apps/luna/src/cli.ts` (подкоманда), `apps/luna/src/server/run.ts` (опция `refuseBusyRestart`)
- Create: `apps/desktop/src/main/server.ts`
- Test: `apps/luna/test/cli-server.test.ts`, `apps/desktop/test/server.test.ts`

**Interfaces:**
- Consumes: `ensureRunning(opts)` (`apps/luna/src/server/run.ts`), `readTokenFile`, `PROTOCOL_VERSION`.
- Produces:
  - CLI `luna server ensure --json`: печатает одну строку JSON и выходит:
    `{"ok":true,"url":"http://127.0.0.1:PORT","token":"…","version":"0.0.1","protocol":1,"started":true|false}`
    или `{"ok":false,"error":"busy_other_version","version":"<версия работающего>"}`
    или `{"ok":false,"error":"<текст>"}` (код выхода 1). Работающий сервер другой версии
    **без** идущих сессий перезапускается (как сейчас); **с** идущими (`running` в
    `GET /sessions?all=1` или живые фоновые) — не трогается, ответ `busy_other_version`.
  - `apps/desktop/src/main/server.ts`:
    `export class ServerSupervisor { constructor(opts: { binary: string[]; env: NodeJS.ProcessEnv; spawn?: SpawnFn; onState: (s: ServerState) => void; logPath: string }); start(): Promise<ServerConnection | null>; healthLoop(): void; stopIfOurs(running: () => Promise<boolean>): Promise<void> }`
    — запускает `binary + ["server","ensure","--json"]`, разбирает JSON; `onState` получает
    `starting`/`ready`/`busy-other`/`failed`; `healthLoop` раз в 5 с `GET /health`, при
    недоступности — `lost`, один перезапуск через `start()`, второй сбой подряд — `failed`.
  - `binaryFor(isPackaged: boolean, resourcesPath: string, repoRoot: string): string[]` —
    упакованное: `<resources>/luna/luna(.exe)`; разработка: `["bun", "<repo>/apps/luna/src/cli.ts"]`.
  - Окружение сервера: `LUNA_PERSONAL_DIR = <app.getPath("documents")>/Luna`.

- [ ] **Step 1: tests**

```ts
// apps/luna/test/cli-server.test.ts — каркас makeEnv из support/server.ts
test("ensure --json запускает сервер и печатает url/token", async () => {
  const out = await runCli(["server", "ensure", "--json"], env); // вспомогательная из cli.test.ts
  const json = JSON.parse(out.stdout.trim());
  expect(json).toMatchObject({ ok: true, protocol: 1 });
  expect(json.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(typeof json.token).toBe("string");
});
test("другая версия с идущей задачей — busy_other_version, процесс жив", async () => {
  // поднять сервер, начать ход с медленным FakeProvider, подменить fingerprint (опция теста),
  // ensure --json → {ok:false, error:"busy_other_version"}; pid прежнего сервера жив
});
test("другая версия без задач — перезапуск (started:true)", async () => {});
```

```ts
// apps/desktop/test/server.test.ts
test("ready: состояние и соединение из JSON", async () => {
  const states: string[] = [];
  const sup = new ServerSupervisor({ binary: ["luna"], env: {}, logPath: "/tmp/l.log",
    spawn: fakeSpawn('{"ok":true,"url":"http://127.0.0.1:1","token":"t","version":"0.0.1","protocol":1,"started":true}'),
    onState: (s) => states.push(s.kind) });
  expect(await sup.start()).toEqual({ url: "http://127.0.0.1:1", token: "t", version: "0.0.1" });
  expect(states).toEqual(["starting", "ready"]);
});
test("busy_other_version → состояние busy-other с версией", async () => {});
test("ошибка запуска → failed с путём к логу", async () => {});
test("потеря связи: lost(retrying) → один перезапуск → ready; второй сбой подряд → failed", async () => {});
test("binaryFor: упакованное и разработка, .exe на Windows", () => {});
```

- [ ] **Step 2–4:** RED → реализация → GREEN; `bun run check`.
- [ ] **Step 5: Commit** `feat: luna server ensure --json; desktop server supervisor`

---

### Task 3: мост preload и запуск окна

**Files:**
- Modify: `apps/desktop/src/shared/bridge.ts`, `apps/desktop/src/preload/index.ts`, `apps/desktop/src/main/index.ts`
- Create: `apps/desktop/src/main/ipc.ts`, `apps/desktop/src/renderer/src/state/connection.ts`, `apps/desktop/src/renderer/src/views/Connecting.tsx`
- Test: `apps/desktop/test/ipc.test.ts`, `apps/desktop/test/renderer/connecting.test.tsx`, `apps/desktop/test/renderer/setup.ts` (happy-dom регистрация на файл)

**Interfaces:**
- Produces (`LunaBridge` целиком):
  ```ts
  export interface LunaBridge {
    server(): Promise<ServerConnection>;
    onServerState(cb: (s: ServerState) => void): () => void;
    retryServer(): Promise<void>;
    pickFolder(): Promise<string | null>;
    openPath(path: string): Promise<void>;          // «Показать в папке»
    openExternal(url: string): Promise<"opened" | "copied">; // офлайн → копирует
    listFiles(workdir: string, prefix: string): Promise<string[]>; // для @, до 50, только внутри workdir
    platform: "darwin" | "win32" | "linux";
  }
  ```
  `window.luna: LunaBridge` (через `contextBridge.exposeInMainWorld`); каналы IPC — константы в `bridge.ts`.
  - `connection.ts`: `useConnection(): { state: ServerState; client: LunaClient | null }` — создаёт `LunaClient` из `server()`; закрывает при смене состояния.
  - `Connecting.tsx` — экраны `starting` («Luna запускается…»), `failed` (текст, путь к логу, «Повторить»), `busy-other` («Работает другая версия Luna (X). Дождитесь окончания задач или закройте её» + «Повторить»), баннер `lost` поверх окна («Связь с Luna потеряна. Переподключаюсь…»).
- `listFiles` в главном процессе: только относительные пути внутри `workdir` (realpath проверка), без `.git`/`node_modules` (список игнорирования — `IGNORED_DIRS` из `@luna/core`), не глубже 6 уровней, ≤ 50 совпадений по префиксу.

- [ ] **Step 1: tests** — `ipc.test.ts`: `listFiles` не выходит за workdir (`../`, симлинк наружу), пропускает `node_modules`, лимит 50; `openExternal` в офлайне возвращает `"copied"` и не вызывает `shell.openExternal` (инъекция). `connecting.test.tsx`: для каждого `ServerState` — нужный текст; «Повторить» вызывает `retryServer`.
- [ ] **Step 2–4:** RED → реализация → GREEN; `bun run check`.
- [ ] **Step 5: Commit** `feat(desktop): preload bridge, connection states`

---

### Task 4: токены, фон «Созвездия», темы

**Files:**
- Create: `apps/desktop/src/renderer/src/styles/{tokens.css,base.css}`, `components/ConstellationBackground.tsx`, `state/theme.ts`, `components/Icon.tsx`
- Test: `apps/desktop/test/renderer/theme.test.tsx`, `apps/desktop/test/renderer/constellation.test.tsx`, `apps/desktop/test/tokens.test.ts`

**Interfaces:**
- Produces: `useTheme(): { mode: "system" | "dark" | "light"; resolved: "dark" | "light"; setMode(m) }` (хранение — `localStorage` окна, ключ `luna.theme`; читается в try/catch); `<ConstellationBackground density="few"|"medium"|"many" />` — 40/64/90 звёзд, линии ближе 24 % меньшей стороны, связи с курсором (радиус ×1.4), пауза при `document.hidden`, при `prefers-reduced-motion` — один неподвижный кадр; включается/выключается настройкой «Фон».
- `tokens.css` — копия из Luna Desktop без изменений значений (комментарий-источник сверху); `tokens.test.ts` проверяет контраст ≥ 4.5:1 для пар `--text`/`--bg`, `--text-2`/`--bg`, `--text`/`--bubble-user`, `--text`/`--bubble-luna` обеих тем (парсинг `rgb(... / a)` поверх `--bg`) и что в `apps/desktop/src/renderer/src/**/*.tsx|css` (кроме `tokens.css`) нет литералов цвета (`#[0-9a-f]{3,8}`, `rgb(`).
- Inter — `@fontsource-variable/inter` (локальные файлы); иконки — встроенные SVG.

- [ ] **Step 1–4:** тесты (`theme`: system следует `matchMedia`, выбор сохраняется, битый `localStorage` не ломает; `constellation`: reduced motion → `requestAnimationFrame` не вызывается после первого кадра; hidden → цикл остановлен) → реализация → GREEN.
- [ ] **Step 5: Commit** `feat(desktop): Luna Desktop tokens, constellation background, themes`

---

### Task 5: каркас «Мастерской» — полоса проектов, задачи, правая панель

**Files:**
- Create: `views/Workshop.tsx`, `components/ProjectRail.tsx`, `components/TaskList.tsx`, `components/InfoPanel.tsx`, `components/StatusDot.tsx`, `state/projects.ts`
- Test: `apps/desktop/test/renderer/workshop.test.tsx`

**Interfaces:**
- Consumes: `ProjectsStore` (`@luna/react`): `getSnapshot(): { projects: ProjectRow[]; sessions: Record<workdir, SessionStatusRow[]>; connected; error }`, `start()`, `stop()`, `refreshProjects()`; `LunaClient.addProject/removeProject/createSession/createPersonalSession/markSeen`.
- Produces: `useProjects(client): ProjectsView & { select(workdir), selected: string | null, selectedTask: string | null, openTask(id), newTask() }`.
- Поведение (спека «Окно "Мастерской"»):
  - полоса проектов: «Личное» первым (иконка ✦), проекты (две буквы имени), «+» → `pickFolder()` → `addProject`; перетаскивание папки в окно → то же; счётчик на иконке = `counts.waiting` (синий), точка — если есть `running`;
  - список задач: «+ Новая задача», фильтр (все / идут / ждут), строки: точка статуса (`running` фиолетовая пульсирует, `queued` — «в очереди к модели», `waiting` — метка «нужно решение», `done` — зелёная, `error` — красная с текстом), время, розовая точка при `access === "full"`;
  - открытие задачи → `markSeen(id)`;
  - вторая задача в проекте при идущей — подтверждение «Задачи правят одни файлы — запустить всё равно?»;
  - пустые состояния: нет проектов — «Откройте папку или начните в Личном»;
  - правая панель (D1): папка, модель, доступ, стоимость (`GET /sessions/{id}/state`);
  - окно < 900 px — полоса задач сворачивается в иконки; ≥ 720 px всё помещается;
  - папка проекта исчезла (`exists: false`) — проект помечен «Папка не найдена», его задачи открываются только для чтения истории, новая задача недоступна (спека «Ошибки»).
- [ ] **Step 1–4:** тесты на фейковом `ProjectsStore`/клиенте (счётчики, фильтр, розовая точка, `markSeen` при открытии, предупреждение о второй задаче, пустое состояние, сворачивание при ширине 800 — через `matchMedia`) → реализация → GREEN.
- [ ] **Step 5: Commit** `feat(desktop): workshop layout — projects, tasks, info panel`

---

### Task 6: лента задачи

**Files:**
- Create: `views/Chat.tsx`, `components/Feed.tsx`, `components/Bubble.tsx`, `components/ToolSummary.tsx`, `components/ApprovalCard.tsx`, `components/DiffView.tsx`, `components/Markdown.tsx`, `state/session.ts`
- Test: `apps/desktop/test/renderer/chat.test.tsx`

**Interfaces:**
- Consumes: `SessionStore` (`@luna/react`: `loadHistory`, `send`, `cancel`, `decide`, `startWatching`, `stopWatching`, `dispose`, снимок с `items`, `busy`).
- Produces: `useSession(client, sessionId, workdir)` → снимок + действия.
- Поведение: потоковый Markdown (библиотека — выбрать по context7 одну лёгкую без сетевых запросов и без `dangerouslySetInnerHTML` для сырого HTML; HTML в ответе модели не исполняется), шаги инструментов свёрнуты в строку «прочитала N файлов, изменила M · показать шаги» (развернуть — список строк инструментов с длительностью), карточка подтверждения: описание, «Отклонить» (фокус по умолчанию), «Всегда для папки», «Разрешить»; diff правки; ошибка — пузырь с красной кромкой; «думает» — три точки (неподвижны при reduced motion); пользователь справа, Luna слева, лента ≤ 760 px; ссылки в ответе — через `openExternal`.
- [ ] **Step 1–4:** тесты (свёртка шагов и разворот; карточка подтверждения: фокус на «Отклонить», клик «Разрешить» → `decide(callId, "approve")`; сырой `<img src=x onerror=…>` в ответе выводится текстом; ссылка вызывает `openExternal`; ошибка → пузырь ошибки) → реализация → GREEN.
- [ ] **Step 5: Commit** `feat(desktop): chat feed with tool summary, approvals, diff`

---

### Task 7: поле ввода, доступ, модель

**Files:**
- Create: `components/Composer.tsx`, `components/AccessBadge.tsx`, `components/FullAccessDialog.tsx`, `components/StatusLine.tsx`, `state/commands.ts`
- Modify: `apps/luna/src/tui/input.tsx` (перенос из D1a: пропускать `/access <уровень>` во время хода, решает сервер)
- Test: `apps/desktop/test/renderer/composer.test.tsx`, `apps/luna/test/tui-input.test.tsx` (добавить)

**Interfaces:**
- Consumes: `LunaClient.commands/runCommand/state`, `window.luna.listFiles`.
- Поведение: многострочное (до 8 строк), Enter — отправить, Shift+Enter — перенос; `/` — автодополнение команд (`commands(workdir)`), `@` — файлы (`listFiles`); над полем бейдж уровня доступа (выпадающий: «Спрашивать», «Правки без спроса», «Без спроса», «Полный доступ») и модели; выбор `full` → `FullAccessDialog`: текст спеки дословно («Luna сможет менять любые файлы на компьютере и выполнять любые команды без вопросов. Откат работает только для файлов внутри проекта.»), область «эта задача» (по умолчанию) / «этот проект» / «всегда» → `/access full [--project|--always] --confirmed`; при `full` — розовый контур поля (`--full-access`); во время хода кнопка «Стоп» (`cancel`), понижение уровня во время хода разрешено (сервер), повышение — подсказка «после ответа»; строка статуса: модель и сервер, «● Офлайн» при `offline`, токены и стоимость.
- [ ] **Step 1–4:** тесты (Enter/Shift+Enter; `/` список; `@` вызывает `listFiles`; диалог полного доступа: текст дословно, «Отмена» ничего не шлёт, «Включить» с областью «проект» шлёт `/access full --project --confirmed`; розовый контур при `full`; «Стоп» во время хода; офлайн-метка) → реализация → GREEN. TUI: `/access ask` во время хода уходит на сервер.
- [ ] **Step 5: Commit** `feat(desktop): composer, access badge with full-access confirm, status line`

---

### Task 8: настройки (+ `GET/PUT /permissions`)

**Files:**
- Create: `apps/luna/src/server/permissions.ts`, schema `Permissions` в `packages/protocol/src/desktop.ts`, методы `getPermissions/putPermissions` в `LunaClient`
- Create: `views/Settings.tsx`, `views/settings/{ModelServer,Offline,Access,Projects,Appearance}.tsx`
- Test: `apps/luna/test/server-permissions.test.ts`, `apps/desktop/test/renderer/settings.test.tsx`

**Interfaces:**
- Produces (сервер): `GET /permissions` → `{allow: string[], ask: string[], deny: string[]}` из `[permissions]` пользовательского `config.toml`; `PUT /permissions` с тем же телом — проверка каждого правила существующим разбором правил (неверное → `400 invalid_setting` с текстом), запись атомарно, публикация `settings_changed`.
- Разделы (спека «Настройки»):
  - **Модель и сервер:** провайдер (пресеты + свои серверы из `getSettings().providers`), «Свой сервер»: название, адрес, ключ (ключ — `setKey(provider, key, workdir)` с `workdir` = каталог «Личного»: сначала `createPersonalSession` не нужен — используется `projects` с `kind:"personal"` или `GET /settings.personal_dir`; если «Личное» ещё не доверено — создать через `POST /projects {workdir: personal_dir, trust:true}`), модель (список из проверки), «Проверить подключение» (`checkProvider`) с результатом (задержка, инструменты да/нет/неизвестно с текстом спеки для «нет», контекст или поле ввода), «Понимает картинки», «Одновременных запросов к модели», лимит стоимости задачи;
  - **Без интернета:** тумблер + список того, что выключается, + предупреждения из `/state.warnings`;
  - **Доступ:** уровень по умолчанию (full — через `FullAccessDialog`, `confirm_full`), списки правил разрешено/спрашивать/запрещено (`/permissions`); при первом включении `full` — предложение добавить запреты `fs:.env`, `fs:~/.ssh/**`, `execute:rm -rf *` (необязательное);
  - **Проекты:** список, «Убрать из списка» с подтверждением;
  - **Внешний вид:** тема, фон вкл/выкл, густота звёзд, меньше движения.
- [ ] **Step 1–4:** тесты сервера (GET пустой; PUT валидный/невалидный; атомарность — файл не тронут при 400; `settings_changed`) и окна (свой сервер: сохранить → `patchSettings` + `setKey`; проверка показывает «Модель отвечает, но не вызывает инструменты — Luna сможет только разговаривать» при `tools:"no"`; ключ не отображается после сохранения — только «•••• сохранён»; офлайн-тумблер; правила добавляются/удаляются) → реализация → GREEN.
- [ ] **Step 5: Commit** `feat: desktop settings; /permissions endpoint`

---

### Task 9: мастер первого запуска

**Files:**
- Create: `views/Wizard.tsx`, `state/firstRun.ts`
- Test: `apps/desktop/test/renderer/wizard.test.tsx`

**Interfaces:**
- `needsWizard(settings: Settings): boolean` — `true`, если у текущего провайдера `has_key === false` и это не свой сервер без ключа/не `ollama` (т.е. модель не настроена). Если пользователь уже работал в CLI — `false`.
- Шаги: 1) модель — облачный провайдер с ключом или свой сервер с проверкой (переиспользует формы Task 8); 2) «Работать без интернета?» (да/нет); 3) «Открыть папку» (`pickFolder` → `addProject`) или «Начать в Личном» (`createPersonalSession`). «Назад» на каждом шаге; закрытие мастера посреди — при следующем запуске снова.
- [ ] **Step 1–4:** тесты (`needsWizard` для: ключ есть / нет / свой сервер / ollama; проход трёх шагов вызывает нужные методы; «Начать в Личном» открывает новую задачу) → реализация → GREEN.
- [ ] **Step 5: Commit** `feat(desktop): first-run wizard`

---

### Task 10: жизненный цикл, трей, док, уведомления

**Files:**
- Create: `apps/desktop/src/main/lifecycle.ts`, `apps/desktop/src/main/notify.ts`
- Modify: `apps/desktop/src/main/index.ts`, `window.ts` (размер/положение окна)
- Test: `apps/desktop/test/lifecycle.test.ts`, `apps/desktop/test/notify.test.ts`

**Interfaces:**
- `decideClose(platform, runningTasks: number): "hide-to-dock" | "hide-to-tray" | "quit"` — macOS: всегда скрыть (приложение в доке, как принято на macOS); Windows: при идущих задачах — в трей с одноразовой подсказкой «Luna продолжает работать в трее», без задач — выход.
- `StreamNotifier` в главном процессе: свой `LunaClient.stream()` → на переход задачи в `waiting` — уведомление «Нужно решение · <проект>: <задача>» (кнопка «Открыть»; на macOS — действия «Разрешить»/«Отклонить», если доступна карточка подтверждения через `GET /sessions/{id}/events`), на `done` — «Готово · …», на `error` — «Ошибка · …»; клик открывает окно на задаче; не уведомлять о задаче, которая открыта в сфокусированном окне.
- Single-instance (`app.requestSingleInstanceLock`): второй запуск фокусирует окно. Размер/положение/развёрнутость окна сохраняются (файл в `app.getPath("userData")`).
- Выход: «Выйти» в меню/трее и ⌘Q — `ServerSupervisor.stopIfOurs(running)` (останавливает сервер, только если его запустило приложение и нет идущих задач CLI/TUI).
- [ ] **Step 1–4:** тесты (`decideClose` таблица; уведомитель: переходы → нужные уведомления, дубликаты при повторном `session_status` с тем же статусом не шлются, открытая задача не уведомляется; `stopIfOurs` не останавливает чужой/занятый сервер) → реализация → GREEN.
- [ ] **Step 5: Commit** `feat(desktop): window lifecycle, tray, notifications`

---

### Task 11: сборки и релизы

**Files:**
- Create: `apps/desktop/electron-builder.yml`, `apps/desktop/build/{icon.png,icon.icns,icon.ico,entitlements.mac.plist}`, `scripts/desktop/prepare-luna.ts` (кладёт `bun build --compile` бинарник `luna` текущей ОС/архитектуры в `apps/desktop/resources/luna/`), `.github/workflows/release.yml`
- Modify: `.github/workflows/ci.yml` (джоб `desktop` на macOS и Windows: install, typecheck, unit, `desktop:dist --dir`, e2e Task 12), `README.md` («Luna Desktop»: сборка из исходников, первый запуск без подписи)
- Test: `apps/desktop/test/builder-config.test.ts`

**Interfaces / требования (спека «Сборка и распространение»):**
- `appId: dev.luna.desktop`, `productName: Luna`; `extraResources: resources/luna → luna`.
- macOS: `dmg` для `arm64` и `x64`; `mac.sign.identity: "-"` (ad-hoc, приложение и вложенный `luna`), `hardenedRuntime: true`, entitlements с `com.apple.security.cs.disable-library-validation` и `allow-jit`; `notarize: false`.
- Windows: `nsis` (установщик, без прав администратора: `perMachine: false`, `oneClick: false`, выбор папки) и `zip` (портативная, запуск без установки и без интернета); без `app-update.yml` (`publish` только в release-джобе, автообновления нет).
- `release.yml`: по тегу `desktop-v*` — сборка на macOS и Windows, публикация артефактов в GitHub Releases (черновик).
- README: первый запуск без подписи — macOS: «Системные настройки → Конфиденциальность и безопасность → Всё равно открыть» или `xattr -dr com.apple.quarantine /Applications/Luna.app`; Windows: SmartScreen «Подробнее → Выполнить в любом случае», для `.zip` — «Свойства → Разблокировать»; сборка из исходников: `bun install`, `bun run desktop:dist`.
- [ ] **Step 1:** `builder-config.test.ts` читает `electron-builder.yml` и проверяет ключевые поля (identity `-`, entitlements содержит `disable-library-validation`, цели `dmg`/`nsis`/`zip`, `extraResources`, отсутствие `publish` вне release).
- [ ] **Step 2–4:** реализация; локально `bun run desktop:dist -- --dir` на macOS собирает `.app`, внутри `Contents/Resources/luna/luna`, `codesign -dv` показывает ad-hoc подпись.
- [ ] **Step 5: Commit** `build(desktop): electron-builder, ad-hoc mac signing, windows nsis+zip, release workflow`

---

### Task 12: e2e на Playwright (Electron)

**Files:**
- Create: `apps/desktop/e2e/{fixtures.ts,fake-model.ts,app.e2e.ts}`, `apps/desktop/playwright.config.ts`
- Modify: корневой `package.json` (`desktop:e2e`), `.github/workflows/ci.yml` (джоб `desktop`)

**Interfaces:**
- `fixtures.ts`: временные `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `APPDATA`, `LOCALAPPDATA`, `LUNA_PERSONAL_DIR`, конфиг со своим сервером `[provider.custom.fake]` → `fake-model.ts` (OpenAI-совместимый на `127.0.0.1:0`: `/models`, `/chat/completions` — на «напиши файл» отвечает `tool_calls write_file`, иначе текст); диалог выбора папки подменяется через `electronApp.evaluate` (`dialog.showOpenDialog` → временная папка `Мои проекты/сайт`).
- Сценарии:
  1. запуск → мастер не показывается (модель настроена) → «+» → папка с кириллицей и пробелом → проект в полосе;
  2. новая задача «напиши файл hello.txt» → карточка подтверждения → «Разрешить» → файл создан, статус `done` → открыть → `idle`;
  3. две задачи в двух проектах параллельно → обе `done`;
  4. «Личное»: вопрос-ответ не создаёт папку материалов;
  5. настройки → «Без интернета» → в строке статуса «● Офлайн»;
  6. «Проверить подключение» → «инструменты: да»;
  7. выход → процессов `luna` от этого запуска не осталось.
- [ ] **Step 1–4:** написать сценарии; `bun run desktop:e2e` зелёный локально (macOS); CI-джоб `desktop` на `macos-latest` и `windows-latest` гоняет unit + `desktop:dist --dir` + e2e.
- [ ] **Step 5: Commit** `test(desktop): playwright e2e on macOS and Windows`

---

### Task 13: дизайн-проход (контроллер)

Выполняет **контроллер** (по правилам пользователя дизайн-скилы вызываются инструментом Skill):

- [ ] **Step 1:** e2e-скрипт `apps/desktop/e2e/screens.e2e.ts` снимает скриншоты в обеих темах: пустой запуск, «Мастерская» с задачами во всех статусах, лента с подтверждением и diff, диалог полного доступа, настройки (каждый раздел), мастер, окно 720 px, баннер «Связь потеряна». Сохраняет в `docs/superpowers/notes/desktop-screens/`.
- [ ] **Step 2:** `critique` по скриншотам (ограничение: визуал — токены Luna Desktop и макеты, утверждённые пользователем; меняющее их — вопросом).
- [ ] **Step 3:** исправления по итогам — одной задачей исполнителю, с повторным снятием скриншотов.
- [ ] **Step 4:** `polish` (тач-таргеты, состояния, доступность, reduce-motion, контраст) → исправления.
- [ ] **Step 5: Commit** `style(desktop): critique and polish fixes`

---

## Что дальше

Вне D1b (осознанно): «Для опытных — модели по ролям» в настройках (у сервера нет ключа
записи ролей; переносится в D2 вместе с серверным ключом), отдельный лимит запросов на
провайдера, песочница для `execute` на уровне «Без спроса».


После D1b — проверка пользователем на рабочем Windows (портативная сборка, свой сервер, без
интернета) и домашнем macOS; затем D2 (файлы и вставка).
