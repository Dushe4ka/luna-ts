/**
 * `luna` без аргументов, `luna --resume ID`, `luna --continue`: полноэкранный TUI поверх
 * локального сервера (перенос `_run_tui_path` и `run_tui` из `PY/luna/cli.py`).
 *
 * Порядок:
 * 1. Разбор флагов; stdin и stdout — терминал, иначе подсказка про `luna run` и код 2.
 * 2. Первый запуск без проекта. Доверие — до чтения проектных настроек.
 * 3. Конфиг, провайдер, модель и ключ проверяются заранее (`buildProvider`): ошибка —
 *    `luna: <сообщение>` и код 2, сервер не запускается.
 * 4. `--resume` / `--continue` — выбор сессии по журналу (Python `_resolve_resume`).
 * 5. `ensureRunning` → `LunaClient`; без `--resume`/`--continue` — новая сессия на сервере.
 * 6. `detectDark()` → `resolveTheme` → `createCliRenderer` (R3) → `LunaApp`; ждать выхода,
 *    `renderer.destroy()` восстанавливает терминал на любом пути выхода.
 *
 * OpenTUI и React грузятся только при показе мастера или в `launchTui`,
 * а `luna --version` не грузит этот модуль вовсе.
 */
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ServerError } from "@luna/client";
import {
  type AccessLevel,
  conversations,
  EventLog,
  ProjectIndex,
  readTextBounded,
  type SessionInfo,
  toAbsPath,
  userConfigDir,
  userStateDir,
  Workspace,
  withFileLockAsync,
} from "@luna/core";
import type { CliRenderer, CliRendererConfig } from "@opentui/core";
import type { ReactNode } from "react";
import { ACCESS_FLAG_ERROR, flagAccess, sessionAccess } from "../access.ts";
import { launchModel, profile, ready, type Selection } from "../cli/setup-profile.ts";
import { clientAt, interactiveServer, terminal, wizard } from "../cli/wizard.ts";
import {
  type CliDeps,
  chooseWorkspace,
  confirmFullAccess,
  defaultConnect,
  ensureTrusted,
  errorText,
  keyWarning,
  placeWarnings,
  type ServerAddress,
} from "../cli.ts";
import { type LunaConfig, loadConfig } from "../config/config.ts";
import { writePrivate } from "../config/files.ts";
import { mergeProviders } from "../config/providers.ts";
import { homeOrRoot, personalDir } from "../server/personal.ts";
import { CANCEL_SIGNALS, SIGNAL_EXIT } from "../signals.ts";
import { dbPath as appDbPath } from "../store.ts";
import { detectDark } from "../ui/termbg.ts";
import { resolveTheme } from "../ui/themes/index.ts";
import type { ErrorFeed, LunaAppProps } from "./app.tsx";
import type { Host } from "./management/host.ts";

/** Подсказка без терминала. */
export const NEEDS_TERMINAL = 'luna: the TUI needs a terminal; use luna run "…"';

/** Сколько ждать, пока рендерер вернёт терминал, мс. */
const CLOSE_WAIT_MS = 2_000;

/** Что получает рендерер: пропсы `LunaApp` без `onExit` (его ставит сам запуск). */
export interface TuiLaunch {
  props: Omit<LunaAppProps, "onExit">;
  planner?: PlannerBase;
}

/** Ошибка запуска с готовым текстом и кодом выхода. */
class TuiExit extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = "TuiExit";
  }
}

function parseTuiArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      planner: { type: "boolean" },
      "local-only": { type: "boolean" },
      resume: { type: "string" },
      continue: { type: "boolean", short: "c", default: false },
      provider: { type: "string" },
      model: { type: "string" },
      // ask / edits / auto / full — уровень новой сессии
      access: { type: "string" },
    },
  });
}

function trusted(deps: CliDeps, dbPath: string): boolean {
  const index = new ProjectIndex(dbPath, { readonly: true });
  try {
    return index.isTrusted(toAbsPath(resolve(deps.cwd)));
  } finally {
    index.close();
  }
}

/**
 * Точка входа TUI. Возвращает код выхода: 0 — обычный выход, 130 — двойной Ctrl+C, 2 — нет
 * терминала, плохие флаги, провайдер или сессия, 1 — недоверенная папка или сбой сервера.
 */
