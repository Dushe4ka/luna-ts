# Luna Desktop D1a: ядро, сервер и протокол — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** дать ядру и локальному серверу всё, что нужно десктопу D1: четыре уровня доступа,
режим «Без интернета», предел одновременных запросов к модели, проекты, «Личное», статусы
задач с общим потоком событий, настройки и проверку своего сервера модели — с протоколом,
клиентом и стором для клиентов.

**Architecture:** изменения идут снизу вверх: `@luna/core` (политика, рабочая папка, слоты
модели, менеджер запусков) → `apps/luna` (конфиг, состояние сессии, сборка агента, команды,
маршруты сервера) → `@luna/protocol` (схемы) → `@luna/client` (методы) → `@luna/react`
(`ProjectsStore`). Протокол меняется только аддитивно, `PROTOCOL_VERSION` остаётся `1`. Само
Electron-приложение — следующий план (D1b).

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, Biome 2.6.9, zod 4.6.7, Hono 4.13.19,
`bun:sqlite`, `@decimalturn/toml-patch` 3.3.2.

**Spec:** `docs/superpowers/specs/2026-12-08-luna-desktop-design.md` (разделы «D1: ядро»,
«D1: сервер и протокол», «Проверка»).

## Global Constraints

- Перед любой командой: `export PATH="$HOME/.bun/bin:$PATH"`; проверки — `bun run check`
  (tsc + biome + тесты), перед коммитом задачи — зелёный `bun run check`.
- Тесты не ходят в сеть и не трогают настоящий `~/.config/luna`: окружение — `makeEnv` из
  `apps/luna/test/support/server.ts`, модель — `FakeProvider` или поддельный
  OpenAI-совместимый endpoint на `127.0.0.1` (как `scripts/ci/smoke-server.sh`).
- Протокол только аддитивный: новые поля и маршруты, старые формы не меняются;
  `PROTOCOL_VERSION = 1`. TUI и `luna run` продолжают проходить свои тесты без правок
  поведения.
- Уровни доступа ровно `ask`, `edits`, `auto`, `full` (тип `AccessLevel`).
- Правила `deny` действуют на любом уровне; правила `ask` — на `ask`/`edits`/`auto`, не на
  `full`; режим плана и якоря устаревших файлов — на любом уровне.
- Проектный `.luna.toml` не может поднять доступ до `full` (предупреждение, значение
  игнорируется).
- `[network] offline` — настройка ядра, одинаковая на macOS, Windows и Linux.
- Комментарии и тексты пользователю — на русском, как в остальном коде; сообщения ошибок
  моделям и в протоколе — на английском, как сейчас.
