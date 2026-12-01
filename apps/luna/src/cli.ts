#!/usr/bin/env bun
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import {
  cost,
  EventLog,
  gcUndo,
  lookup,
  PinnedFiles,
  ProjectIndex,
  type Provider,
  rejectAll,
  Session,
  toAbsPath,
  UndoDisabled,
  UndoJournal,
  userStateDir,
  Workspace,
} from "@luna/core";
import { addUsage, assertNever, emptyUsage, type TurnEvent, type Usage } from "@luna/protocol";
import pkg from "../package.json" with { type: "json" };
import { type AgentBundle, buildAgent } from "./agent.ts";
import { type LunaConfig, loadConfig } from "./config/config.ts";
import { LunaConfigError } from "./config/credentials.ts";
import { buildProvider, keyHint, mergeProviders } from "./config/providers.ts";
import { bypassProxyForLocal } from "./noproxy.ts";
import { dbPath as appDbPath } from "./store.ts";
import {
  beforeTurn,
  makeHooks,
  noticeLevel,
  type PipelineState,
  prepareTurn,
} from "./turn/engine.ts";

export const VERSION: string = pkg.version;

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  cwd: string;
  /** Для тестов: подменяет адаптер после проверки конфига и ключа; `apiKey` всегда `null`. */
  makeProvider?: (name: string, apiKey: string | null) => Provider;
  /** stdin и stderr — терминал; по умолчанию — у текущего процесса. */
  isTty?: boolean;
  /** Задаёт вопрос и читает строку ответа; Ctrl+C и EOF — отказ (reject или пустая строка). */
  ask?: (question: string) => Promise<string>;
}

/** Текст отказа как в Python (`luna.ui.trust.REFUSED_MESSAGE`). */
export const REFUSED_MESSAGE = "Luna не запущена: папка не отмечена как доверенная.";
const NOT_TRUSTED_MESSAGE =
  "luna: this folder is not trusted yet; open it once with `luna` and confirm";
const YES = new Set(["y", "yes", "д", "да"]);

const USAGE = `usage: luna run [--json] [--provider NAME] [--model ID] [--yes] "prompt"
       luna serve [--port PORT] [--token TOKEN]
       luna --version`;

function parseCliArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      provider: { type: "string" },
      model: { type: "string" },
      yes: { type: "boolean", default: false },
    },
  });
}