export async function runTui(
  argv: string[],
  deps: CliDeps,
  usage: string,
  selected?: Selection,
): Promise<number> {
  let values: ReturnType<typeof parseTuiArgs>["values"];
  try {
    ({ values } = parseTuiArgs(argv));
    if (values.resume !== undefined && values.continue) {
      throw new Error("--resume and --continue cannot be used together");
    }
  } catch (err) {
    deps.err(`${usage}\n${errorText(err)}\n`);
    return 2;
  }
  const access = flagAccess(values);
  if (access === null) {
    deps.err(`${ACCESS_FLAG_ERROR}\n`);
    return 2;
  }
  if (!terminal(deps)) {
    deps.err(`${NEEDS_TERMINAL}\n`);
    return 2;
  }
  if (values.planner || values["local-only"]) {
    if (
      !values.planner ||
      values.continue ||
      values.model !== undefined ||
      values.provider !== undefined ||
      values.access !== undefined ||
      values.resume === ""
    ) {
      deps.err("usage: luna --planner [--local-only] [--resume ID]\n");
      return 2;
    }
    return plannerEntry(deps, !!values["local-only"], values.resume);
  }
  const dbPath = appDbPath(deps.env);
  const resume = values.continue || values.resume !== undefined;
  // Явный ID личного чата не даёт прав на папку, из которой запущен терминал.
  // Номер и --continue по-прежнему относятся только к выбранной папке.
  const exact =
    values.resume === undefined || sessionNumber(values.resume)
      ? null
      : sessionById(dbPath, values.resume);
  let personal =
    homeOrRoot(toAbsPath(resolve(deps.cwd)), deps.env) ||
    (exact !== null && exact.workdir === toAbsPath(personalDir(deps.env)));
  const automatic = !resume && !values.provider && !values.model;
  if (automatic && (personal || !trusted(deps, dbPath))) {
    if (!selected) {
      let user: LunaConfig | undefined;
      try {
        user = profile(deps.env);
      } catch {
        // Восстановление профиля тоже не требует доступа к проекту.
      }
      if (!user || !ready(user, deps.env)) {
        if (!deps.ask) {
          const choice = await plannerChoice(deps, user);
          if (choice !== null) return choice;
        }
        const result = await (await import("../cli/setup.ts")).configure(deps, user);
        if (!result) return 130;
        if (result.action === "save") return 0;
        selected = result.selection;
      }
    }
    if (selected) personal = true;
  }
  if (!personal) {
    const choice = await chooseWorkspace(deps, dbPath, !resume);
    if (!choice) return 1;
    personal = choice === "personal";
  }
  if (access === "full" && !(await confirmFullAccess(deps))) return 1;
  try {
    let config: LunaConfig;
    try {
      config = resolveConfig(deps, { ...values, ...selected, access }, personal);
    } catch (err) {
      if (!(err instanceof TuiExit) || !automatic || selected || personal) throw err;
      if (!deps.ask) {
        const entry = await plannerChoice(deps);
        if (entry !== null) return entry;
      }
      const result = await (await import("../cli/setup.ts")).configure(deps);
      if (!result) return 130;
      if (result.action === "save") return 0;
      config = resolveConfig(deps, { ...result.selection, access }, false);
    }
    const workdir = config.workdir;
    if (personal) {
      if (homeOrRoot(toAbsPath(workdir), deps.env))
        throw new TuiExit("luna: укажите отдельную папку для личных чатов.", 2);
      const managed = join(toAbsPath(userStateDir(deps.env)), "personal");
      if (workdir !== managed && !(await ensureTrusted({ ...deps, cwd: workdir }, dbPath)))
        return 1;
    }
    const resumed = resume ? pickSession(dbPath, workdir, values.resume ?? null, exact) : null;
    return await openTui(deps, config, resumed, access, personal);
  } catch (err) {
    if (!(err instanceof TuiExit)) throw err;
    deps.err(`${err.message}\n`);
    return err.code;
  }
}

/**
 * Конфиг с флагами и проверенным провайдером (как `runPrompt` у `luna run`): папка — текущая
 * (доверие проверено для неё), модель — разрешённая `buildProvider`.
 */