- Каждый коммит заканчивается строкой `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Новые зависимости не добавляются.

## Review Focus

1. Клонированный репозиторий с `.luna.toml` `[agent] access = "full"` или `LUNA_ACCESS=full`
   в проектном слое — доступ не выше пользовательского; `full` только из пользовательского
   конфига, окружения, CLI или подтверждённой команды (тесты — Task 2, Task 3).
2. `full` и путь вне проекта через симлинк или `..`: запрет `fs:~/.ssh/**` срабатывает и на
   `/Users/x/.ssh/id_rsa`, и на `../../.ssh/id_rsa` (тест — Task 1).
3. Клиент `/stream` переподключился после разрыва — первым событием получает снимок всех
   статусов, ничего не теряется (тест — Task 6).
4. Сервер упал посреди хода — после перезапуска задача показывается со статусом `error`
   «прервано перезапуском», а не «тихо» (тест — Task 6).
5. Название беседы «Личного» с символами `:*?"<>|`, точкой в конце, именем `CON` или
   длиннее 80 символов даёт допустимое на Windows и macOS имя папки (тест — Task 8).

---

## File Structure

| Файл | Ответственность |
|---|---|
| `packages/core/src/policy/access.ts` (новый) | `AccessLevel`, `ACCESS_LEVELS`, `parseAccess`, `EDIT_TOOLS` |
| `packages/core/src/policy/policy.ts` | решение по уровню доступа |
| `packages/core/src/workspace.ts` | `allowOutside` для `full` |
| `packages/core/src/providers/slots.ts` (новый) | `SlotGate` и `limited()` — предел одновременных запросов к модели |
| `packages/core/src/background.ts` | `AgentManager.onChange`, внешние наблюдатели (`watchers`) |
| `apps/luna/src/config/config.ts` | ключи `access`, `project_access`, `offline`, `max_concurrent`, `personal.dir`, `vision`; запись вложенных таблиц |
| `apps/luna/src/config/url.ts` | `isLocalUrl` |
| `apps/luna/src/session-state.ts` | колонки `access`, `unread`, `outcome`, `running_since`, `materials` |
| `apps/luna/src/agent.ts` | уровень доступа-геттер, офлайн без `web_search`, слоты модели |
| `apps/luna/src/commands/session.ts` | `/access` |
| `apps/luna/src/server/status.ts` (новый) | `StatusHub`: статусы задач, `/stream`, `/seen` |
| `apps/luna/src/server/projects.ts` (новый) | `/projects` |
| `apps/luna/src/server/personal.ts` (новый) | каталог «Личного», имя папки материалов |
| `apps/luna/src/server/settings.ts` (новый) | `/settings` |
| `apps/luna/src/server/provider-check.ts` (новый) | `/providers/check` |
| `packages/protocol/src/desktop.ts` (новый) | схемы новых ответов и событий `/stream` |
| `packages/client/src/client.ts` | методы новых маршрутов, `stream()` |
| `packages/react/src/projects-store.ts` (новый) | `ProjectsStore` |
| `docs/protocol.md`, `README.md` | описание |

---

### Task 1: уровни доступа в ядре

**Files:**
- Create: `packages/core/src/policy/access.ts`
- Modify: `packages/core/src/policy/policy.ts` (`PolicyOptions`, конструктор, `rel`, `check`)
- Modify: `packages/core/src/workspace.ts` (конструктор, `resolve`, `resolveEntry`, `rel`)
- Modify: `packages/core/src/index.ts` (экспорт)
- Test: `packages/core/test/policy-access.test.ts`

**Interfaces:**
- Produces:
  - `type AccessLevel = "ask" | "edits" | "auto" | "full"`, `ACCESS_LEVELS: readonly AccessLevel[]`
  - `parseAccess(value: unknown): AccessLevel | null` — `null` для чужих значений
  - `EDIT_TOOLS: ReadonlySet<string>` = `write_file`, `edit_file`
  - `PolicyOptions.access?: AccessLevel | (() => AccessLevel)`; `yolo: true` без `access` = `auto`
  - `Policy.level: AccessLevel` (геттер текущего уровня)
  - `new Workspace(root, { allowOutside?: () => boolean })`

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/test/policy-access.test.ts
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AccessLevel, parseAccess, Policy, Rules, Workspace } from "../src/index.ts";

const tool = (name: string, extra: Record<string, unknown> = {}) =>
  ({ name, mutating: !["read_file", "ls", "glob", "grep"].includes(name), ...extra }) as never;

function setup(access: AccessLevel, rules: Record<string, string[]> = {}) {
  const root = mkdtempSync(join(tmpdir(), "доступ-"));
  const outside = mkdtempSync(join(tmpdir(), "снаружи-"));
  writeFileSync(join(outside, "notes.txt"), "x");
  let level = access;
  const workspace = new Workspace(root, { allowOutside: () => level === "full" });
  const policy = new Policy({ rules: new Rules(rules), workspace, access: () => level });
  return {
    root, outside, policy, workspace,
    set: (next: AccessLevel) => { level = next; },
    done: () => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); },
  };
}

describe("parseAccess", () => {
  test("четыре уровня, остальное — null", () => {
    expect(["ask", "edits", "auto", "full"].map(parseAccess)).toEqual(["ask", "edits", "auto", "full"]);
    expect(parseAccess("yolo")).toBeNull();
    expect(parseAccess(1)).toBeNull();
  });
});

describe("уровни доступа", () => {
  test("ask: чтение без вопроса, правка спрашивает", () => {
    const s = setup("ask");
    expect(s.policy.check(tool("read_file"), { file_path: "a.txt" }).action).toBe("allow");
    expect(s.policy.check(tool("write_file"), { file_path: "a.txt", content: "" }).action).toBe("ask");
    s.done();
  });

  test("edits: правка в проекте без вопроса, команды и удаление спрашивают", () => {
    const s = setup("edits");
    expect(s.policy.check(tool("edit_file"), { file_path: "a.txt" }).action).toBe("allow");
    expect(s.policy.check(tool("execute"), { command: "ls" }).action).toBe("ask");
    expect(s.policy.check(tool("delete"), { path: "a.txt" }).action).toBe("ask");
    s.done();
  });

  test("edits: правило ask для пути по-прежнему спрашивает", () => {
    const s = setup("edits", { ask: ["write:src/**"] });
    expect(s.policy.check(tool("write_file"), { file_path: "src/x.ts", content: "" }).action).toBe("ask");
    s.done();
  });

  test("auto: всё в проекте без вопроса, кроме правил ask", () => {
    const s = setup("auto", { ask: ["execute:rm *"] });
    expect(s.policy.check(tool("execute"), { command: "bun test" }).action).toBe("allow");
    expect(s.policy.check(tool("execute"), { command: "rm -rf x" }).action).toBe("ask");
    s.done();
  });

  test("full: правила ask не действуют, deny действует", () => {
    const s = setup("full", { ask: ["execute:rm *"], deny: ["fs:.env"] });
    expect(s.policy.check(tool("execute"), { command: "rm -rf x" }).action).toBe("allow");
    expect(s.policy.check(tool("read_file"), { file_path: ".env" }).action).toBe("deny");
    s.done();
  });

  test("full: MCP с requiresApproval без вопроса", () => {
    const s = setup("full");
    expect(s.policy.check(tool("crm_create", { requiresApproval: true }), {}).action).toBe("allow");
    s.done();
  });

  test("full: файл вне проекта — можно; ниже full — вне проекта нельзя", () => {
    const s = setup("full");
    const path = join(s.outside, "notes.txt");
    expect(() => s.workspace.resolve(path)).not.toThrow();
    expect(s.policy.check(tool("write_file"), { file_path: path, content: "" }).action).toBe("allow");
    s.set("auto");
    expect(() => s.workspace.resolve(path)).toThrow(/outside the project/);
    s.done();
  });

  test("full: deny по абсолютному пути ловит и прямой путь, и путь через ..", () => {
    const s = setup("full");
    mkdirSync(join(s.outside, ".ssh"));
    // настоящий путь: на macOS tmpdir — симлинк /var → /private/var
    const secret = realpathSync(join(s.outside, ".ssh"));
    writeFileSync(join(secret, "id_rsa"), "k");
    const rules = new Rules({ deny: [`fs:${secret.replaceAll("\\", "/")}/**`] });
    const policy = new Policy({ rules, workspace: s.workspace, access: "full" });
    expect(policy.check(tool("read_file"), { file_path: join(secret, "id_rsa") }).action).toBe("deny");
    const viaDots = join(s.root, "..", secret.split(/[\\/]/).slice(-2).join("/"), "id_rsa");
    expect(policy.check(tool("read_file"), { file_path: viaDots }).action).toBe("deny");
    s.done();
  });

  test("full: симлинк из проекта наружу разрешается в настоящий путь и попадает под deny", () => {
    const s = setup("full");
    writeFileSync(join(s.outside, "secret.txt"), "k");
    const secret = realpathSync(join(s.outside, "secret.txt"));
    symlinkSync(secret, join(s.root, "link.txt"));
    const rules = new Rules({ deny: [`fs:${secret.replaceAll("\\", "/")}`] });
    const policy = new Policy({ rules, workspace: s.workspace, access: "full" });
    expect(policy.check(tool("read_file"), { file_path: "link.txt" }).action).toBe("deny");
    s.done();
  });

  test("режим плана запрещает правки даже в full", () => {
    const root = mkdtempSync(join(tmpdir(), "план-"));
    const policy = new Policy({ workspace: new Workspace(root), access: "full", planMode: true });
    expect(policy.check(tool("write_file"), { file_path: "a.txt", content: "" }).action).toBe("deny");
    rmSync(root, { recursive: true, force: true });
  });

  test("yolo без access — это auto", () => {
    expect(new Policy({ yolo: true }).level).toBe("auto");
    expect(new Policy({}).level).toBe("ask");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test packages/core/test/policy-access.test.ts`
Expected: FAIL — `parseAccess` не экспортируется.

- [ ] **Step 3: Write minimal implementation**

```ts
// packages/core/src/policy/access.ts
/** Уровни доступа агента (спека Luna Desktop, «Уровни доступа»). */
export const ACCESS_LEVELS = ["ask", "edits", "auto", "full"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/** Правка файлов проекта, которую уровень `edits` разрешает без вопроса. */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file"]);

/** Уровень из конфига, тела запроса или команды; чужое значение — `null`. */
export function parseAccess(value: unknown): AccessLevel | null {
  return typeof value === "string" && (ACCESS_LEVELS as readonly string[]).includes(value)
    ? (value as AccessLevel)
    : null;
}
```

В `policy.ts`:

```ts
// PolicyOptions
  /** Уровень доступа (значение или геттер — уровень сессии меняется командой /access). */
  access?: AccessLevel | (() => AccessLevel);

// поля класса
  private readonly accessOpt: AccessLevel | (() => AccessLevel);
// конструктор (yolo остаётся полем ради совместимости вызывающих)
    this.accessOpt = opts.access ?? (this.yolo ? "auto" : "ask");

  /** Текущий уровень доступа. */
  get level(): AccessLevel {
    return typeof this.accessOpt === "function" ? this.accessOpt() : this.accessOpt;
  }
```

`rel()`: путь вне проекта в `full` — не `null` и не сырой текст, а **абсолютный настоящий
путь** с `/` (чтобы правила `deny` с абсолютным шаблоном ловили и `..`, и симлинки):

```ts
      if (err instanceof ToolError && err.kind === "outside_workspace") {
        return relPath(text, this.platform);
      }
```

заменить на: при `this.level === "full"` вызвать `this.workspace.resolve(text)` (в `full` он
не бросает `outside_workspace`, см. ниже) и вернуть `resolved.replaceAll("\\", "/")`, если
путь вне корня; иначе — прежнее поведение. Внутри проекта по-прежнему возвращается путь
относительно проекта.

`check()` — после проверки якорей, вместо строки
`if (match === "allow" || (this.yolo && match !== "ask")) return { action: "allow" };`:

```ts
    const level = this.level;
    if (match === "allow" || level === "full") return { action: "allow" };
    if (level === "auto" && match !== "ask") return { action: "allow" };
    if (level === "edits" && match !== "ask" && EDIT_TOOLS.has(name) && !needsApproval) {
      return { action: "allow" };
    }
```

(остальная часть `check` — как была: `ask` при `match === "ask" || needsApproval`, иначе
`allow`; для немутирующих инструментов `ask`-уровень по-прежнему отвечает `allow`.)

`Workspace`: конструктор `constructor(root: string, opts: { allowOutside?: () => boolean } = {})`,
поле `private readonly allowOutside: () => boolean` (по умолчанию `() => false`). В
`resolve`: если `this.allowOutside()` и путь абсолютный (`isAbsolute(candidate)`, диск или
UNC на Windows) — вернуть `this.real(candidate)` без переназначения внутрь проекта и без
`outside`; относительный путь — как раньше, но итоговая проверка `under` пропускается при
`allowOutside()`. `resolveEntry` и `rel` — та же поблажка. `rel` для пути вне корня при
`allowOutside()` бросает `outside` по-прежнему (относительного пути у него нет) — `Policy.rel`
это обрабатывает.

Экспорт в `packages/core/src/index.ts`: `export * from "./policy/access.ts";`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test packages/core/test/policy-access.test.ts packages/core/test/policy.test.ts packages/core/test/policy-fixtures.test.ts`
Expected: PASS (старые тесты политики не меняются).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/policy/access.ts packages/core/src/policy/policy.ts packages/core/src/workspace.ts packages/core/src/index.ts packages/core/test/policy-access.test.ts
git commit -m "feat(core): access levels ask/edits/auto/full in policy and workspace"
```

---

### Task 2: новые ключи конфига

**Files:**
- Modify: `apps/luna/src/config/config.ts` (`LunaConfig`, `SETTABLE`, `AGENT_KEYS`, `applyToml`, `applyEnv`, `resolveMerged`, `writeUserConfig`)
- Modify: `apps/luna/src/config/url.ts` (`isLocalUrl`)
- Test: `apps/luna/test/config-desktop.test.ts`

**Interfaces:**
- Consumes: `AccessLevel`, `parseAccess` (Task 1).
- Produces (поля `LunaConfig`):
  - `access: AccessLevel` — итоговый уровень по умолчанию для сессий этой папки
  - `offline: boolean` (`[network] offline`)
  - `maxConcurrent: number | null` (`[model] max_concurrent`; `null` — по умолчанию: 2 для `[provider.custom.*]` и `ollama`, иначе 4 — см. `defaultConcurrency(cfg)`)
  - `personalDir: string | null` (`[personal] dir`)
  - в `ProviderSpec` свой сервер получает `vision: boolean` (`[provider.custom.X] vision`, по умолчанию `false`)
  - `defaultConcurrency(cfg: LunaConfig): number`
  - `isLocalUrl(url: string): boolean`
  - `setProjectAccess(workdir: string, level: AccessLevel | null, env: Env): string` — пишет/удаляет `[access.projects] "<workdir>" = "full"`
  - `writeConfigTable(path: string[], values: Record<string, unknown> | null, env: Env): string` — запись/удаление вложенной таблицы (`["provider","custom","work"]`)
  - `SETTABLE` += `"agent.access": "str"`, `"network.offline": "bool"`, `"model.max_concurrent": "int"`, `"agent.max_cost": "float"`, `"personal.dir": "str"`

Порядок для `access` (младший → старший): `yolo`/`access` пользовательского конфига →
проектный `.luna.toml` (кроме `full`) → `[access.projects]` пользовательского конфига для
этой папки → `LUNA_ACCESS`/`LUNA_YOLO` → CLI (`access` или `yolo`). Внутри одного слоя `access`
главнее `yolo`. Неверное значение `access` — `LunaConfigError`
`[agent] access must be one of 'ask', 'edits', 'auto', 'full', got …`.

- [ ] **Step 1: Write the failing test**

```ts
// apps/luna/test/config-desktop.test.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  configPath, defaultConcurrency, loadConfig, setConfigValues, setProjectAccess, writeConfigTable,
} from "../src/config/config.ts";
import { isLocalUrl } from "../src/config/url.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
beforeEach(() => {
  ({ tmp, env } = makeEnv("конфиг-"));
  wd = join(tmp, "проект");
  mkdirSync(wd);
});
afterEach(() => cleanup(tmp));