/** Сигналы, отменяющие ход, и коды выхода (128 + номер сигнала). */
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
type CancelSignal = keyof typeof SIGNAL_EXIT;
const CANCEL_SIGNALS = Object.keys(SIGNAL_EXIT) as CancelSignal[];

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-V") {
    deps.out(`luna ${VERSION}\n`);
    return 0;
  }
  if (argv[0] === "serve") {
    // тяжёлый сервер — только для `serve`: `luna --version` остаётся мгновенным
    const { runServe } = await import("./server/run.ts");
    return runServe(argv.slice(1), { env: deps.env, err: deps.err });
  }
  if (argv[0] !== "run") {
    deps.err(`${USAGE}\n`);
    return 2;
  }
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv.slice(1));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    deps.err(`${USAGE}\n${reason}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    deps.err(`${USAGE}\n`);
    return 2;
  }
  // До доверия проектные файлы (`.luna.toml`, `.luna/permissions.toml`, хуки, песочница)
  // не читаются.
  const dbPath = appDbPath(deps.env);
  if (!(await ensureTrusted(deps, dbPath))) return 1;
  let config: LunaConfig;
  try {
    config = loadConfig({
      cli: { provider: values.provider, model: values.model },
      env: deps.env,
      cwd: deps.cwd,
    });
    // --provider на другого провайдера без --model: модель из конфига принадлежит
    // прежнему провайдеру, берём модель по умолчанию нового.
    if (values.provider && !values.model) {
      const base = loadConfig({ env: deps.env, cwd: deps.cwd });
      if (base.provider !== config.provider) config = { ...config, model: null };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.err(`error: ${message}\n`);
    return message.startsWith("Unknown provider") ? 2 : 1;
  }
  for (const warning of config.warnings) deps.err(`warning: ${warning}\n`);
  if (resolve(deps.cwd, config.workdir) !== resolve(deps.cwd)) {
    // доверие проверено для `deps.cwd`: `[agent] workdir` не уводит в другую папку
    deps.err(
      `warning: luna run ignores the workdir '${config.workdir}' ([agent] workdir / ` +
        "LUNA_WORKDIR) and works in the current folder\n",
    );
  }
  const registry = mergeProviders(config.customProviders);
  let provider: Provider;
  let model: string;
  try {
    // Ключ проверяется всегда, даже с подменой адаптера: нет ключа — нет и запроса.
    ({ provider, model } = buildProvider(config.provider, config.model, {
      env: deps.env,
      registry,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.err(`error: ${message}\n${keyHint(config.provider)}\n`);
    return message.startsWith("Unknown provider") ? 2 : 1;
  }
  const { makeProvider } = deps;
  const workspace = new Workspace(deps.cwd);
  config = { ...config, model, workdir: workspace.root, yolo: config.yolo || values.yes };
  const log = new EventLog(dbPath);
  const sessionId = log.create(workspace.root, { title: prompt.slice(0, 80) });
  try {
    // как Python `_run_core`: старые журналы (7 дней / 20 сессий) убираются перед запуском
    await gcUndo(workspace.root, { keep: sessionId, stateDir: userStateDir(deps.env) });
  } catch {
    // best effort: неудачная уборка не мешает работе
  }
  let undo: UndoJournal | undefined;
  let undoOff: TurnEvent | undefined;
  try {
    undo = await UndoJournal.open(workspace.root, sessionId, {
      stateDir: userStateDir(deps.env),
    });
  } catch (err) {
    if (err instanceof UndoDisabled) {
      // fail closed: без журнала вовсе, но работа продолжается
      undoOff = { event: "notice", level: "warn", text: err.message };
    } else {
      log.close();
      deps.err(`error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }
  const state: PipelineState = {
    workdir: workspace.root,
    sessionId,
    pinned: new PinnedFiles(),
    pendingDiagnostics: "",
    mutated: false,
    fixupTurn: null,
    dirtyBefore: [],
  };
  const pipelineConfig = config;
  let bundle: AgentBundle;
  try {
    bundle = await buildAgent(config, {
      // подменённый адаптер создаётся только после проверки правил и ролей
      provider: makeProvider ? () => makeProvider(pipelineConfig.provider, null) : provider,
      env: deps.env,
      onWarn: (text) => deps.err(`warning: ${text}\n`),
      hooks: makeHooks(
        () => state,
        () => pipelineConfig,
      ),
      // интерактивные подтверждения — в REPL/TUI; здесь любой `ask` отклоняется
      approver: rejectAll,
    });
  } catch (err) {
    log.close();
    if (!(err instanceof LunaConfigError)) throw err;
    deps.err(`error: ${err.message}\n`);
    return 1;
  }
  // Первый сигнал отменяет ход (песочница закрывается в `finally`), повторный — по умолчанию.
  const controller = new AbortController();
  let caught: CancelSignal = "SIGINT";
  const handlers = CANCEL_SIGNALS.map((signal) => {
    const handler = () => {
      if (!controller.signal.aborted) caught = signal;
      controller.abort();
    };
    process.once(signal, handler);
    return [signal, handler] as const;
  });
  let failed = false;
  let cancelled = false;
  let total = emptyUsage();
  const emit = (raw: TurnEvent) => {
    const event = relevel(raw);
    if (values.json) deps.out(`${JSON.stringify(event)}\n`);
    else render(event, deps);
  };
  try {
    if (undoOff) emit(undoOff);
    const prepared = prepareTurn(state, prompt, {
      workdir: workspace.root,
      subagentNames: new Set(),
    });
    await beforeTurn(state);
    const input = { text: prepared.text, images: prepared.images };
    const session = Session.open(log, sessionId, { undo: undo ?? null });
    for await (const event of bundle.agent.run(session, input, controller.signal)) {
      if (event.event === "error") failed = true;
      if (event.event === "cancelled") cancelled = true;
      if (event.event === "usage_delta") total = addUsage(total, event.usage);
      emit(event);
    }
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    try {
      await bundle.close();
    } finally {
      log.close();
    }
  }
  if (!values.json) deps.err(usageLine(model, total, config));
  if (cancelled) return SIGNAL_EXIT[caught];
  return failed ? 1 : 0;
}