function resolveConfig(
  deps: CliDeps,
  values: {
    provider?: string | undefined;
    model?: string | undefined;
    access?: AccessLevel | undefined;
  },
  personal: boolean,
): LunaConfig {
  let config: LunaConfig;
  const cwd = personal ? userConfigDir(deps.env) : deps.cwd;
  try {
    config = loadConfig({
      cli: { provider: values.provider, model: values.model, access: values.access },
      env: deps.env,
      cwd,
    });
    // --provider без --model: модель из конфига принадлежит прежнему провайдеру
    if (values.provider && !values.model) {
      const base = loadConfig({ env: deps.env, cwd });
      if (base.provider !== config.provider) config = { ...config, model: null };
    }
  } catch (err) {
    throw new TuiExit(`luna: ${errorText(err)}`, 2);
  }
  for (const warning of config.warnings) deps.err(`warning: ${warning}\n`);
  if (!personal && resolve(deps.cwd, config.workdir) !== resolve(deps.cwd)) {
    deps.err(
      `warning: luna ignores the workdir '${config.workdir}' ([agent] workdir / ` +
        "LUNA_WORKDIR) and works in the current folder\n",
    );
  }
  let model: string;
  try {
    // ошибка провайдера, модели или ключа — сразу, а не внутри сервера
    model = launchModel(config, deps.env);
  } catch (err) {
    throw new TuiExit(`luna: ${errorText(err)}`, 2);
  }
  return {
    ...config,
    model,
    workdir: personal ? toAbsPath(personalDir(deps.env)) : new Workspace(deps.cwd).root,
  };
}

/** В `luna sessions` до 100 разговоров. Длинный ID может состоять только из цифр. */
function sessionNumber(value: string): boolean {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100;
}

function sessionById(dbPath: string, id: string): SessionInfo | null {
  const log = new EventLog(dbPath);
  try {
    return log.info(id);
  } finally {
    log.close();
  }
}

/**
 * Сессия для `--continue` (`resume === null`) или `--resume ID|N` (Python `_resolve_resume`):
 * разговоры папки, новые первыми; `N` — номер в этом списке (как `luna sessions`). В отличие
 * от Python неизвестный id — ошибка, а не пустой разговор под этим id; выбор без значения —
 * `/sessions` внутри TUI.
 */
function pickSession(
  dbPath: string,
  workdir: string,
  resume: string | null,
  known: SessionInfo | null,
): string {
  const abs = toAbsPath(workdir);
  if (resume === null || sessionNumber(resume)) {
    const log = new EventLog(dbPath);
    try {
      const position = resume === null ? 1 : Number(resume);
      const row = conversations(log, abs, position)[position - 1];
      if (row) return row.id;
      if (resume === null) throw new TuiExit("luna: no previous session for this directory", 2);
      const byId = log.info(resume);
      if (byId?.workdir === abs) return byId.id;
    } finally {
      log.close();
    }
  }
  if (known !== null && known.workdir === abs) return known.id;
  throw new TuiExit(`luna: no session '${resume}' in this directory`, 2);
}