const user = (text: string) => {
  mkdirSync(join(configPath(env), ".."), { recursive: true });
  writeFileSync(configPath(env), text);
};
const load = (cli: Record<string, unknown> = {}, extraEnv: Env = {}) =>
  loadConfig({ cli: { workdir: wd, ...cli }, env: { ...env, ...extraEnv }, cwd: wd });

describe("access", () => {
  test("по умолчанию ask; yolo = auto; access главнее yolo", () => {
    expect(load().access).toBe("ask");
    user("[agent]\nyolo = true\n");
    expect(load().access).toBe("auto");
    user("[agent]\nyolo = true\naccess = \"edits\"\n");
    expect(load().access).toBe("edits");
  });

  test("проектный .luna.toml не поднимает до full", () => {
    writeFileSync(join(wd, ".luna.toml"), "[agent]\naccess = \"full\"\n");
    const cfg = load();
    expect(cfg.access).toBe("ask");
    expect(cfg.warnings.join("\n")).toContain("access = 'full' ignored");
  });

  test("проектный .luna.toml может выбрать edits", () => {
    writeFileSync(join(wd, ".luna.toml"), "[agent]\naccess = \"edits\"\n");
    expect(load().access).toBe("edits");
  });

  test("full для папки — только из пользовательского конфига", () => {
    setProjectAccess(wd, "full", env);
    expect(load().access).toBe("full");
    setProjectAccess(wd, null, env);
    expect(load().access).toBe("ask");
  });

  test("LUNA_ACCESS и CLI", () => {
    expect(load({}, { LUNA_ACCESS: "auto" }).access).toBe("auto");
    expect(load({ access: "full" }).access).toBe("full");
  });

  test("неверный уровень — понятная ошибка", () => {
    user("[agent]\naccess = \"всё\"\n");
    expect(() => load()).toThrow("[agent] access must be one of");
  });
});

describe("offline, max_concurrent, personal, vision", () => {
  test("значения по умолчанию", () => {
    const cfg = load();
    expect(cfg.offline).toBe(false);
    expect(cfg.maxConcurrent).toBeNull();
    expect(cfg.personalDir).toBeNull();
  });

  test("defaultConcurrency: 2 для своего сервера, 4 для облака", () => {
    user("[model]\nprovider = \"work\"\n[provider.custom.work]\nbase_url = \"http://10.0.0.12:8000/v1\"\n");
    expect(defaultConcurrency(load())).toBe(2);
    user("[model]\nprovider = \"anthropic\"\n");
    expect(defaultConcurrency(load())).toBe(4);
    user("[model]\nprovider = \"anthropic\"\nmax_concurrent = 1\n");
    expect(defaultConcurrency(load())).toBe(1);
  });

  test("max_concurrent < 1 — ошибка", () => {
    user("[model]\nmax_concurrent = 0\n");
    expect(() => load()).toThrow("[model] max_concurrent must be an integer >= 1");
  });

  test("vision у своего сервера", () => {
    user("[provider.custom.work]\nbase_url = \"http://x/v1\"\nvision = true\n");
    expect(load().customProviders.work?.vision).toBe(true);
  });

  test("setConfigValues принимает новые ключи", () => {
    setConfigValues({ "network.offline": "true", "model.max_concurrent": "2", "agent.access": "edits" }, env);
    const cfg = load();
    expect([cfg.offline, cfg.maxConcurrent, cfg.access]).toEqual([true, 2, "edits"]);
  });

  test("writeConfigTable пишет и удаляет вложенную таблицу, сохраняя комментарии", () => {
    user("# мой конфиг\n[model]\nprovider = \"anthropic\"\n");
    writeConfigTable(["provider", "custom", "work"], { base_url: "http://10.0.0.12:8000/v1", default_model: "qwen3" }, env);
    expect(load().customProviders.work?.baseUrl).toBe("http://10.0.0.12:8000/v1");
    expect(readFileSync(configPath(env), "utf8")).toContain("# мой конфиг");
    writeConfigTable(["provider", "custom", "work"], null, env);
    expect(load().customProviders.work).toBeUndefined();
  });
});