/**
 * Пускает ли пользователь Luna в `deps.cwd` (порт `ensure_trusted` Python). Доверенная папка
 * только отмечается открытой; неизвестная — вопрос в терминале, без терминала — отказ.
 */
async function ensureTrusted(deps: CliDeps, dbPath: string): Promise<boolean> {
  const workdir = toAbsPath(resolve(deps.cwd));
  const index = new ProjectIndex(dbPath);
  try {
    if (index.isTrusted(workdir)) {
      index.touch(workdir);
      return true;
    }
    const tty = deps.isTty ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);
    if (!tty) {
      deps.err(`${NOT_TRUSTED_MESSAGE}\n`);
      return false;
    }
    let reply = "";
    try {
      reply = await (deps.ask ?? askLine)(
        `Доверять папке ${workdir}? Luna сможет читать и менять файлы в ней. [y/N] `,
      );
    } catch {
      deps.err("\n"); // Ctrl+C / EOF — «нет»
    }
    if (!YES.has(reply.trim().toLowerCase())) {
      deps.err(`${REFUSED_MESSAGE}\n`);
      return false;
    }
    let why = "";
    try {
      index.trust(workdir);
    } catch (err) {
      why = ` (${err instanceof Error ? err.message : String(err)})`;
    }
    if (why || !index.isTrusted(workdir)) {
      deps.err(`Не удалось сохранить доверие: база ${dbPath} недоступна.${why}\n`);
      return false;
    }
    return true;
  } finally {
    index.close();
  }
}

/** Одна строка из stdin с вопросом в stderr; Ctrl+C и EOF — пустой ответ. */
function askLine(question: string): Promise<string> {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let finished = false;
    const finish = (answer: string) => {
      if (finished) return;
      finished = true;
      rl.close();
      done(answer);
    };
    rl.on("SIGINT", () => {
      process.stderr.write("\n");
      finish("");
    });
    rl.on("close", () => finish(""));
    rl.question(question, finish);
  });
}

const compact = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function usageLine(model: string, total: Usage, config: LunaConfig): string {
  const price = cost(total, lookup(model, config.pricing));
  const money = price === null ? "" : ` · $${price.toFixed(4)}`;
  return `· ${model} · ${compact(total.input)} in / ${compact(total.output)} out${money}\n`;
}

/** Уведомление хука (`info`) получает уровень по своему первому символу (Python `relevel`). */
function relevel(event: TurnEvent): TurnEvent {
  if (event.event === "notice" && event.level === "info") {
    return { ...event, level: noticeLevel(event.text) };
  }
  return event;
}

export function render(event: TurnEvent, deps: CliDeps): void {
  switch (event.event) {
    case "text_delta":
      deps.out(event.text);
      return;
    case "tool_started":
      deps.err(`· ${event.name} ${event.args_preview}\n`);
      return;
    case "tool_finished":
      if (!event.ok) deps.err(`  ✗ ${event.detail}\n`);
      return;
    case "notice":
      deps.err(`${event.text}\n`);
      return;
    case "error":
      deps.err(`error: ${event.message}\n`);
      return;
    case "cancelled":
      deps.err("cancelled\n");
      return;
    case "turn_done":
      deps.out("\n");
      return;
    case "turn_started":
    case "thinking_delta":
    case "approval_needed":
    case "todos":
    case "usage_delta":
      return;
    case "compacted":
      deps.err(`compacted ${event.removed} messages into a summary\n`);
      return;
    case "background_done":
    case "reload_requested":
      return;
    default:
      assertNever(event, "event");
  }
}

if (import.meta.main) {
  // до любого `fetch`: локальный сервер и локальные модели — мимо `HTTP_PROXY`
  bypassProxyForLocal(process.env);
  const code = await main(process.argv.slice(2), {
    env: process.env,
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    cwd: process.cwd(),
  });
  process.exit(code);
}