/** Сервер, сессия, тема — и сам TUI. */
async function openTui(
  deps: CliDeps,
  config: LunaConfig,
  resumed: string | null,
  access: AccessLevel | undefined,
  personal: boolean,
) {
  let server: ServerAddress;
  let client: ReturnType<typeof clientAt>;
  try {
    server = await interactiveServer(deps);
    client = clientAt(deps, server);
  } catch (err) {
    throw new TuiExit(`luna: cannot start the local server: ${errorText(err)}`, 1);
  }
  const registry = mergeProviders(config.customProviders);
  const spec = registry[config.provider] ?? null;
  const warning = keyWarning(
    { config, keyVar: spec?.envVar ?? null, keySpec: spec },
    deps.env,
    server,
  );
  if (warning !== null) deps.err(warning);
  for (const text of placeWarnings(deps.env, server)) deps.err(text);
  try {
    let sessionId = resumed;
    if (sessionId === null) {
      try {
        const options = {
          provider: config.provider,
          ...(config.model ? { model: config.model } : {}),
          ...sessionAccess(config, access),
        };
        if (personal) {
          const settings = await client.getSettings();
          if (!settings.personal_dir || toAbsPath(settings.personal_dir) !== config.workdir) {
            throw new TuiExit("luna: проверьте папку личных чатов на сервере.", 1);
          }
          const created = await client.createPersonalSession({
            ...options,
            expectedPersonalDir: config.workdir,
          });
          if (toAbsPath(created.workdir) !== config.workdir)
            throw new TuiExit("luna: папка личных чатов изменилась. Повторите запуск.", 1);
          sessionId = created.id;
          config = { ...config, workdir: created.workdir };
        } else {
          sessionId = await client.createSession(config.workdir, options);
        }
      } catch (err) {
        if (!(err instanceof ServerError)) throw err;
        if (err.code === "personal_dir_changed")
          throw new TuiExit("luna: папка личных чатов изменилась. Повторите запуск.", 1);
        if (err.code === "personal_dir_unsafe")
          throw new TuiExit("luna: укажите отдельную папку для личных чатов.", 2);
        throw new TuiExit(`luna: ${err.message}`, 1);
      }
    } else if (access !== undefined) {
      // продолжение разговора: флаг меняет уровень этой сессии, как `/access` (full уже
      // подтверждён в терминале)
      try {
        await client.runCommand(
          sessionId,
          `/access ${access}${access === "full" ? " --confirmed" : ""}`,
          config.workdir,
        );
      } catch (err) {
        if (!(err instanceof ServerError)) throw err;
        throw new TuiExit(`luna: ${err.message}`, 1);
      }
    }
    // R3: фон терминала — до рендерера (два OSC-запроса не конфликтуют); TUI меряется всегда,
    // как Python `_terminal_is_dark(tui=True)`: `/theme` предлагает «Авто»
    const dark = await (deps.detectDark ?? (() => detectDark({ env: deps.env })))();
    const { warnings } = resolveTheme(config.theme, { darkTerminal: dark, env: deps.env });
    const launch: TuiLaunch = {
      props: {
        client,
        workdir: config.workdir,
        sessionId,
        provider: config.provider,
        model: config.model,
        themeChoice: config.theme,
        language: config.language,
        darkTerminal: dark,
        motion: config.motion,
        env: deps.env,
        themeWarnings: warnings,
      },
    };
    return await (deps.tuiLaunch ?? launchTui)(launch);
  } finally {
    await client.close();
  }
}

/** Что можно подменить в {@link launchTui} (тесты). */
export interface LaunchDeps {
  /** Фабрика рендерера; по умолчанию `createCliRenderer` OpenTUI. */
  createRenderer?: (config: CliRendererConfig) => Promise<CliRenderer>;
  /** Корневой компонент; по умолчанию `LunaApp`. */
  App?: (props: LunaAppProps) => ReactNode;
  /** Вывод в stderr (сообщение о падении). */
  err?: (text: string) => void;
  /** Монотонные часы, мс (окно двойного Ctrl+C запасного обработчика). */
  now?: () => number;
}

/**
 * Настоящий рендерер: `createCliRenderer({ exitOnCtrlC: false })` (Ctrl+C разбирает
 * `LunaApp`), `LunaApp` до `onExit`, затем `destroy()` и ожидание `closed` — терминал
 * восстановлен и при исключении. Сигналы (SIGINT/SIGTERM/SIGHUP) завершают TUI с кодом сигнала;
 * свои обработчики ставятся до рендерера, поэтому срабатывают раньше его `exitSignals`.
 *
 * Защита от «застревания»:
 * - `LunaApp` обёрнут в {@link CrashGuard}: ошибка отрисовки — выход с кодом 1, после
 *   `destroy()` в stderr `luna: <сообщение>`;
 * - запасной обработчик клавиш на `renderer.keyInput` работает и без дерева приложения:
 *   Ctrl+Q — выход 0, второй Ctrl+C в течение секунды — 130.
 *
 * Необработанные ошибки процесса (`uncaughtException`, `unhandledRejection`): консоль OpenTUI
 * поверх экрана не открывается (`openConsoleOnError: false`); пока TUI на экране, ошибка —
 * тост уровня error ({@link ErrorFeed} в `LunaApp`), а после `destroy()` все такие ошибки
 * (без повторов) печатаются в stderr как `luna: <сообщение>`, чтобы не потеряться.
 */
