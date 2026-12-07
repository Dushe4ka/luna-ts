/**
 * `luna` без аргументов, `luna --resume ID`, `luna --continue`: полноэкранный TUI поверх
 * локального сервера (перенос `_run_tui_path` и `run_tui` из `PY/luna/cli.py`).
 *
 * Порядок:
 * 1. Разбор флагов; stdin и stdout — терминал, иначе подсказка про `luna run` и код 2.
 * 2. Доверие папки (`ensureTrusted`) — до чтения проектных настроек.
 * 3. Конфиг, провайдер, модель и ключ проверяются заранее (`buildProvider`): ошибка —
 *    `luna: <сообщение>` и код 2, сервер не запускается.
 * 4. `--resume` / `--continue` — выбор сессии по журналу (Python `_resolve_resume`).
 * 5. `ensureRunning` → `LunaClient`; без `--resume`/`--continue` — новая сессия на сервере.
 * 6. `detectDark()` → `resolveTheme` → `createCliRenderer` (R3) → `LunaApp`; ждать выхода,
 *    `renderer.destroy()` восстанавливает терминал на любом пути выхода.
 *
 * OpenTUI и React грузятся только в `launchTui`: проверки и ошибки до запуска их не трогают,
 * а `luna --version` не грузит этот модуль вовсе.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { LunaClient, ServerError } from "@luna/client";
import {
  type AccessLevel,
  conversations,
  EventLog,
  type SessionInfo,
  toAbsPath,
  Workspace,
} from "@luna/core";
import type { CliRenderer, CliRendererConfig } from "@opentui/core";
import type { ReactNode } from "react";
import { ACCESS_FLAG_ERROR, flagAccess, sessionAccess } from "../access.ts";
import {
  type CliDeps,
  confirmFullAccess,
  defaultConnect,
  ensureTrusted,
  errorText,
  keyWarning,
  placeWarnings,
  type ServerAddress,
} from "../cli.ts";
import { type LunaConfig, loadConfig } from "../config/config.ts";
import { buildProvider, mergeProviders } from "../config/providers.ts";
import { bypassProxyForLocal } from "../noproxy.ts";
import { CANCEL_SIGNALS, SIGNAL_EXIT } from "../signals.ts";
import { dbPath as appDbPath } from "../store.ts";
import { detectDark } from "../ui/termbg.ts";
import { resolveTheme } from "../ui/themes/index.ts";
import type { ErrorFeed, LunaAppProps } from "./app.tsx";

/** Подсказка без терминала. */
export const NEEDS_TERMINAL = 'luna: the TUI needs a terminal; use luna run "…"';

/** Сколько ждать, пока рендерер вернёт терминал, мс. */
const CLOSE_WAIT_MS = 2_000;

/** Что получает рендерер: пропсы `LunaApp` без `onExit` (его ставит сам запуск). */
export interface TuiLaunch {
  props: Omit<LunaAppProps, "onExit">;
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
      resume: { type: "string" },
      continue: { type: "boolean", short: "c", default: false },
      provider: { type: "string" },
      model: { type: "string" },
      // ask / edits / auto / full — уровень новой сессии
      access: { type: "string" },
    },
  });
}

/** Терминал ли stdin и stdout (TUI рисует в stdout). */
const isTerminal = (deps: CliDeps): boolean =>
  deps.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);

/**
 * Точка входа TUI. Возвращает код выхода: 0 — обычный выход, 130 — двойной Ctrl+C, 2 — нет
 * терминала, плохие флаги, провайдер или сессия, 1 — недоверенная папка или сбой сервера.
 */
export async function runTui(argv: string[], deps: CliDeps, usage: string): Promise<number> {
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
  if (!isTerminal(deps)) {
    deps.err(`${NEEDS_TERMINAL}\n`);
    return 2;
  }
  const dbPath = appDbPath(deps.env);
  if (!(await ensureTrusted(deps, dbPath))) return 1;
  if (access === "full" && !(await confirmFullAccess(deps))) return 1;
  try {
    const config = resolveConfig(deps, { ...values, access });
    const workdir = config.workdir;
    const resumed =
      values.continue || values.resume !== undefined
        ? pickSession(dbPath, workdir, values.resume ?? null)
        : null;
    return await openTui(deps, config, resumed, access);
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
): LunaConfig {
  let config: LunaConfig;
  try {
    config = loadConfig({
      cli: { provider: values.provider, model: values.model, access: values.access },
      env: deps.env,
      cwd: deps.cwd,
    });
    // --provider без --model: модель из конфига принадлежит прежнему провайдеру
    if (values.provider && !values.model) {
      const base = loadConfig({ env: deps.env, cwd: deps.cwd });
      if (base.provider !== config.provider) config = { ...config, model: null };
    }
  } catch (err) {
    throw new TuiExit(`luna: ${errorText(err)}`, 2);
  }
  for (const warning of config.warnings) deps.err(`warning: ${warning}\n`);
  if (resolve(deps.cwd, config.workdir) !== resolve(deps.cwd)) {
    deps.err(
      `warning: luna ignores the workdir '${config.workdir}' ([agent] workdir / ` +
        "LUNA_WORKDIR) and works in the current folder\n",
    );
  }
  let model: string;
  try {
    // ошибка провайдера, модели или ключа — сразу, а не внутри сервера
    ({ model } = buildProvider(config.provider, config.model, {
      env: deps.env,
      registry: mergeProviders(config.customProviders),
    }));
  } catch (err) {
    throw new TuiExit(`luna: ${errorText(err)}`, 2);
  }
  return { ...config, model, workdir: new Workspace(deps.cwd).root };
}

/**
 * Сессия для `--continue` (`resume === null`) или `--resume ID|N` (Python `_resolve_resume`):
 * разговоры папки, новые первыми; `N` — номер в этом списке (как `luna sessions`). В отличие
 * от Python неизвестный id — ошибка, а не пустой разговор под этим id; выбор без значения —
 * `/sessions` внутри TUI.
 */
function pickSession(dbPath: string, workdir: string, resume: string | null): string {
  const log = new EventLog(dbPath);
  let rows: SessionInfo[];
  let known: SessionInfo | null = null;
  const abs = toAbsPath(workdir);
  try {
    rows = conversations(log, abs);
    if (resume !== null) known = log.info(resume);
  } finally {
    log.close();
  }
  if (resume === null) {
    const latest = rows[0];
    if (latest === undefined) throw new TuiExit("luna: no previous session for this directory", 2);
    return latest.id;
  }
  if (/^\d+$/.test(resume)) {
    const row = rows[Number(resume) - 1];
    if (row !== undefined) return row.id;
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
) {
  let server: ServerAddress;
  try {
    server = await (deps.connect ?? defaultConnect)(deps.env, (text) => deps.err(`${text}\n`));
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
  // клиент идёт на 127.0.0.1 с bearer-токеном: мимо `HTTP_PROXY` (см. JSDoc `LunaClient`)
  bypassProxyForLocal(process.env);
  const client = new LunaClient({ baseUrl: server.url, token: server.token });
  try {
    let sessionId = resumed;
    if (sessionId === null) {
      try {
        sessionId = await client.createSession(config.workdir, {
          provider: config.provider,
          ...(config.model ? { model: config.model } : {}),
          ...sessionAccess(config, access),
        });
      } catch (err) {
        if (!(err instanceof ServerError)) throw err;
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
        <App {...launch.props} errors={errors.feed} onExit={exit} />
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