describe("isLocalUrl", () => {
  test.each([
    ["http://localhost:8000/v1", true],
    ["http://127.0.0.1/v1", true],
    ["http://[::1]:8000", true],
    ["http://10.0.0.12:8000/v1", true],
    ["http://172.20.1.1/v1", true],
    ["http://172.32.0.1/v1", false],
    ["http://192.168.1.5/v1", true],
    ["http://llm.local/v1", true],
    ["https://api.openai.com/v1", false],
    ["не адрес", false],
  ])("%s → %p", (url, local) => {
    expect(isLocalUrl(url)).toBe(local);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test apps/luna/test/config-desktop.test.ts`
Expected: FAIL — `defaultConcurrency` не экспортируется.

- [ ] **Step 3: Write minimal implementation**

`isLocalUrl` (в `url.ts`):

```ts
/** Адрес в локальной сети или на этом компьютере (для предупреждений режима «Без интернета»). */
export function isLocalUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host === "::1" || host.endsWith(".local")) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
```

В `config.ts`:
- `AGENT_KEYS` += `"access"`; в `applyToml` для `project === true` значение `access === "full"`
  не копируется, а добавляет предупреждение
  `` `.luna.toml: [agent] access = 'full' ignored: only the user config can grant full access.` ``;
  в слое пользователя `[access] projects` (таблица путь → уровень) сохраняется в
  `into.project_access`; после всех слоёв в `loadConfig` (до `applyEnv`) — если
  `project_access[toAbsPath(resolve(cwd))]` задан и корректен, он становится `access`.
- `[network] offline` → `into.offline`; `[model] max_concurrent` → `into.max_concurrent`;
  `[personal] dir` → `into.personal_dir`; `[provider.custom.X] vision` → `ProviderSpec.vision`.
- `applyEnv`: `LUNA_ACCESS` → `access`.
- `resolveMerged`: `access` — `parseAccess(get("access"))`, если ключ задан (иначе по `yolo`:
  `"auto"`/`"ask"`); CLI-ключ `yolo: true` без `access` даёт `auto`; `yolo` в `LunaConfig`
  оставить и выставлять `access === "auto" || access === "full"` (старые вызывающие).
- `defaultConcurrency(cfg)`: `cfg.maxConcurrent ?? (cfg.customProviders[cfg.provider] !== undefined || cfg.provider === "ollama" ? 2 : 4)`.
- `writeConfigTable(path, values, env)` на базе `writeUserConfig`: открыть документ
  toml-patch, пройти/создать таблицы по `path`, заменить последнюю таблицу на `values` или
  удалить ключ при `null`, записать атомарно; ошибки — `LunaConfigError` с путём файла.
- `setProjectAccess(workdir, level, env)` = `writeConfigTable(["access", "projects"], …)`
  с ключом `toAbsPath(resolve(workdir))`: читает текущую таблицу, ставит или удаляет ключ.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test apps/luna/test/config-desktop.test.ts apps/luna/test/config.test.ts apps/luna/test/cli-config.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/luna/src/config apps/luna/test/config-desktop.test.ts
git commit -m "feat(config): access, offline, max_concurrent, personal dir, custom vision"
```

---

### Task 3: уровень доступа сессии, `/access`, флаг `--access`

**Files:**
- Modify: `apps/luna/src/session-state.ts` (поле и колонка `access`, миграция `ALTER TABLE`)
- Modify: `apps/luna/src/server/runtime.ts` (`configure(... access)`, `SessionRuntime.access`, `withSession`)
- Modify: `apps/luna/src/server/sessions.ts` (`POST /sessions` поле `access`)
- Modify: `apps/luna/src/server/state.ts` (`access` в ответе)
- Modify: `apps/luna/src/agent.ts` (опция `accessLevel?: () => AccessLevel` → `Policy`, `Workspace`)
- Modify: `apps/luna/src/commands/base.ts` (`CommandEnv.getAccess/setAccess`), `apps/luna/src/commands/session.ts` (`/access`)
- Modify: `apps/luna/src/cli.ts` (флаг `--access` у `luna`, `luna run`, `luna init`)
- Test: `apps/luna/test/server-access.test.ts`, `apps/luna/test/commands-access.test.ts`

**Interfaces:**
- Consumes: Task 1 (`AccessLevel`, `Policy.access`, `Workspace.allowOutside`), Task 2 (`cfg.access`, `setProjectAccess`).
- Produces:
  - `SessionState.access: AccessLevel | null` (`null` — уровень из конфига)
  - `SessionRuntime.access(): AccessLevel` — `state.access ?? config().access`
  - `POST /sessions` принимает `access` (`yolo: true` = `"auto"`); `full` в теле требует `confirm_full: true`, иначе `400 {"error":"confirm_full_required"}`
  - `GET /sessions/{id}/state` += `access`
  - `/access` без аргумента — `choice` из четырёх уровней; `/access full` — `confirm`
    («Luna сможет менять любые файлы на компьютере и выполнять любые команды без вопросов.
    Откат работает только для файлов внутри проекта.»), `resubmit` = `/access full --confirmed`;
    `/access <уровень> [--project|--always]` — область: сессия (по умолчанию), папка
    (`setProjectAccess`), всегда (`agent.access`); эффект `{access: уровень}`
  - CLI: `--access {ask,edits,auto,full}`; `--yes` = `--access auto`; оба сразу — побеждает `--access`

- [ ] **Step 1: Write the failing tests**

```ts
// apps/luna/test/server-access.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

let tmp: string; let env: Env; let wd: string; let s: Served;
beforeEach(() => {
  ({ tmp, env } = makeEnv("доступ-"));
  wd = join(tmp, "проект"); mkdirSync(wd);
  s = serve(makeApp(env, {}));
});
afterEach(async () => { await s.close(); cleanup(tmp); });

const create = (body: Record<string, unknown>) =>
  s.fetch("/sessions", { method: "POST", body: JSON.stringify({ workdir: wd, ...body }) });
const state = async (id: string) =>
  (await (await s.fetch(`/sessions/${id}/state?workdir=${encodeURIComponent(wd)}`)).json()) as Record<string, unknown>;

test("access сессии видно в /state; yolo — это auto", async () => {
  const { id } = (await (await create({ access: "edits" })).json()) as { id: string };
  expect((await state(id)).access).toBe("edits");
  const { id: y } = (await (await create({ yolo: true })).json()) as { id: string };
  expect((await state(y)).access).toBe("auto");
});

test("full без confirm_full — 400", async () => {
  const resp = await create({ access: "full" });
  expect(resp.status).toBe(400);
  expect(await resp.json()).toEqual({ error: "confirm_full_required" });
  expect((await create({ access: "full", confirm_full: true })).status).toBe(200);
});

test("уровень сессии переживает перезагрузку runtime", async () => {
  const { id } = (await (await create({ access: "auto" })).json()) as { id: string };
  await s.close();
  s = serve(makeApp(env, {}));
  expect((await state(id)).access).toBe("auto");
});

test("проектный .luna.toml с full не даёт full сессии", async () => {
  writeFileSync(join(wd, ".luna.toml"), "[agent]\naccess = \"full\"\n");
  const { id } = (await (await create({})).json()) as { id: string };
  expect((await state(id)).access).toBe("ask");
});
```

```ts
// apps/luna/test/commands-access.test.ts — через POST /sessions/{id}/command, тот же каркас
// что в server-access.test.ts (makeEnv/makeApp/serve), вспомогательная команда:
// const run = (id, line) => s.fetch(`/sessions/${id}/command`, { method: "POST", body: JSON.stringify({ workdir: wd, line }) }).then(r => r.json());

test("/access без аргумента — выбор из четырёх уровней", async () => {
  const r = await run(id, "/access");
  expect(r.choice.options.map((o: [string, string]) => o[1])).toEqual(["ask", "edits", "auto", "full"]);
});

test("/access full — сначала подтверждение, потом уровень", async () => {
  const r = await run(id, "/access full");
  expect(r.confirm.resubmit).toBe("/access full --confirmed");
  expect((await state(id)).access).toBe("ask");
  const ok = await run(id, "/access full --confirmed");
  expect(ok.effects).toEqual({ access: "full" });
  expect((await state(id)).access).toBe("full");
});

test("/access auto --project пишет [access.projects] только для full; auto --always пишет agent.access", async () => {
  await run(id, "/access auto --always");
  expect(readFileSync(configPath(env), "utf8")).toContain('access = "auto"');
});

test("/access ерунда — ошибка с перечнем уровней", async () => {
  const r = await run(id, "/access всё");
  expect(r.notices[0].text).toContain("ask, edits, auto, full");
});
```

В `apps/luna/test/cli.test.ts` добавить: `luna run --access full --no-server "x"` с
`FakeProvider`, вызывающим `write_file` вне проекта по абсолютному пути, — файл создан;
`--yes` без `--access` — тот же вызов отклонён (`outside the project`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test apps/luna/test/server-access.test.ts apps/luna/test/commands-access.test.ts`
Expected: FAIL — `access` нет в `/state`.

- [ ] **Step 3: Implement**

- `session-state.ts`: `SessionState.access: AccessLevel | null`; в конструкторе хранилища
  после `DDL` — `try { db.run("ALTER TABLE luna_session_state ADD COLUMN access TEXT") } catch {}`
  (колонка уже есть — ошибка игнорируется); `load` читает `access` через `parseAccess`,
  `save` пишет.
- `runtime.ts`: `RuntimeRegistry.configure(id, workdir, { provider, model, access })` сохраняет
  `access` в состояние сессии сразу (не в памяти, как прежний `yolo`); `SessionRuntime.access()`;
  `withSession` выставляет `cfg.access` и `cfg.yolo` по уровню сессии.
- `agent.ts`: опция `accessLevel?: () => AccessLevel`; `new Workspace(config.workdir, { allowOutside: () => level() === "full" })`;
  `new Policy({ …, access: level })`, где `level = opts.accessLevel ?? (() => config.access)`.
  Серверная сборка (`makeSessionBuild` в `server/run.ts`) передаёт `() => runtime.access()`.
- `/access` в `commands/session.ts` — по образцу `/plan`; `CommandEnv.getAccess(): AccessLevel | null`,
  `setAccess(level, scope: "session" | "project" | "always"): void`. Для `--project` с уровнем
  ниже `full` — `setProjectAccess(workdir, null)` и `agent.access` проекта не трогается
  (проектный уровень в пользовательском конфиге хранится только для `full`; остальные уровни
  папки задаются её `.luna.toml`) — в тексте ответа так и сказать.
- `cli.ts`: флаг `--access` (значения проверяются `parseAccess`; иначе
  `luna: --access must be one of ask, edits, auto, full` и выход 2); `--access full` в
  интерактивном терминале спрашивает `Полный доступ: Luna сможет менять любые файлы … [y/N]`,
  без терминала — принимается (явный флаг).

- [ ] **Step 4: Run tests**

Run: `bun run check`
Expected: PASS, включая старые тесты `luna run --yes`.

- [ ] **Step 5: Commit**

```bash
git add apps/luna/src apps/luna/test
git commit -m "feat: per-session access level, /access command, --access flag"
```

---

### Task 4: режим «Без интернета»

**Files:**
- Modify: `apps/luna/src/agent.ts` (без `web_search` при `offline`)
- Modify: `apps/luna/src/extensions/tools.ts` (`manage_skills add` удалённого источника, `manage_mcp add` через `npx`/`uvx` — предупреждение)
- Modify: `apps/luna/src/cli/skills.ts`, `apps/luna/src/cli/mcp.ts`, `apps/luna/src/cli/models.ts`
- Create: `apps/luna/src/offline.ts`
- Modify: `apps/luna/src/server/state.ts` (`offline`, `warnings`), `apps/luna/src/doctor.ts` (строка `offline`)
- Test: `apps/luna/test/offline.test.ts`

**Interfaces:**
- Consumes: `cfg.offline`, `isLocalUrl` (Task 2).
- Produces (`offline.ts`):
  - `OFFLINE_REFUSAL = "Luna is in offline mode ([network] offline = true): "` (префикс сообщений)
  - `isRemoteSource(source: string): boolean` — `http(s)://`, `git@`, `ssh://`, `git://`, имя из реестра без локального пути
  - `offlineWarnings(cfg: LunaConfig, mcpCommands: string[]): string[]` — провайдер не в локальной сети (`provider "X" is not on the local network — it will not work offline`); каждая команда MCP `npx`/`uvx` (`MCP server "Y" runs npx — it needs the internet unless the package is already downloaded`)
  - `GET /sessions/{id}/state` += `offline: boolean`, `warnings: string[]`

- [ ] **Step 1: Write the failing test**

```ts
// apps/luna/test/offline.test.ts
import { describe, expect, test } from "bun:test";
import { isRemoteSource, offlineWarnings } from "../src/offline.ts";
// + каркас makeEnv/buildAgent из agent.test.ts

describe("isRemoteSource", () => {
  test.each([
    ["https://github.com/a/b", true],
    ["git@github.com:a/b.git", true],
    ["review", true], // имя из реестра — клон по сети
    ["./skills/review", false],
    ["/Users/me/skills/review", false],
    ["C:\\skills\\review", false],
  ])("%s → %p", (source, remote) => expect(isRemoteSource(source)).toBe(remote));
});

test("offline: агенту не даётся web_search", async () => {
  // buildAgent с config { offline: true } → имена инструментов не содержат "web_search";
  // с offline: false — содержат
});

test("offline: manage_skills add по URL — отказ с префиксом OFFLINE_REFUSAL, установка из папки работает", async () => {});

test("offline: luna models update — выход 2 и сообщение про offline", async () => {});

test("offlineWarnings: облачный провайдер и npx", () => {
  const cfg = { offline: true, provider: "anthropic", customProviders: {} } as never;
  expect(offlineWarnings(cfg, ["npx -y @modelcontextprotocol/server-github"])).toEqual([
    'provider "anthropic" is not on the local network — it will not work offline',
    'MCP server command "npx -y @modelcontextprotocol/server-github" needs the internet unless the package is already downloaded',
  ]);
});
```

(Три теста с пустыми телами исполнитель заполняет по существующим образцам:
`agent.test.ts` — сборка агента и список инструментов; `extension-tools.test.ts` — вызов
`manage_skills`; `cli-models.test.ts` — запуск подкоманды. Ожидаемые значения указаны в
названиях тестов.)

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test apps/luna/test/offline.test.ts`
Expected: FAIL — нет модуля `offline.ts`.

- [ ] **Step 3: Implement**

```ts
// apps/luna/src/offline.ts
import { isAbsolute } from "node:path";
import type { LunaConfig } from "./config/config.ts";
import { isLocalUrl } from "./config/url.ts";

export const OFFLINE_REFUSAL = "Luna is in offline mode ([network] offline = true): ";

const REMOTE = /^(?:https?:\/\/|git@|ssh:\/\/|git:\/\/)/i;

/** Источник скила требует сети: URL или имя из реестра (не путь). */
export function isRemoteSource(source: string): boolean {
  if (REMOTE.test(source)) return true;
  const local =
    source.startsWith(".") || isAbsolute(source) || /^[A-Za-z]:[\\/]/.test(source) || source.includes("/") || source.includes("\\");
  return !local;
}

/** Предупреждения режима «Без интернета» (не запреты). */
export function offlineWarnings(cfg: LunaConfig, mcpCommands: string[]): string[] {
  if (!cfg.offline) return [];
  const out: string[] = [];
  const custom = cfg.customProviders[cfg.provider];
  const local = custom ? isLocalUrl(custom.baseUrl ?? "") : cfg.provider === "ollama";
  if (!local) out.push(`provider "${cfg.provider}" is not on the local network — it will not work offline`);
  for (const cmd of mcpCommands) {
    if (/^(?:npx|uvx|bunx|pnpm dlx)\b/.test(cmd.trim())) {
      out.push(`MCP server command "${cmd}" needs the internet unless the package is already downloaded`);
    }
  }
  return out;
}
```

- `agent.ts`: инструменты расширений собираются без `web_search`, если `config.offline`.
- `manage_skills add`/`luna skills add`: при `offline` и `isRemoteSource(source)` — отказ
  `OFFLINE_REFUSAL + "installing skills from the network is off; install from a local folder"`.
- `luna models update`: при `offline` — `luna: ` + `OFFLINE_REFUSAL + "price updates are off"`, выход 2.
- `/state`: `offline: cfg.offline`, `warnings: offlineWarnings(cfg, <команды MCP из mcp.json бандла>)`.
- `luna doctor`: строка `offline  вкл/выкл` и предупреждения с префиксом `--`.

- [ ] **Step 4: Run tests**

Run: `bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/luna/src apps/luna/test/offline.test.ts
git commit -m "feat: offline mode — no web_search, no network installs, warnings"
```

---

### Task 5: предел одновременных запросов к модели

**Files:**
- Create: `packages/core/src/providers/slots.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `apps/luna/src/agent.ts` (опция `slots?: { gate: SlotGate; onWait: (waiting: boolean) => void }`)
- Modify: `apps/luna/src/server/run.ts` (один `SlotGate` на процесс, размер — `defaultConcurrency` пользовательского конфига; пересчёт при `settings_changed` — Task 9)
- Modify: `apps/luna/src/server/runtime.ts` (`SessionRuntime.modelWaiting: boolean` + колбэк для Task 6)
- Test: `packages/core/test/slots.test.ts`

**Interfaces:**
- Produces:
  - `class SlotGate { constructor(size: number); setSize(n: number): void; readonly size: number; readonly active: number; readonly waiting: number; acquire(signal?: AbortSignal, onWait?: () => void): Promise<() => void> }`
  - `limited(provider: Provider, gate: SlotGate, hooks?: { onWait?: (waiting: boolean) => void }): Provider` — слот берётся до первого запроса потока и отпускается, когда поток закончился, бросил или был прерван
  - `SessionRuntime.modelWaiting` и `SessionRuntime.onModelWait(listener: (waiting: boolean) => void): () => void`

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/test/slots.test.ts
import { describe, expect, test } from "bun:test";
import { FakeProvider, limited, SlotGate } from "../src/index.ts";

const drain = async (p: ReturnType<typeof limited>) => {
  for await (const _ of p.stream({ messages: [], tools: [] } as never)) { /* ничего */ }
};

describe("SlotGate", () => {
  test("не больше size одновременно, остальные ждут по очереди", async () => {
    const gate = new SlotGate(1);
    const a = await gate.acquire();
    let waited = false;
    const b = gate.acquire(undefined, () => { waited = true; });
    expect(gate.waiting).toBe(1);
    expect(waited).toBe(true);
    a();
    const releaseB = await b;
    expect(gate.active).toBe(1);
    releaseB();
    expect(gate.active).toBe(0);
  });

  test("отмена ожидания не занимает слот", async () => {
    const gate = new SlotGate(1);
    const a = await gate.acquire();
    const ctl = new AbortController();
    const b = gate.acquire(ctl.signal);
    ctl.abort();
    await expect(b).rejects.toThrow();
    expect(gate.waiting).toBe(0);
    a();
    expect(gate.active).toBe(0);
  });

  test("повторный release безопасен", async () => {
    const gate = new SlotGate(2);
    const r = await gate.acquire();
    r(); r();
    expect(gate.active).toBe(0);
  });

  test("setSize увеличивает — ждущие проходят", async () => {
    const gate = new SlotGate(1);
    await gate.acquire();
    const b = gate.acquire();
    gate.setSize(2);
    await b;
    expect(gate.active).toBe(2);
  });
});

describe("limited", () => {
  test("слот отпускается после потока, после ошибки и после прерывания", async () => {
    const gate = new SlotGate(1);
    const ok = limited(new FakeProvider([{ text: "a" }]), gate);
    await drain(ok);
    expect(gate.active).toBe(0);
    const bad = limited(new FakeProvider([{ error: new Error("сбой") }] as never), gate);
    await expect(drain(bad)).rejects.toThrow("сбой");
    expect(gate.active).toBe(0);
    const gen = limited(new FakeProvider([{ text: "длинный ответ" }]), gate).stream({ messages: [], tools: [] } as never);
    await gen.next();
    await gen.return(undefined);
    expect(gate.active).toBe(0);
  });

  test("onWait: true при ожидании, false после получения слота", async () => {
    const gate = new SlotGate(1);
    const hold = await gate.acquire();
    const seen: boolean[] = [];
    const p = drain(limited(new FakeProvider([{ text: "x" }]), gate, { onWait: (w) => seen.push(w) }));
    await Bun.sleep(0);
    hold();
    await p;
    expect(seen).toEqual([true, false]);
  });
});
```

(Форму сценариев `FakeProvider` исполнитель сверяет с `packages/core/src/providers/fake.ts` и
подставляет точные поля; смысл — успешный поток, поток с ошибкой, длинный поток.)

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test packages/core/test/slots.test.ts`
Expected: FAIL — нет `SlotGate`.

- [ ] **Step 3: Implement**

```ts
// packages/core/src/providers/slots.ts
/**
 * Предел одновременных запросов к модели на процесс (спека Luna Desktop, «Одновременные
 * запросы к модели»). RateGate ограничивает темп, SlotGate — сколько потоков идёт сразу:
 * своему серверу модели на работе нельзя слать пять запросов параллельно.
 */
import type { ModelEvent, ModelRequest, Provider } from "./types.ts";

interface Waiter { grant: () => void; reject: (err: unknown) => void }

export class SlotGate {
  private limit: number;
  private used = 0;
  private readonly queue: Waiter[] = [];

  constructor(size: number) {
    this.limit = Math.max(1, Math.floor(size));
  }

  get size(): number { return this.limit; }
  get active(): number { return this.used; }
  get waiting(): number { return this.queue.length; }

  setSize(size: number): void {
    this.limit = Math.max(1, Math.floor(size));
    this.pump();
  }

  acquire(signal?: AbortSignal, onWait?: () => void): Promise<() => void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.used += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.used -= 1;
          this.pump();
        });
      };
      const waiter: Waiter = { grant, reject };
      const onAbort = () => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        reject(signal?.reason ?? new Error("aborted"));
      };
      if (this.used < this.limit && this.queue.length === 0) {
        grant();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      onWait?.();
    });
  }

  private pump(): void {
    while (this.used < this.limit && this.queue.length > 0) this.queue.shift()?.grant();
  }
}

class LimitedProvider implements Provider {
  readonly name: string;
  constructor(
    readonly inner: Provider,
    private readonly gate: SlotGate,
    private readonly hooks: { onWait?: (waiting: boolean) => void },
  ) {
    this.name = inner.name;
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    let waited = false;
    const release = await this.gate.acquire(request.signal, () => {
      waited = true;
      this.hooks.onWait?.(true);
    });
    if (waited) this.hooks.onWait?.(false);
    try {
      yield* this.inner.stream(request);
    } finally {
      release();
    }
  }
}

export const limited = (
  provider: Provider,
  gate: SlotGate,
  hooks: { onWait?: (waiting: boolean) => void } = {},
): Provider => new LimitedProvider(provider, gate, hooks);
```

(Если у `Provider` есть другие обязательные члены — `withRetry` и т. п. — исполнитель
пробрасывает их во `inner`, как `GatedProvider`.) Порядок обёрток в `agent.ts`:
`limited(gated(provider, gate), slots.gate, { onWait })` — сначала слот, внутри темп.

- [ ] **Step 4: Run tests**

Run: `bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/providers/slots.ts packages/core/src/index.ts packages/core/test/slots.test.ts apps/luna/src
git commit -m "feat: SlotGate — process-wide limit of concurrent model requests"
```

---

### Task 6: статусы задач, `/stream`, `/seen`

**Files:**
- Modify: `packages/core/src/background.ts` (`AgentManager.onChange(listener)`, `setWatchers(n)`)
- Modify: `apps/luna/src/session-state.ts` (колонки `unread INTEGER`, `outcome TEXT`, `running_since REAL`)
- Create: `apps/luna/src/server/status.ts` (`StatusHub`, маршруты `/stream`, `/sessions/:id/seen`)
- Modify: `apps/luna/src/server/app.ts` (`ServerState.status: StatusHub`), `apps/luna/src/server/sessions.ts` (`status` в строках, `GET /sessions?all=1`)
- Create: `packages/protocol/src/desktop.ts` (схемы `SessionStatus`, `StreamEvent`)
- Modify: `packages/protocol/src/index.ts`
- Test: `apps/luna/test/server-status.test.ts`, `packages/protocol/test/desktop.test.ts`

**Interfaces:**
- Consumes: `RunInfo`/`RunStatus` (`background.ts`), `SessionRuntime.modelWaiting` (Task 5).
- Produces:
  - `type TaskStatus = "running" | "queued" | "waiting" | "done" | "error" | "idle"`
  - Правило статуса: живой запуск `waiting` → `waiting`; `queued` или `modelWaiting` → `queued`; живой `running` → `running`; иначе `outcome = "error"` и `unread` → `error`; `unread` → `done`; иначе `idle`
  - При завершении запуска: `unread = 1`, `outcome = done | error` (`failed` → `error`, `cancelled` → `done`), `running_since = NULL`; при старте — `running_since = now`
  - При старте сервера: строки с `running_since IS NOT NULL` → `outcome = 'error'`, `unread = 1`, `running_since = NULL`, текст ошибки `"interrupted by a restart"`
  - `StatusHub.snapshot(): SessionStatusRow[]`, `StatusHub.subscribe(fn: (e: StreamEvent) => void): () => void`, `StatusHub.publish(e: StreamEvent)` (для Task 7 и 9)
  - `GET /stream` — SSE: первым `{"event":"snapshot","sessions":[…]}`, далее `session_status`, `projects_changed`, `settings_changed`; keepalive-комментарий раз в 15 с; пока подключён хотя бы один клиент `/stream`, неотвеченное подтверждение не отменяется (`AgentManager.setWatchers`)
  - `POST /sessions/{id}/seen` — `unread = 0`; ответ `{ok: true}`; публикует `session_status`
  - `GET /sessions?all=1` — сессии всех доверенных папок: строка + `workdir` + `status`; в обычном `GET /sessions?workdir=` — добавлено поле `status`

```ts
// packages/protocol/src/desktop.ts (часть)
export const TASK_STATUSES = ["running", "queued", "waiting", "done", "error", "idle"] as const;
export const SessionStatusRow = z.looseObject({
  id: z.string(),
  workdir: z.string(),
  title: z.string(),
  status: z.enum(TASK_STATUSES),
  updated: z.number(),
  error: z.string().optional(),
  access: z.string().optional(),
});
export const StreamEvent = z.discriminatedUnion("event", [
  z.looseObject({ event: z.literal("snapshot"), sessions: z.array(SessionStatusRow) }),
  z.looseObject({ event: z.literal("session_status"), session: SessionStatusRow }),
  z.looseObject({ event: z.literal("session_removed"), id: z.string() }),
  z.looseObject({ event: z.literal("projects_changed") }),
  z.looseObject({ event: z.literal("settings_changed") }),
]);
export function parseStreamEvent(raw: unknown): z.output<typeof StreamEvent> { /* safeParse → ProtocolError, как parseCommandResult */ }
```

- [ ] **Step 1: Write the failing test**

```ts
// apps/luna/test/server-status.test.ts — каркас как server-sessions.test.ts
// вспомогательное: readStream(s, n) — открыть GET /stream, собрать n событий (парсер SSE из
// packages/client/src/sse.ts), закрыть.

test("первое событие /stream — снимок", async () => {
  const id = await newSession();
  const [first] = await readStream(s, 1);
  expect(first.event).toBe("snapshot");
  expect(first.sessions.map((r: { id: string }) => r.id)).toContain(id);
});

test("ход: running → done; /seen → idle", async () => {
  const id = await newSession();
  const events = collectStream(s);
  await turn(s, id, wd, "привет"); // FakeProvider отвечает текстом
  const statuses = (await events.until((e) => e.session?.status === "done")).map((e) => e.session?.status);
  expect(statuses).toContain("running");
  expect(statuses.at(-1)).toBe("done");
  await s.fetch(`/sessions/${id}/seen`, { method: "POST", body: "{}" });
  expect((await listAll()).find((r) => r.id === id)?.status).toBe("idle");
});

test("ожидание подтверждения — waiting; ответ — дальше running", async () => {});

test("ошибка модели — error до /seen", async () => {});

test("переподключение получает снимок с актуальными статусами", async () => {});

test("падение посреди хода: после перезапуска — error «interrupted by a restart»", async () => {
  const id = await newSession();
  markRunningSince(id); // прямой UPDATE luna_session_state SET running_since = 1
  await s.close();
  s = serve(makeApp(env, {}));
  const row = (await listAll()).find((r) => r.id === id);
  expect(row?.status).toBe("error");
  expect(row?.error).toBe("interrupted by a restart");
});

test("пока открыт /stream, ждущее подтверждение без клиента хода не отменяется", async () => {
  // makeApp с unattendedMs: 50; запуск в фоне (POST /background), инструмент требует
  // подтверждения; открыт только /stream; через 150 мс статус всё ещё waiting
});

test("/sessions?all=1 — сессии двух папок с workdir и status", async () => {});
```

(Тела помеченных пустыми тестов исполнитель пишет по образцам `server-turns.test.ts`
(подтверждения, ошибки модели) и `server-turns-background.test.ts` (фоновые запуски);
ожидания — в названиях.)

```ts
// packages/protocol/test/desktop.test.ts
test("StreamEvent: снимок, статус, лишние поля допускаются, чужой статус — ошибка", () => {
  expect(parseStreamEvent({ event: "snapshot", sessions: [] }).event).toBe("snapshot");
  expect(parseStreamEvent({ event: "session_status", session: { id: "a", workdir: "/w", title: "t", status: "done", updated: 1, extra: 1 } }).event).toBe("session_status");
  expect(() => parseStreamEvent({ event: "session_status", session: { id: "a", workdir: "/w", title: "t", status: "зависла", updated: 1 } })).toThrow();
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test apps/luna/test/server-status.test.ts packages/protocol/test/desktop.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- `AgentManager.onChange(listener: (info: RunInfo) => void): () => void` — вызывается при
  каждой смене `status` запуска (старт, `waiting`, решение, конец); исключения слушателя
  глотаются. `setWatchers(n: number)` — при `n > 0` `watchUnattended` считает сессию
  наблюдаемой (`hasListeners || watchers > 0`).
- `StatusHub` (в `status.ts`): держит `Map<sessionId, SessionStatusRow>`, пересчитывает строку
  по правилу выше на `manager.onChange` и `runtime.onModelWait`, пишет `unread/outcome/running_since`
  через `SessionStateStore`, публикует `session_status` только при изменении строки; при
  создании — разбор «прерванных перезапуском» (UPDATE … WHERE running_since IS NOT NULL);
  `snapshot()` строит строки по `conversations(state.log)` для доверенных папок
  (`trustCheck`), пропуская дочерние запуски, как `GET /sessions`.
- `/stream` — `streamSSE` Hono (как `/sessions/:id/events` в `turns.ts`): снимок, подписка,
  keepalive `: ping` раз в 15 с, отписка и `setWatchers(-1)` при отключении.
- Удаление сессии (`DELETE /sessions/:id`) публикует `session_removed`.

- [ ] **Step 4: Run tests**

Run: `bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/background.ts packages/protocol apps/luna/src apps/luna/test/server-status.test.ts
git commit -m "feat(server): task statuses, /stream and /seen"
```

---

### Task 7: проекты

**Files:**
- Modify: `packages/core/src/store/projects.ts` (`list()`, `untrust(path)`)
- Create: `apps/luna/src/server/projects.ts`
- Modify: `apps/luna/src/server/app.ts` (регистрация маршрутов)
- Modify: `packages/protocol/src/desktop.ts` (`ProjectRow`)
- Test: `packages/core/test/projects.test.ts` (добавить), `apps/luna/test/server-projects.test.ts`

**Interfaces:**
- Consumes: `StatusHub.snapshot/publish` (Task 6).
- Produces:
  - `ProjectIndex.list(): Array<{ path: AbsPath; trusted: boolean; lastUsed: number }>`, `ProjectIndex.untrust(path: AbsPath): void` (открывается не только для чтения — сервер держит отдельное соединение на запись, как `trust` у CLI)
  - `GET /projects` → `{projects: [{workdir, name, kind: "project" | "personal", exists: boolean, counts: {running, queued, waiting, done, error}}]}` — доверенные папки, «Личное» первым (Task 8 добавляет его; до Task 8 — только `project`), остальные по `lastUsed` новые первыми; `name` — последняя часть пути
  - `POST /projects {workdir, trust: true}` — абсолютная существующая папка; `trust` обязателен и равен `true` (клиент уже спросил пользователя), иначе `400 bad_request`; не папка — `400 {"error":"not_a_directory"}`; публикует `projects_changed`; ответ — строка проекта
  - `DELETE /projects?workdir=` — снять доверие и убрать из списка; если в папке идут задачи — `409 session_busy`; файлы и сессии не трогаются; публикует `projects_changed`
  - `ProjectRow` в `desktop.ts`

- [ ] **Step 1: Write the failing test**

```ts
// apps/luna/test/server-projects.test.ts — каркас как server-sessions.test.ts
test("добавить проект: появляется в списке и доверен", async () => {
  const resp = await s.fetch("/projects", { method: "POST", body: JSON.stringify({ workdir: wd, trust: true }) });
  expect(resp.status).toBe(200);
  const { projects } = await (await s.fetch("/projects")).json() as { projects: Array<Record<string, unknown>> };
  expect(projects.map((p) => p.workdir)).toContain(wd);
  expect((await s.fetch(`/sessions?workdir=${encodeURIComponent(wd)}`)).status).toBe(200);
});

test("без trust: true — 400; не папка — 400 not_a_directory", async () => {});

test("счётчики по статусам задач", async () => {
  // две сессии: одна done (после хода), одна idle → counts.done === 1
});

test("убрать: доверие снято, сессии остались в журнале", async () => {
  // после DELETE /projects GET /sessions?workdir= → 403 workdir_not_trusted;
  // POST /projects снова → прежние сессии видны
});

test("убрать папку с идущей задачей — 409", async () => {});

test("исчезнувшая папка: exists=false, но в списке", async () => {});
```

В `packages/core/test/projects.test.ts`: `list()` возвращает доверенные и недоверенные с
`lastUsed`; `untrust` делает `isTrusted` ложным.

- [ ] **Step 2: Run tests — FAIL**

Run: `bun test apps/luna/test/server-projects.test.ts packages/core/test/projects.test.ts`

- [ ] **Step 3: Implement** по интерфейсам выше; доверие пишет `ProjectIndex.trust`, проверка
  доверия сервера (`makeTrustCheck`) видит изменение на следующем запросе (так устроено сейчас).

- [ ] **Step 4: `bun run check` — PASS**

- [ ] **Step 5: Commit**

```bash
git add packages/core apps/luna/src/server apps/luna/test/server-projects.test.ts packages/protocol
git commit -m "feat(server): /projects — list, add with trust, remove"
```

---

### Task 8: «Личное»

**Files:**
- Create: `apps/luna/src/server/personal.ts`
- Modify: `apps/luna/src/session-state.ts` (колонка `materials TEXT`)
- Modify: `apps/luna/src/server/sessions.ts` (`POST /sessions {personal: true}`, `DELETE ?files=`)
- Modify: `apps/luna/src/server/projects.ts` («Личное» в списке)
- Modify: `apps/luna/src/agent.ts` / `apps/luna/src/prompts.ts` (строка про папку материалов)
- Test: `apps/luna/test/server-personal.test.ts`

**Interfaces:**
- Consumes: `cfg.personalDir` (Task 2), `ProjectIndex.trust` (Task 7).
- Produces (`personal.ts`):
  - `personalDir(env: Env): string` — `[personal] dir` пользовательского конфига, иначе `LUNA_PERSONAL_DIR`, иначе `<home>/Documents/Luna` (D1b передаёт серверу путь «Документов» ОС через `LUNA_PERSONAL_DIR`)
  - `materialsName(created: number, title: string): string` — `ГГГГ-ММ-ДД <название>`: запрещённые на Windows символы `<>:"/\|?*` и управляющие → `_`, пробелы схлопнуты, точки и пробелы в конце срезаны, название до 60 символов по границе слова, зарезервированные имена Windows (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, без учёта регистра, в том числе с расширением) получают суффикс `_`, пустое название → `беседа`
  - `ensurePersonal(env, index): string` — создать каталог и отметить доверенным
  - `POST /sessions {personal: true}` — `workdir` из тела игнорируется; ответ `{id, workdir}`
  - папка материалов: `materials` сессии вычисляется при первом ходе (`materialsName(created, title)`) и больше не меняется; системный промпт хода в «Личном» получает строку `Save any files you create for the user into "<путь>" (create the folder when you write the first file). Do not create it otherwise.`
  - `GET /sessions` и `/sessions?all=1` для сессий «Личного» += `materials: string | null`, `materials_exists: boolean`
  - `DELETE /sessions/{id}?files=keep|delete` — `delete` удаляет папку материалов, только если она внутри `personalDir`; по умолчанию `keep`

- [ ] **Step 1: Write the failing test**

```ts
// apps/luna/test/server-personal.test.ts
import { describe, expect, test } from "bun:test";
import { materialsName } from "../src/server/personal.ts";

const DAY = new Date(2026, 11, 8, 10, 0).getTime() / 1000;

describe("materialsName", () => {
  test.each([
    ["Отчёт по продажам Q3", "2026-12-08 Отчёт по продажам Q3"],
    ['Счёт: 4471 / "срочно"?', "2026-12-08 Счёт_ 4471 _ _срочно__"],
    ["план.  ", "2026-12-08 план"],
    ["CON", "2026-12-08 CON"],
    ["", "2026-12-08 беседа"],
  ])("%s", (title, expected) => {
    expect(materialsName(DAY, title)).toBe(expected);
  });

  test("зарезервированное имя целиком (без даты не бывает, но проверка — по последней части)", () => {
    expect(materialsName(DAY, "a".repeat(200)).length).toBeLessThanOrEqual(11 + 60);
  });
});

test("personal: сессия создаётся в каталоге «Личного», он доверен и есть в /projects первым", async () => {});
test("простой вопрос-ответ не создаёт папку материалов", async () => {});
test("агент пишет файл → папка materials появилась, materials_exists = true", async () => {});
test("DELETE ?files=delete удаляет папку; ?files=keep — нет; путь вне personalDir не удаляется", async () => {});
test("в «Личном» удаление беседы без папки материалов просто удаляет", async () => {});
```

(Ожидание для `CON`: с датой впереди имя уже не зарезервировано — дата делает его безопасным;
отдельная проверка зарезервированных имён нужна для `materialsName` с пустой датой — её
исполнитель покрывает юнит-тестом вспомогательной `safeSegment(name)`: `safeSegment("CON") === "CON_"`,
`safeSegment("com1.txt") === "com1.txt_"`.)

- [ ] **Step 2: Run tests — FAIL**

Run: `bun test apps/luna/test/server-personal.test.ts`

- [ ] **Step 3: Implement** по интерфейсам; `safeSegment` экспортируется из `personal.ts`.

- [ ] **Step 4: `bun run check` — PASS**

- [ ] **Step 5: Commit**

```bash
git add apps/luna/src apps/luna/test/server-personal.test.ts
git commit -m "feat(server): personal workspace with lazy materials folder"
```

---

### Task 9: `/settings`

**Files:**
- Create: `apps/luna/src/server/settings.ts`
- Modify: `apps/luna/src/server/app.ts`, `apps/luna/src/server/run.ts` (пересчёт размера `SlotGate`)
- Modify: `packages/protocol/src/desktop.ts` (`Settings`, `SettingsPatch`)
- Test: `apps/luna/test/server-settings.test.ts`

**Interfaces:**
- Consumes: `setConfigValues`, `writeConfigTable` (Task 2), `StatusHub.publish` (Task 6), `SlotGate.setSize` (Task 5).
- Produces:
  - `GET /settings` → `{provider, model, providers: [{name, kind: "preset" | "custom", base_url?, default_model?, vision?, has_key: boolean}], offline, access, max_concurrent, max_concurrent_effective, max_cost, personal_dir}` — только пользовательский конфиг, **ключи никогда не отдаются** (только `has_key`)
  - `PATCH /settings` с любым подмножеством: `provider`, `model`, `offline`, `access`, `max_concurrent` (`null` — по умолчанию), `max_cost` (`null` — без лимита), `personal_dir`, `custom: {name, base_url, default_model?, vision?} | {name, remove: true}`; `access: "full"` требует `confirm_full: true` (иначе `400 confirm_full_required`); неверное значение — `400 {"error":"invalid_setting","detail":"<текст LunaConfigError>"}`; после записи — `settings_changed` в `/stream`, `SlotGate.setSize(defaultConcurrency(…))`; ответ — как `GET`
  - имя своего сервера — `^[a-z0-9][a-z0-9_-]{0,31}$`, не совпадает с пресетом
  - ключ своего сервера сохраняется существующим `POST /credentials` по имени провайдера

- [ ] **Step 1: Write the failing test**

```ts
// apps/luna/test/server-settings.test.ts — каркас как server-sessions.test.ts
test("GET: значения по умолчанию, ключей в ответе нет", async () => {
  const body = await (await s.fetch("/settings")).json();
  expect(body.offline).toBe(false);
  expect(body.access).toBe("ask");
  expect(JSON.stringify(body)).not.toContain("sk-");
});

test("PATCH: свой сервер, выбор его, офлайн, предел запросов", async () => {
  const patch = { custom: { name: "work", base_url: "http://10.0.0.12:8000/v1", default_model: "qwen3" }, provider: "work", offline: true, max_concurrent: 2 };
  const resp = await s.fetch("/settings", { method: "PATCH", body: JSON.stringify(patch) });
  expect(resp.status).toBe(200);
  const body = await resp.json();
  expect(body.providers.find((p: { name: string }) => p.name === "work")).toMatchObject({ kind: "custom", base_url: "http://10.0.0.12:8000/v1" });
  expect([body.provider, body.offline, body.max_concurrent_effective]).toEqual(["work", true, 2]);
});

test("PATCH: access full без confirm_full — 400", async () => {});
test("PATCH: неверный max_concurrent — 400 invalid_setting с текстом", async () => {});
test("PATCH: имя сервера совпадает с пресетом — 400", async () => {});
test("PATCH публикует settings_changed в /stream", async () => {});
test("удаление своего сервера: {custom: {name, remove: true}}", async () => {});
test("has_key после POST /credentials для своего сервера", async () => {});
```

- [ ] **Step 2: Run tests — FAIL**
- [ ] **Step 3: Implement** по интерфейсам.
- [ ] **Step 4: `bun run check` — PASS**
- [ ] **Step 5: Commit**

```bash
git add apps/luna/src/server packages/protocol apps/luna/test/server-settings.test.ts
git commit -m "feat(server): /settings for the desktop app"
```

---

### Task 10: проверка своего сервера модели

**Files:**
- Create: `apps/luna/src/server/provider-check.ts`
- Modify: `apps/luna/src/server/app.ts`, `packages/protocol/src/desktop.ts` (`ProviderCheck`)
- Test: `apps/luna/test/provider-check.test.ts`

**Interfaces:**
- Consumes: `listModels` (`config/model-discovery.ts`), ключи (`getApiKey`).
- Produces:
  - `POST /providers/check {provider}` (уже сохранённый) или `{base_url, key?, model?}` (ещё не сохранённый) → `{ok: boolean, latency_ms: number | null, models: string[], tools: "yes" | "no" | "unknown", context: number | null, error: string | null}`
  - ровно три запроса максимум: `GET {base}/models`; если модель известна — один `POST {base}/chat/completions` с одним инструментом `ping` (`{"type":"function","function":{"name":"ping","description":"Reply by calling this tool.","parameters":{"type":"object","properties":{}}}}`), сообщением `Call the ping tool.`, `max_tokens: 16`, без `tool_choice`; `tools = "yes"`, если в ответе есть `tool_calls` с именем `ping`, `"no"` — если ответ текстом, `"unknown"` — ошибка/таймаут
  - контекст — из записи модели в ответе `/models`: `max_model_len` (vLLM), `context_length` (LM Studio, OpenRouter), `context_window`; иначе `null`
  - таймаут каждого запроса 10 с; ключ не попадает в ответ и в логи; ошибка сети — `{ok: false, error: "<текст>"}` с кодом 200

- [ ] **Step 1: Write the failing test**

```ts
// apps/luna/test/provider-check.test.ts — поддельный OpenAI-совместимый сервер Bun.serve на 127.0.0.1:0
import { afterEach, expect, test } from "bun:test";

function fakeModelServer(opts: { tools: boolean; models: unknown[] }) {
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      seen.push(`${req.method} ${url.pathname} ${req.headers.get("authorization") ?? ""}`);
      if (url.pathname.endsWith("/models")) return Response.json({ data: opts.models });
      if (url.pathname.endsWith("/chat/completions")) {
        const message = opts.tools
          ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ping", arguments: "{}" } }] }
          : { role: "assistant", content: "pong" };
        return Response.json({ choices: [{ index: 0, message, finish_reason: "stop" }] });
      }
      return new Response("nope", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, seen, stop: () => server.stop(true) };
}

test("модель с инструментами и контекстом vLLM", async () => {
  const fake = fakeModelServer({ tools: true, models: [{ id: "qwen3-32b", max_model_len: 32768 }] });
  // POST /providers/check {base_url: fake.url, key: "k-123", model: "qwen3-32b"} через серверный каркас
  // ожидание: {ok: true, models: ["qwen3-32b"], tools: "yes", context: 32768}; fake.seen.length <= 2;
  // в fake.seen есть "Bearer k-123"; в ответе нет "k-123"
  fake.stop();
});

test("модель без инструментов — tools: no", async () => {});
test("без model в запросе — берётся первая из списка", async () => {});
test("сервер недоступен — ok: false и текст ошибки, код 200", async () => {});
test("сохранённый провайдер по имени — ключ из файла ключей", async () => {});
```

- [ ] **Step 2: Run tests — FAIL**
- [ ] **Step 3: Implement** по интерфейсам.
- [ ] **Step 4: `bun run check` — PASS**
- [ ] **Step 5: Commit**

```bash
git add apps/luna/src/server/provider-check.ts apps/luna/src/server/app.ts packages/protocol apps/luna/test/provider-check.test.ts
git commit -m "feat(server): /providers/check — models, tool calling, context window"
```

---

### Task 11: клиент и `ProjectsStore`

**Files:**
- Modify: `packages/client/src/client.ts` (методы), `packages/client/src/index.ts`
- Create: `packages/react/src/projects-store.ts`; Modify: `packages/react/src/index.ts`, `packages/react/src/errors.ts` (русские тексты новых кодов)
- Test: `packages/client/test/client-desktop.test.ts`, `packages/react/test/projects-store.test.ts`

**Interfaces:**
- Consumes: схемы `packages/protocol/src/desktop.ts` (Tasks 6–10).
- Produces (`LunaClient`):
  - `listProjects(): Promise<ProjectRow[]>`, `addProject(workdir: string): Promise<ProjectRow>`, `removeProject(workdir: string): Promise<void>`
  - `listAllSessions(): Promise<SessionStatusRow[]>`, `markSeen(sessionId: string): Promise<void>`
  - `stream(signal?: AbortSignal): AsyncGenerator<StreamEvent>` — как поток хода: разбор SSE (`sse.ts`), `parseStreamEvent`
  - `createSession(workdir, { …, access?, confirmFull?, personal? })` — `personal: true` возвращает `{id, workdir}` через новый метод `createPersonalSession(options): Promise<{ id: string; workdir: string }>`
  - `deleteSession(id, { files?: "keep" | "delete" })`
  - `getSettings(): Promise<Settings>`, `patchSettings(patch: SettingsPatch): Promise<Settings>`, `checkProvider(req): Promise<ProviderCheck>`
- Produces (`@luna/react`):
  - `class ProjectsStore` — `constructor({ client, scheduler? })`, `start(): void` (держит `stream()` с переподключением: пауза 1 с, 2 с, 5 с, дальше 5 с; при переподключении — снимок заменяет всё), `stop(): void`, `getSnapshot(): ProjectsView`, `subscribe(fn)`;
    `ProjectsView = { projects: ProjectRow[]; sessions: Record<workdir, SessionStatusRow[]>; connected: boolean; error: string | null }` (замороженный снимок, обновления пакетируются по кадру, как `SessionsStore`)
  - русские тексты в `errors.ts`: `confirm_full_required` → «Полный доступ нужно подтвердить.», `not_a_directory` → «Это не папка.», `invalid_setting` → «Неверное значение настройки: <detail>»

- [ ] **Step 1: Write the failing tests**

```ts
// packages/react/test/projects-store.test.ts — ManualScheduler как в sessions-store.test.ts
test("снимок /stream заполняет проекты и статусы; session_status обновляет строку", async () => {
  const events = [
    { event: "snapshot", sessions: [{ id: "a", workdir: "/w", title: "t", status: "running", updated: 1 }] },
    { event: "session_status", session: { id: "a", workdir: "/w", title: "t", status: "done", updated: 2 } },
  ];
  // fakeClient: listProjects → [{workdir: "/w", …}], stream → async generator по events
  // после start() и flush: sessions["/w"][0].status === "done"; connected === true
});

test("разрыв потока — connected=false, переподключение и новый снимок заменяет старые строки", async () => {});
test("projects_changed — перечитывает listProjects", async () => {});
test("session_removed убирает строку", async () => {});
test("stop() прекращает переподключения и уведомления", async () => {});
```

```ts
// packages/client/test/client-desktop.test.ts — по образцу client.test.ts (локальный Bun.serve-заглушка)
test("stream() разбирает события и прекращается по signal", async () => {});
test("checkProvider не кладёт ключ в URL", async () => {});
test("patchSettings 400 → ServerError с code invalid_setting", async () => {});
```

- [ ] **Step 2: Run tests — FAIL**
- [ ] **Step 3: Implement** по интерфейсам.
- [ ] **Step 4: `bun run check` — PASS**
- [ ] **Step 5: Commit**

```bash
git add packages/client packages/react
git commit -m "feat(client,react): desktop endpoints and ProjectsStore"
```

---

### Task 12: документация и smoke

**Files:**
- Modify: `docs/protocol.md` (новые маршруты, `/stream`, поля `status`, `access`, `offline`, `warnings`, коды ошибок)
- Modify: `README.md` (уровни доступа, `--access`, `/access`, `[network] offline`, `[model] max_concurrent`, `[personal] dir`, `vision` у своего сервера)
- Modify: `scripts/ci/smoke-server.sh` (после существующих проверок: `POST /projects`, `GET /stream` до снимка, `PATCH /settings {offline: true}`, `POST /providers/check` к поддельному endpoint'у смоука)
- Test: сам smoke

- [ ] **Step 1:** дописать проверки в `smoke-server.sh` (на `curl` с bearer-токеном из
  `server.json`, как остальной скрипт): ожидания — `200`, в `/stream` первая строка
  `data:` содержит `"event":"snapshot"`, `/providers/check` отвечает `"tools":"yes"`
  (поддельный endpoint смоука научить отвечать `tool_calls` на сообщение `Call the ping tool.`).
- [ ] **Step 2:** `bun run build && bun run smoke` — PASS.
- [ ] **Step 3:** обновить `docs/protocol.md` и `README.md`.
- [ ] **Step 4:** `bun run check` — PASS.
- [ ] **Step 5: Commit**

```bash
git add docs/protocol.md README.md scripts/ci/smoke-server.sh
git commit -m "docs: desktop endpoints, access levels, offline mode; smoke for new routes"
```

---

## Что дальше

План D1b (само приложение): Electron-оболочка `apps/desktop`, сервер рядом, окно
«Мастерской», настройки и мастер, уведомления, сборки `.dmg` / `.exe` / `.zip`, Playwright
для Electron в CI на Windows и macOS, critique и polish. Пишется после слияния D1a: он
опирается на `LunaClient` и `ProjectsStore` из Task 11.