export async function launchTui(launch: TuiLaunch, deps: LaunchDeps = {}): Promise<number> {
  const [{ createCliRenderer }, { createRoot }, { LunaApp }, { CrashGuard }, { exitKeyHandler }] =
    await Promise.all([
      import("@opentui/core"),
      import("@opentui/react"),
      import("./app.tsx"),
      import("./crash-guard.tsx"),
      import("./exit-keys.ts"),
    ]);
  const App = deps.App ?? LunaApp;
  const ui = launch.planner ? await plannerUI() : null;
  const { themeChoice, env, darkTerminal } = launch.props;
  const theme = ui?.buildTuiTheme(resolveTheme(themeChoice, { env, darkTerminal }).theme);
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  const { promise: exited, resolve: exit } = Promise.withResolvers<number>();
  let crash: unknown = null;
  const onCrash = (error: unknown): void => {
    crash ??= error;
    exit(1);
  };
  const handlers = CANCEL_SIGNALS.map((signal) => {
    const handler = () => exit(SIGNAL_EXIT[signal]);
    process.once(signal, handler);
    return [signal, handler] as const;
  });
  const onKey = exitKeyHandler(exit, deps.now);
  const errors = processErrors();
  let renderer: CliRenderer | null = null;
  let root: ReturnType<typeof createRoot> | null = null;
  try {
    renderer = await (deps.createRenderer ?? createCliRenderer)({
      exitOnCtrlC: false,
      // ошибки — тостом и в stderr после выхода, а не консолью поверх экрана
      openConsoleOnError: false,
      // рендерер разрушили не мы (сигнал из его `exitSignals`): выйти, а не висеть
      onDestroy: () => exit(0),
    });
    // раньше обработчиков приложения: выход работает, даже если дерево разобрано
    renderer.keyInput.on("keypress", onKey);
    root = createRoot(renderer);
    root.render(
      <CrashGuard onCrash={onCrash}>
        {launch.planner && ui && theme ? (
          <PlannerScreen ui={ui} theme={theme} base={launch.planner} onExit={exit} />
        ) : (
          <App {...launch.props} errors={errors.feed} onExit={exit} />
        )}
      </CrashGuard>,
    );
    return await exited;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    try {
      root?.unmount();
    } catch {
      // дерево уже разобрано: терминал всё равно вернёт `destroy`
    }
    if (renderer !== null) {
      try {
        renderer.keyInput.off("keypress", onKey);
      } finally {
        renderer.destroy();
        await closedWithin(renderer.closed, CLOSE_WAIT_MS);
      }
    }
    errors.dispose();
    // после `destroy`: терминал уже восстановлен, сообщение не затрёт полноэкранный режим
    for (const text of errors.seen()) err(`luna: ${text}\n`);
    if (crash !== null) err(`luna: ${errorText(crash)}\n`);
  }
}

/**
 * Перехват `uncaughtException` и `unhandledRejection` на время TUI: подписчик (приложение)
 * получает текст каждой ошибки сразу, `seen()` — все различные тексты для stderr после выхода.
 */
function processErrors(): { feed: ErrorFeed; seen(): string[]; dispose(): void } {
  const texts: string[] = [];
  const listeners = new Set<(text: string) => void>();
  const onError = (error: unknown): void => {
    const text = errorText(error);
    if (!texts.includes(text)) texts.push(text);
    for (const fn of listeners) fn(text);
  };
  process.on("uncaughtException", onError);
  process.on("unhandledRejection", onError);
  return {
    feed: {
      subscribe(fn) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    },
    seen: () => [...texts],
    dispose() {
      listeners.clear();
      process.off("uncaughtException", onError);
      process.off("unhandledRejection", onError);
    },
  };
}

/** Ждать `closed` не дольше `ms`: зависший нативный слой не держит выход. */
async function closedWithin(closed: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closed.catch(() => {}),
      new Promise<void>((done) => {
        timer = setTimeout(done, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function plannerChoice(deps: CliDeps, config?: LunaConfig) {
  const { SecretInterrupted } = await import("../cli/secret.ts");
  const choice = await wizard(deps, config?.theme ?? "auto", config?.language ?? "", (ask) =>
    ask({
      title: "Первый запуск",
      rows: [
        ["model", "Настроить модель"],
        ["planner", "Открыть планировщик без модели"],
        ["local", "Только это устройство"],
      ],
      hint: "luna --planner · без модели\n--local-only · только на этом устройстве",
    }),
  ).catch((error) => {
    if (error instanceof SecretInterrupted) return null;
    throw error;
  });
  if (!choice) return 130;
  return choice === "planner" || choice === "local" ? plannerEntry(deps, choice === "local") : null;
}
// Сессии без реплик не попадают в список чатов, даже если уже есть черновики.
async function plannerSession(
  client: ReturnType<typeof clientAt>,
  env: CliDeps["env"],
  profileId: string,
  expectedPersonalDir: string,
) {
  const key = createHash("sha256")
    .update(JSON.stringify([profileId, expectedPersonalDir]))
    .digest("hex");
  const path = join(userStateDir(env), "planner", key);
  return withFileLockAsync(`${path}.lock`, async () => {
    let id: string | undefined;
    try {
      id = readTextBounded(path, 256).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (id && /^[a-zA-Z0-9_-]+$/.test(id)) {
      try {
        await client.sessionSchedules(id);
        return { id, workdir: expectedPersonalDir };
      } catch (error) {
        if (!(error instanceof ServerError && error.status === 404)) throw error;
      }
    }
    const created = await client.createPersonalSession({ expectedPersonalDir });
    if (toAbsPath(created.workdir) === expectedPersonalDir) writePrivate(path, created.id);
    return created;
  });
}

/** Отдельный экран до настройки модели. Не монтирует чат, опрос агентов и /state. */
async function plannerEntry(deps: CliDeps, localOnly: boolean, resume?: string) {
  const { openPlannerWithoutModel } = await import("../offline.ts");
  const { planner } = await import("./management/planner.ts");
  const { SecretInterrupted } = await import("../cli/secret.ts");
  try {
    const { env, environment } = openPlannerWithoutModel({ env: deps.env, localOnly });
    const local = { ...deps, env };
    const expectedPersonalDir = toAbsPath(personalDir(env));
    if (!resume) {
      if (homeOrRoot(expectedPersonalDir, env))
        throw new TuiExit("Укажите отдельную папку для личных чатов.", 2);
      if (
        expectedPersonalDir !== join(toAbsPath(userStateDir(env)), "personal") &&
        !(await ensureTrusted({ ...local, cwd: expectedPersonalDir }, appDbPath(env)))
      )
        return 1;
    }
    const server = await (deps.connect ?? defaultConnect)(env, (text) => deps.err(`${text}\n`));
    const client = clientAt(local, server);
    try {
      let themeChoice = "auto";
      try {
        themeChoice = profile(env).theme;
      } catch {
        /* Устаревший провайдер не мешает работе с расписанием. */
      }
      const session = resume
        ? (await client.listAllSessions()).find((row) => row.id === resume)
        : await plannerSession(client, env, environment.profileFingerprint, expectedPersonalDir);
      if (!session) throw new TuiExit("Чат недоступен. Проверьте ID.", 2);
      const { id: sessionId, workdir } = session;
      if (
        homeOrRoot(toAbsPath(workdir), env) ||
        (!resume && toAbsPath(workdir) !== expectedPersonalDir)
      )
        throw new TuiExit("Проверьте папку планировщика на сервере.", 1);
      let notice = "";
      const base = {
        env,
        client,
        workdir,
        sessionId,
        withoutModel: true,
        closed: true,
        offline: !environment.telegram,
        takeNotice: () => {
          const text = notice;
          notice = "";
          return text;
        },
        notice: (text: string) => {
          notice = text;
        },
        open: (_: string, id: string) => {
          notice = `Чат · ${id}`;
        },
        secret: async () => false,
        command: async () => {},
        refresh: async () => {},
        setOffline: () => {},
        setChannels: () => {},
      };
      // Сценарный ввод CLI не требует загрузки нативного рендерера.
      if (deps.ask) {
        await wizard(local, themeChoice, "", async (ask) =>
          planner({
            ...base,
            pick: (title, options, current) =>
              ask({
                title,
                rows: options.map(([id, label]) => [id, label]),
                ...(current ? { focus: current } : {}),
              }),
            input: (title, initial, hint) =>
              ask({ title, input: "text", hint: hint ?? initial ?? "" }),
            review: async (title, body, action) =>
              !!action &&
              (await ask({
                title,
                hint: body,
                rows: [
                  ["no", "Отмена"],
                  ["yes", action],
                ],
              })) === "yes",
          }),
        );
        return 0;
      }
      const darkTerminal = await (deps.detectDark?.() ?? detectDark({ env }));
      return await (deps.tuiLaunch ?? launchTui)({
        planner: base,
        props: {
          client,
          sessionId,
          workdir,
          env,
          provider: "",
          model: null,
          motion: false,
          themeChoice,
          darkTerminal,
        },
      });
    } finally {
      await client.close();
    }
  } catch (error) {
    if (error instanceof SecretInterrupted) return 130;
    deps.err(
      error instanceof TuiExit
        ? `${error.message}\n`
        : "Планировщик недоступен. Проверьте профиль и политику локального сервера. При конфликте согласуйте его перезапуск.\n",
    );
    return error instanceof TuiExit ? error.code : 1;
  }
}

async function plannerUI() {
  const [
    { useState, useEffect },
    { ChoiceModal },
    { FieldModal, ReviewModal },
    { ModalLayer },
    { ThemeContext, buildTuiTheme },
    { planner },
  ] = await Promise.all([
    import("react"),
    import("./modals/choice.tsx"),
    import("./modals/management.tsx"),
    import("./modals/layer.tsx"),
    import("./theme.ts"),
    import("./management/planner.ts"),
  ]);
  return {
    useState,
    useEffect,
    ChoiceModal,
    FieldModal,
    ReviewModal,
    ModalLayer,
    ThemeContext,
    buildTuiTheme,
    planner,
  };
}
type PlannerBase = Omit<Host, "pick" | "input" | "review"> & { takeNotice(): string };
function PlannerScreen({
  ui,
  theme,
  base,
  onExit,
}: {
  ui: Awaited<ReturnType<typeof plannerUI>>;
  theme: import("./theme.ts").TuiTheme;
  base: PlannerBase;
  onExit: LunaAppProps["onExit"];
}) {
  const {
    useState,
    useEffect,
    ChoiceModal,
    FieldModal,
    ReviewModal,
    ModalLayer,
    ThemeContext,
    planner,
  } = ui;
  const [modal, setModal] = useState<ReactNode>(null);
  useEffect(() => {
    let closed = false;
    let cancel: (() => void) | undefined;
    let key = 0;
    function ask<T>(fallback: T, render: (done: (value: T) => void) => ReactNode): Promise<T> {
      if (closed) return Promise.resolve(fallback);
      return new Promise((resolve) => {
        cancel = () => resolve(fallback);
        const body = render((value) => {
          cancel = undefined;
          setModal(null);
          resolve(value);
        });
        setModal(<ModalLayer key={++key}>{body}</ModalLayer>);
      });
    }
    const host: Host = {
      ...base,
      pick: (title, options, current) => {
        const notice = base.takeNotice();
        const heading = notice ? `${notice}\n${title}` : title;

        return ask<string | null>(null, (done) => (
          <ChoiceModal
            title={heading}
            items={options.map(([value, label]) => ({ value, label }))}
            {...(current ? { current } : {})}
            onPick={done}
          />
        ));
      },
      input: (title, initial = "", hint = "") =>
        ask<string | null>(null, (done) => (
          <FieldModal title={title} initial={initial} hint={hint} onDone={done} />
        )),
      review: (title, body, action) =>
        ask(false, (done) => (
          <ReviewModal title={title} body={body} {...(action ? { action } : {})} onDone={done} />
        )),
    };
    void planner(host)
      .then(async () => {
        const notice = base.takeNotice();
        if (notice && !closed) await host.review("Планировщик", notice);
        if (!closed) onExit?.(0);
      })
      .catch(async () => {
        if (closed) return;
        await host.review(
          "Планировщик",
          "Проверьте доступ к локальному серверу и откройте планировщик заново.",
        );
        if (!closed) onExit?.(1);
      });
    return () => {
      closed = true;
      cancel?.();
    };
  }, [onExit, base, planner, ChoiceModal, FieldModal, ModalLayer, ReviewModal]);
  return (
    <ThemeContext.Provider value={theme}>
      {modal ?? <text fg={theme.color.text}>Планировщик…</text>}
    </ThemeContext.Provider>
  );
}
