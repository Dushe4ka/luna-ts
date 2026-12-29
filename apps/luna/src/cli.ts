#!/usr/bin/env bun
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { LunaClient, ServerError } from "@luna/client";
import {
  type AccessLevel,
  defaultLspPool,
  EventLog,
  type FetchLike,
  gcUndo,
  isPricingCacheStale,
  loadPricingCache,
  McpManager,
  makeTitle,
  PinnedFiles,
  ProjectIndex,
  type Provider,
  pricingCacheDay,
  pyFixed,
  RateGate,
  rejectAll,
  Session,
  type SkillRunner,
  SlotGate,
  toAbsPath,
  UndoDisabled,
  UndoJournal,
  userConfigDir,
  userStateDir,
  Workspace,
} from "@luna/core";
import {
  type ApprovalRequest,
  addUsage,
  assertNever,
  emptyUsage,
  type TurnEvent,
  type Usage,
  type WireDecision,
} from "@luna/protocol";
import {
  ACCESS_CHOICES,
  ACCESS_FLAG_ERROR,
  ACCESS_HINTS,
  ACCESS_LABELS,
  FULL_ACCESS_QUESTION,
  flagAccess,
  sessionAccess,
} from "./access.ts";
import { type AgentBundle, buildAgent } from "./agent.ts";
import { defaultConcurrency, type LunaConfig, loadConfig } from "./config/config.ts";
import { getApiKey, LunaConfigError } from "./config/credentials.ts";
import {
  buildProvider,
  keyHint,
  mergeProviders,
  type ProviderSpec,
  resolveApiKey,
} from "./config/providers.ts";
import {
  closeJournals,
  deliverNotices,
  openJournal,
  stopBackground,
} from "./extensions/autoprofiles.ts";
import { bypassProxyForLocal } from "./noproxy.ts";
import { fingerprinted, keyFingerprint } from "./server/auth.ts";
import { CANCEL_SIGNALS, type CancelSignal, SIGNAL_EXIT } from "./signals.ts";
import { dbPath as appDbPath } from "./store.ts";
import { NOT_TRUSTED_MESSAGE } from "./trust.ts";
import type { TuiLaunch } from "./tui/run.tsx";
import {
  beforeTurn,
  FINAL,
  makeHooks,
  type PipelineState,
  prepareTurn,
  relevel,
} from "./turn/engine.ts";
import { ApprovalInterrupted, promptDecision } from "./ui/approve.ts";
import { VERSION } from "./version.ts";

export { VERSION };

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  cwd: string;
  /** Для тестов: подменяет адаптер после проверки конфига и ключа; `apiKey` всегда `null`. */
  makeProvider?: (name: string, apiKey: string | null) => Provider;
  /** stdin и stderr — терминал; по умолчанию — у текущего процесса. */
  isTty?: boolean;
  /**
   * Задаёт вопрос и читает строку ответа. Ctrl+C, EOF и отмена `signal` — отклонённый промис
   * (для доверия — «нет», для подтверждения — отмена хода, но никогда не «да»).
   */
  ask?: (question: string, signal?: AbortSignal) => Promise<string>;
  /**
   * Адрес и токен локального сервера (тесты); по умолчанию `ensureRunning` — переиспользовать
   * работающий сервер или запустить его. `onWarn` — предупреждение пользователю.
   */
  connect?: (
    env: Record<string, string | undefined>,
    onWarn: (text: string) => void,
  ) => Promise<ServerAddress>;
  /**
   * Скрытый ввод секрета для `luna config set-key` (тесты); по умолчанию — без эха из
   * терминала или строка из stdin. Ctrl+C / EOF — отклонённый промис.
   */
  readSecret?: (prompt: string) => Promise<string>;
  /**
   * Работающий локальный сервер для `luna sessions` и `luna emit` (тесты) по `server.json` с
   * живым pid. Сервер не запускается.
   */
  liveServer?: (env: Record<string, string | undefined>) => ServerAddress | null;
  /** `git clone` для `luna skills add` (тесты); по умолчанию — `runArgv` ядра. */
  skillRunner?: SkillRunner;
  /** Транспорт моделей и локального клиента мастера/TUI (тесты). */
  fetch?: FetchLike;
  /** Рендерер TUI (тесты); по умолчанию — настоящий `launchTui` на OpenTUI. */
  tuiLaunch?: (launch: TuiLaunch) => Promise<number>;
  /** Тёмный ли фон терминала для TUI (тесты); по умолчанию — `detectDark` (OSC 11). */
  detectDark?: () => Promise<boolean>;
}

/** Работающий сервер: адрес, токен и отпечатки ключей его окружения (`server.json`). */
export interface ServerAddress {
  url: string;
  token: string;
  keys?: Record<string, string>;
  /** База и каталог состояния сервера (`server.json`); нет — сервер старый. */
  dbPath?: string;
  stateDir?: string;
}

/** Текст отказа как в Python (`luna.ui.trust.REFUSED_MESSAGE`). */
export const REFUSED_MESSAGE = "Luna не запущена: папка не отмечена как доверенная.";
// текст живёт в лёгком `trust.ts`: его берёт и ACP, не подтягивая весь CLI
export { NOT_TRUSTED_MESSAGE };

const YES = new Set(["y", "yes", "д", "да"]);

export const EMIT_USAGE =
  "luna emit --session <sessionId> --name <name> --id <eventId> [--text <text>] [--json]";

const USAGE = `usage: luna [--resume ID | --continue] [--provider NAME] [--model ID] [--access LEVEL]
       luna setup
       luna service {install,status,start,stop,uninstall}
       luna run [--json] [--provider NAME] [--model ID] [--access LEVEL] [--yes] [--no-server] "prompt"
       luna init [--json] [--provider NAME] [--model ID] [--access LEVEL] [--yes] [--no-server]
       luna config {path,show,set,set-key,unset-key} ...
       luna sessions [{list,rm,prune} ...]
       ${EMIT_USAGE}
       luna skills {list,add,remove} ...
       luna mcp {list,add,remove,test} ...
       luna agents [list]
       luna subagents [{distill,history,undo,disable,enable}] [name]
       luna models update
       luna path {add,remove,status} (Windows)
       luna doctor
       luna serve [--port PORT] [--token TOKEN]
       luna server {ensure [--json],stop}
       luna acp
       luna --version`;

function parseCliArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      provider: { type: "string" },
      model: { type: "string" },
      // ask / edits / auto / full; главнее `--yes` (= auto)
      access: { type: "string" },
      yes: { type: "boolean", default: false },
      "no-server": { type: "boolean", default: false },
    },
  });
}

// сигналы и коды выхода живут в лёгком `signals.ts`: их берёт и `luna acp`
export { SIGNAL_EXIT };

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  if (argv[0] === "__material-parse") {
    const { runMaterialParser } = await import("./materials/extract.ts");
    return runMaterialParser(argv.slice(1), deps.out);
  }
  if (argv[0] === "__material-parser-hang") {
    setInterval(() => {}, 1000);
    await new Promise<never>(() => {});
  }
  if (argv[0] === "--version" || argv[0] === "-V") {
    deps.out(`luna ${VERSION}\n`);
    return 0;
  }
  if (argv[0] === "-h" || argv[0] === "--help") {
    // как argparse Python: справка в stdout и код 0, а не ошибка разбора флагов TUI
    const { channelsAllowed } = await import("./cli/wizard.ts");
    const channels = channelsAllowed(deps.env)
      ? "       luna channels {setup telegram,list,status,disable,unlink}\n"
      : "";
    deps.out(`${USAGE.replace("       luna service", `${channels}       luna service`)}\n`);
    deps.out("\n--access LEVEL · Доступ к чату\n");
    for (const level of ACCESS_CHOICES) {
      deps.out(`  ${level} · ${ACCESS_LABELS[level]}\n    ${ACCESS_HINTS[level]}\n`);
    }
    return 0;
  }
  if (argv[0] === "serve") {
    // тяжёлый сервер — только для `serve`: `luna --version` остаётся мгновенным
    const { runServe } = await import("./server/run.ts");
    return runServe(argv.slice(1), { env: deps.env, err: deps.err });
  }
  const subcommand = SUBCOMMANDS[argv[0] ?? ""];
  if (subcommand !== undefined) return runSubcommand(subcommand, argv.slice(1), deps);
  if (argv.length === 0 || argv[0]?.startsWith("-")) {
    // TUI (OpenTUI, React) — только здесь: `luna --version` остаётся мгновенным
    const { runTui } = await import("./tui/run.tsx");
    return runSubcommand(async () => (a, d) => runTui(a, d, USAGE), argv, deps);
  }
  if (argv[0] !== "run" && argv[0] !== "init") {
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
  if (flagAccess(values) === null) {
    deps.err(`${ACCESS_FLAG_ERROR}\n`);
    return 2;
  }
  if (argv[0] === "init") {
    if (positionals.length > 0) {
      deps.err(`${USAGE}\n`);
      return 2;
    }
    // промпт — после проверки доверия: создать AGENTS.md или обновить существующий
    const { initPrompt } = await import("./extensions/initgen.ts");
    return runPrompt(deps, values, () => initPrompt(resolve(deps.cwd)));
  }
  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    deps.err(`${USAGE}\n`);
    return 2;
  }
  return runPrompt(deps, values, () => prompt);
}

type Subcommand = (argv: string[], deps: CliDeps) => Promise<number>;

/** Подкоманды с ленивым импортом: `luna --version` их не грузит. */
const SUBCOMMANDS: Record<string, () => Promise<Subcommand>> = Object.assign(
  Object.create(null) as Record<string, () => Promise<Subcommand>>,
  {
    setup: async () => (await import("./cli/setup.ts")).runSetup,
    channels: async () => (await import("./cli/channels.ts")).runChannels,
    service: async () => (await import("./service/index.ts")).serviceCommand,
    config: async () => (await import("./cli/config.ts")).runConfig,
    sessions: async () => (await import("./cli/sessions.ts")).runSessions,
    emit: async () => (await import("./cli/emit.ts")).runEmit,
    skills: async () => (await import("./cli/skills.ts")).runSkills,
    mcp: async () => (await import("./cli/mcp.ts")).runMcp,
    agents: async () => (await import("./cli/subagents.ts")).runAgents,
    subagents: async () => (await import("./cli/subagents.ts")).runSubagents,
    path: async () => (await import("./cli/path.ts")).runPath,
    models: async () => (await import("./cli/models.ts")).runModels,
    server: async () => async (argv: string[], deps: CliDeps) =>
      (await import("./cli/server.ts")).runServerCommand(argv, deps),
    // stdout — канал протокола: `runAcp` перенаправляет `console.log` в stderr до сборки агента
    acp: async () => (await import("./acp/run.ts")).runAcp,
    doctor: async () => async (argv: string[], deps: CliDeps) => {
      const { runDoctor } = await import("./doctor.ts");
      return runDoctor(argv, { env: deps.env, out: deps.out, cwd: deps.cwd });
    },
    // скрытая (нет в USAGE): смоук собранного бинарника проверяет, что OpenTUI встроен
    "__tui-selfcheck": async () => (await import("./tui/selfcheck.tsx")).runTuiSelfcheck,
  },
);

/**
 * Подкоманда `config` / `sessions` / `skills` / `mcp` / …; как Python `_main`: ошибка настроек —
 * `luna: …` и выход 2, прерванный ввод — выход 130.
 */
async function runSubcommand(
  load: () => Promise<Subcommand>,
  argv: string[],
  deps: CliDeps,
): Promise<number> {
  const run = await load();
  try {
    return await run(argv, deps);
  } catch (err) {
    if (err instanceof LunaConfigError) {
      deps.err(`luna: ${err.message}\n`);
      return 2;
    }
    const { SecretInterrupted } = await import("./cli/secret.ts");
    if (err instanceof SecretInterrupted) {
      deps.out("\n");
      return 130;
    }
    throw err;
  }
}

/** `luna run` / `luna init`: проверка доверия, настройки и ход с промптом `makePrompt()`. */
async function runPrompt(
  deps: CliDeps,
  values: ReturnType<typeof parseCliArgs>["values"],
  makePrompt: () => string,
): Promise<number> {
  // До доверия проектные файлы (`.luna.toml`, `.luna/permissions.toml`, хуки, песочница)
  // не читаются.
  const dbPath = appDbPath(deps.env);
  if (!(await ensureTrusted(deps, dbPath))) return 1;
  // уже проверен в `main`
  const access = flagAccess(values) ?? undefined;
  if (access === "full" && !(await confirmFullAccess(deps))) return 1;
  let config: LunaConfig;
  try {
    config = loadConfig({
      // `access` главнее `[agent] access`, `[access.projects]` и окружения
      cli: { provider: values.provider, model: values.model, access },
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
  const workspace = new Workspace(deps.cwd);
  config = { ...config, model, workdir: workspace.root };
  const prompt = makePrompt();
  const run: RunSpec = {
    prompt,
    json: values.json,
    model,
    config,
    access,
    keyVar: registry[config.provider]?.envVar ?? null,
    keySpec: registry[config.provider] ?? null,
  };
  if (values["no-server"]) return runInProcess(deps, run, provider, dbPath);
  return runThroughServer(deps, run);
}

/** Разрешённый запуск `luna run`: что спросить и с какой конфигурацией. */
interface RunSpec {
  prompt: string;
  json: boolean;
  model: string;
  /** Конфиг с моделью, папкой проекта и уровнем доступа (`--access` / `--yes`). */
  config: LunaConfig;
  /** Уровень из флага `--access` / `--yes`; нет — из конфига. */
  access: AccessLevel | undefined;
  /** Переменная окружения с ключом провайдера (`null` — провайдер без ключа). */
  keyVar: string | null;
  /** Описание провайдера (разрешение его ключа); `null` — неизвестен. */
  keySpec: ProviderSpec | null;
}

/**
 * Предупреждение, если работающий сервер ходит к провайдеру с другим ключом, чем этот клиент:
 * общий сервер живёт с окружением того, кто его запустил. Ключ с обеих сторон разрешается
 * одинаково (`resolveApiKey`): переменная окружения, иначе `credentials.toml`. Окружение
 * сервера известно по отпечаткам в `server.json`; файл ключей у них общий (каталог настроек —
 * тот же, где лежит `server.json`).
 */
export function keyWarning(
  run: Pick<RunSpec, "config" | "keyVar" | "keySpec">,
  env: CliDeps["env"],
  server: ServerAddress,
): string | null {
  const { keyVar: name, keySpec: spec } = run;
  // сервер записывает только ключи пресетов и `*_API_KEY`: другие сверить не с чем; ключ
  // проектного провайдера — только из файла, он у них общий
  if (name === null || spec === null || spec.project) return null;
  if (server.keys === undefined || !fingerprinted(name)) return null;
  const print = (key: string | null | undefined) => (key ? keyFingerprint(key) : undefined);
  const mine = print(resolveApiKey(run.config.provider, spec, env));
  let fromFile: string | null = null;
  try {
    fromFile = getApiKey(run.config.provider, env);
  } catch {
    // нечитаемый файл: сервер его тоже не прочтёт
  }
  const theirs = server.keys[name] ?? print(fromFile);
  if (mine === theirs) return null;
  return (
    `warning: the running Luna server has a different ${name} than this shell; ` +
    "stop the server so that the next luna run starts it with your environment\n"
  );
}

/**
 * Предупреждения, если работающий сервер пишет в другую базу `luna.db` или другой каталог
 * состояния, чем этот клиент (`LUNA_DB`, `XDG_STATE_HOME` у них разные).
 */
export function placeWarnings(env: CliDeps["env"], server: ServerAddress): string[] {
  const out: string[] = [];
  const differs = (theirs: string | undefined, mine: string) =>
    theirs !== undefined && resolve(theirs) !== resolve(mine);
  const checks: Array<[string, string | undefined, string]> = [
    ["database", server.dbPath, appDbPath(env)],
    ["state dir", server.stateDir, userStateDir(env)],
  ];
  for (const [what, theirs, mine] of checks) {
    if (differs(theirs, mine)) {
      out.push(
        `warning: the running Luna server uses another ${what} (${theirs}) than this shell ` +
          `(${mine}); stop the server so that the next luna run starts it with your environment\n`,
      );
    }
  }
  return out;
}

/** Терминал ли у процесса (stdin и stderr). */
const isTty = (deps: CliDeps): boolean =>
  deps.isTty ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);

/** Печать события: строка JSON в `--json`, иначе текст. */
function emitter(deps: CliDeps, json: boolean): (raw: TurnEvent) => void {
  return (raw) => {
    const event = relevel(raw);
    if (json) deps.out(`${JSON.stringify(event)}\n`);
    else render(event, deps);
  };
}

/** Событие запуска без `index` сервера: вывод тот же, что у хода в процессе. */
function withoutIndex(event: TurnEvent): TurnEvent {
  if (!("index" in event)) return event;
  const { index: _index, ...rest } = event as TurnEvent & { index?: number };
  return rest as TurnEvent;
}

export async function defaultConnect(
  env: Record<string, string | undefined>,
  onWarn: (text: string) => void,
): Promise<ServerAddress> {
  // сервер — только для хода: `luna --version` остаётся мгновенным
  const { ensureRunning } = await import("./server/run.ts");
  return ensureRunning({ env, onWarn });
}

/**
 * Ход через локальный сервер (`ensureRunning` → `LunaClient`): новая сессия, `send`, печать
 * событий. Подтверждения: в терминале — диалог (`ui/approve.ts`), без терминала — отказ с
 * подсказкой `--yes`; решение уходит через `decide`, ход продолжается. Первый сигнал отменяет
 * ход через `cancel`, повторный — по умолчанию. Сервер общий для всех клиентов: при выходе он
 * не останавливается. Журнал /undo и его уборка — в runtime сервера.
 */
async function runThroughServer(deps: CliDeps, run: RunSpec): Promise<number> {
  const { config } = run;
  let server: ServerAddress;
  try {
    server = await (deps.connect ?? defaultConnect)(deps.env, (text) => deps.err(`${text}\n`));
  } catch (err) {
    deps.err(`luna: cannot start the local server: ${errorText(err)}\n`);
    return 1;
  }
  const warning = keyWarning(run, deps.env, server);
  if (warning !== null) deps.err(warning);
  for (const text of placeWarnings(deps.env, server)) deps.err(text);
  const tty = isTty(deps);
  const client = new LunaClient({
    baseUrl: server.url,
    token: server.token,
    fetch(input, init) {
      const headers = new Headers(init.headers);
      if (!tty) headers.set("X-Luna-Interactive", "false");
      return (deps.fetch ?? fetch)(input, { ...init, headers });
    },
  });
  let sessionId: string;
  try {
    // провайдер и модель — как их разрешил этот клиент (флаги, его `LUNA_*`, конфиг): строка
    // расхода и настоящий ход говорят об одной модели
    sessionId = await client.createSession(config.workdir, {
      provider: config.provider,
      model: run.model,
      ...sessionAccess(config, run.access),
    });
  } catch (err) {
    await client.close();
    if (!(err instanceof ServerError)) throw err;
    deps.err(`luna: ${err.message}\n`);
    return 1;
  }
  const reading = new AbortController();
  let caught: CancelSignal = "SIGINT";
  let signalled = false;
  /** Отмена ушла раньше, чем запуск начался (`{cancelled: false}`): повторить на событии. */
  let resend = false;
  const sendCancel = () => {
    client.cancel(sessionId).then(
      (cancelled) => {
        if (!cancelled) resend = true;
      },
      () => reading.abort(),
    );
  };
  const cancelTurn = (signal: CancelSignal) => {
    if (signalled) return;
    signalled = true;
    caught = signal;
    prompts.close();
    sendCancel();
  };
  const ask = deps.ask ?? askLine;
  const answer = async (
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<WireDecision | null> => {
    if (!tty) {
      // без терминала — как раньше: отказ с подсказкой `--yes`, ход продолжается
      if (request.name === "ask_user") return { type: "reject" };
      return await rejectAll(request, signal);
    }
    try {
      return await promptDecision(request, {
        ask: async (question) => {
          signal.throwIfAborted();
          const line = await ask(question, signal);
          signal.throwIfAborted();
          return line;
        },
        print: (text) => {
          if (!signal.aborted) deps.err(text);
        },
        env: deps.env,
      });
    } catch (err) {
      if (signal.aborted) return null;
      if (!(err instanceof ApprovalInterrupted)) throw err;
      // Ctrl+C или EOF на вопросе: отвечать некому — ход отменяется
      if (!signalled) deps.err("\n");
      cancelTurn("SIGINT");
      return null;
    }
  };
  const prompts = serverPrompts(
    async (request, signal) => {
      const decision = await answer(request, signal);
      if (decision === null || signal.aborted) return;
      try {
        await client.decide(sessionId, request.call_id, decision);
      } catch (err) {
        if (!(err instanceof ServerError)) throw err;
        // Другой клиент мог ответить между вводом и POST, ещё до tool_finished.
        if (signal.aborted) return;
        if (request.name === "ask_user") {
          if (err.status === 404) return;
          // Без ответа сервер может ждать бесконечно. Прерываем SSE и отменяем ход в finally.
          throw new ServerError(`answer not delivered: ${err.message}`, { cause: err });
        }
        deps.err(`approval not delivered: ${err.message}\n`);
      }
    },
    (err) => reading.abort(err),
  );
  const handlers = CANCEL_SIGNALS.map((signal) => {
    const handler = () => cancelTurn(signal);
    process.once(signal, handler);
    return [signal, handler] as const;
  });
  const emit = emitter(deps, run.json);
  let failed = false;
  let cancelled = false;
  let ended = false;
  let total = emptyUsage();
  let spent: number | null = null;
  let fromCache = false;
  try {
    if (!signalled) {
      const stream = client.send(sessionId, run.prompt, {
        workdir: config.workdir,
        signal: reading.signal,
      });
      for await (const raw of stream) {
        if (resend) {
          // сигнал пришёл, пока ход готовился: теперь запуск идёт и отмена дойдёт
          resend = false;
          sendCancel();
        }
        const event = withoutIndex(raw);
        if (event.event === "approval_needed") {
          // в процессе решение принимал approver без события: вывод тот же
          prompts.add(event.value.action_requests);
          continue;
        }
        // Для обычного действия старт уже подтверждает решение. Сам ask_user ждёт после старта.
        if (
          event.event === "tool_finished" ||
          (event.event === "tool_started" && event.name !== "ask_user")
        )
          prompts.finish(event.call_id, event.name);
        if (event.event === "error") failed = true;
        if (event.event === "cancelled") cancelled = true;
        if (event.event === "usage_delta") total = addUsage(total, event.usage);
        if (event.event === "turn_done") {
          spent = addCost(spent, event.cost);
          fromCache ||= event.price_source === "cache";
        }
        if (FINAL.has(event.event)) {
          ended = true;
          prompts.close();
        }
        emit(event);
      }
      if (!signalled) reading.signal.throwIfAborted();
    }
  } catch (err) {
    if (!(err instanceof ServerError)) throw err;
    deps.err(`luna: ${err.message}\n`);
    // связь оборвалась после сигнала: выход — по сигналу, как у отменённого хода
    return signalled ? SIGNAL_EXIT[caught] : 1;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    prompts.close();
    if (!ended) await abandon(client, sessionId);
    await client.close();
  }
  if (!ended && !signalled) {
    deps.err("luna: connection to the Luna server dropped\n");
    return 1;
  }
  if (!run.json) deps.err(usageLine(run.model, total, spent, fromCache, deps.env));
  // сигнал — всегда код сигнала, даже если ход успел закончиться сам
  if (cancelled || signalled) return SIGNAL_EXIT[caught];
  return failed ? 1 : 0;
}

/** Один читатель stdin на ход. SSE продолжает поступать, пока ждём строку или ответ на POST. */
function serverPrompts(
  run: (request: ApprovalRequest, signal: AbortSignal) => Promise<void>,
  fail: (error: unknown) => void,
) {
  const pending = new Map<string, ApprovalRequest>();
  let active: { id: string; controller: AbortController } | undefined;
  let closed = false;

  function next() {
    if (closed || active) return;
    const request = pending.values().next().value;
    if (!request) return;
    const controller = new AbortController();
    active = { id: request.call_id, controller };
    run(request, controller.signal).then(
      () => {
        // Завершение старого ввода или POST не должно снять следующий вопрос.
        if (controller.signal.aborted) return;
        pending.delete(request.call_id);
        active = undefined;
        next();
      },
      (err) => {
        if (!controller.signal.aborted) fail(err);
      },
    );
  }

  return {
    add(requests: ApprovalRequest[]) {
      if (closed) return;
      for (const request of requests) pending.set(request.call_id, request);
      next();
    },
    finish(id: string, name: string) {
      if (pending.get(id)?.name !== name) return;
      pending.delete(id);
      if (active?.id !== id) return;
      active.controller.abort();
      active = undefined;
      next();
    },
    close() {
      closed = true;
      pending.clear();
      active?.controller.abort();
      active = undefined;
    },
  };
}

/** Сколько ждать best-effort отмены хода, брошенного без конца потока. */
const ABANDON_MS = 2000;

/**
 * Поток кончился без последнего события (обрыв связи, ошибка сервера): ход на сервере
 * остался бы идти без клиента, который ответит на подтверждения. Best effort: отмена с
 * коротким ожиданием, ошибки глушатся.
 */
async function abandon(client: LunaClient, sessionId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.cancel(sessionId).catch(() => false),
      new Promise((done) => {
        timer = setTimeout(done, ABANDON_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * Прежний путь без сервера (`--no-server`, для отладки и CI): агент, журнал /undo и его
 * уборка — в этом процессе; любой `ask` отклоняется с подсказкой `--yes`.
 */
async function runInProcess(
  deps: CliDeps,
  run: RunSpec,
  provider: Provider,
  dbPath: string,
): Promise<number> {
  const { makeProvider } = deps;
  const { prompt, model } = run;
  const config = run.config;
  const workspace = new Workspace(config.workdir);
  const log = new EventLog(dbPath);
  // заголовок — после `prepareTurn`, как Python `run_once`: `make_title(title_line)`
  const sessionId = log.create(workspace.root);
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
  // Первый сигнал отменяет ход (песочница закрывается в `finally`), повторный — по умолчанию.
  // Обработчики ставятся до сборки агента: MCP-серверы запускаются в своей группе процессов,
  // и Ctrl+C во время их запуска (до 30 с) иначе оставил бы их сиротами.
  const controller = new AbortController();
  let caught: CancelSignal = "SIGINT";
  /** Менеджеры MCP, созданные сборкой: сигнал во время сборки закрывает их сразу. */
  const starting: McpManager[] = [];
  let building = true;
  const handlers = CANCEL_SIGNALS.map((signal) => {
    const handler = () => {
      if (!controller.signal.aborted) caught = signal;
      controller.abort();
      if (building) for (const manager of starting) void manager.close();
    };
    process.once(signal, handler);
    return [signal, handler] as const;
  });
  const dropHandlers = () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
  let bundle: AgentBundle;
  try {
    bundle = await buildAgent(config, {
      mcpManager: (servers, options) => {
        const manager = new McpManager(servers, options);
        starting.push(manager);
        if (controller.signal.aborted) void manager.close();
        return manager;
      },
      // подменённый адаптер создаётся только после проверки правил и ролей
      provider: makeProvider ? () => makeProvider(pipelineConfig.provider, null) : provider,
      env: deps.env,
      // одиночный ход — один процесс: свой gate без бакета (R7: темп ограничивает только
      // команда, как в Python), общая пауза по Retry-After после 429
      gate: new RateGate(null),
      // У --no-server свой процесс и одна задача без серверных уведомлений очереди.
      slots: { gate: new SlotGate(defaultConcurrency(config)), onWait: () => {} },
      onWarn: (text) => deps.err(`warning: ${text}\n`),
      hooks: makeHooks(
        () => state,
        () => pipelineConfig,
      ),
      // В процессе разрешения отклоняем. Вопросы приходят отдельным событием.
      approver: rejectAll,
    });
  } catch (err) {
    dropHandlers();
    log.close();
    if (controller.signal.aborted) return SIGNAL_EXIT[caught];
    if (!(err instanceof LunaConfigError)) throw err;
    deps.err(`error: ${err.message}\n`);
    return 1;
  } finally {
    building = false;
  }
  if (controller.signal.aborted) {
    // сигнал пришёл во время сборки: хода не было, серверы и песочница закрываются
    dropHandlers();
    try {
      await bundle.close();
    } finally {
      log.close();
    }
    return SIGNAL_EXIT[caught];
  }
  let failed = false;
  let cancelled = false;
  let total = emptyUsage();
  let spent: number | null = null;
  let fromCache = false;
  const emit = emitter(deps, run.json);
  try {
    if (undoOff) emit(undoOff);
    const prepared = prepareTurn(state, prompt, {
      workdir: workspace.root,
      subagentNames: bundle.subagents.names(),
    });
    if (!log.info(sessionId)?.title) log.setTitle(sessionId, makeTitle(prepared.titleLine));
    await beforeTurn(state);
    const input = { text: prepared.text, images: prepared.images, interactive: isTty(deps) };
    const session = Session.open(log, sessionId, { undo: undo ?? null });
    for await (const event of bundle.agent.run(session, input, controller.signal)) {
      if (event.event === "approval_needed") {
        for (const request of event.value.action_requests) {
          if (request.name !== "ask_user" || !session.pendingApprovals().includes(request.call_id))
            continue;
          let decision: WireDecision = { type: "reject" };
          if (isTty(deps) && !controller.signal.aborted) {
            try {
              decision = await promptDecision(request, {
                ask: (question) => (deps.ask ?? askLine)(question, controller.signal),
                print: (text) => deps.err(text),
                env: deps.env,
              });
            } catch (err) {
              if (!(err instanceof ApprovalInterrupted)) throw err;
              controller.abort();
            }
          }
          if (!controller.signal.aborted && session.pendingApprovals().includes(request.call_id))
            session.decide(request.call_id, decision);
        }
        continue;
      }
      if (event.event === "error") failed = true;
      if (event.event === "cancelled") cancelled = true;
      if (event.event === "usage_delta") total = addUsage(total, event.usage);
      if (event.event === "turn_done") {
        spent = addCost(spent, event.cost);
        fromCache ||= event.price_source === "cache";
      }
      emit(event);
    }
    // уведомления автопрофилей (сохранён / отключён профиль) — после хода, как Python
    // `_print_notices`; сбой их выдачи ход не ломает
    try {
      deliverNotices(openJournal(deps.env), (level, text) =>
        emit({ event: "notice", level, text }),
      );
    } catch {
      // best effort
    }
  } finally {
    dropHandlers();
    try {
      // ждёт и отменённые фоновые субагенты (их worktree, patch-файл и запись в журнал), поэтому
      // журнал сессий и журналы сборок закрываются только после него
      await bundle.close();
    } finally {
      log.close();
      // фоновый анализ, начатый этим ходом, не переживает процесс (как `asyncio.run`)
      await stopBackground();
      closeJournals();
      // языковые серверы этого хода — своя группа процессов: не оставлять их сиротами
      await defaultLspPool().closeAll();
    }
  }
  if (!run.json) deps.err(usageLine(model, total, spent, fromCache, deps.env));
  if (cancelled) return SIGNAL_EXIT[caught];
  return failed ? 1 : 0;
}

/**
 * Пускает ли пользователь Luna в `deps.cwd` (порт `ensure_trusted` Python). Доверенная папка
 * только отмечается открытой; неизвестная — вопрос в терминале, без терминала — отказ.
 */
export async function ensureTrusted(deps: CliDeps, dbPath: string): Promise<boolean> {
  return (await chooseWorkspace(deps, dbPath, false)) === true;
}

/** Для нового чата можно отказаться от проекта, не наделяя папку доверием. */
export async function chooseWorkspace(
  deps: CliDeps,
  dbPath: string,
  allowPersonal: boolean,
): Promise<boolean | "personal"> {
  const workdir = toAbsPath(resolve(deps.cwd));
  const index = new ProjectIndex(dbPath);
  try {
    if (index.isTrusted(workdir)) {
      index.touch(workdir);
      return true;
    }
    if (!isTty(deps)) {
      deps.err(`${NOT_TRUSTED_MESSAGE}\n`);
      return false;
    }
    let reply = "";
    try {
      reply = await (deps.ask ?? askLine)(
        `Доверять папке ${workdir}? Luna сможет читать и менять файлы в ней. ` +
          (allowPersonal ? "[y — да / p — чат без проекта / N — выход] " : "[y/N] "),
      );
    } catch {
      deps.err("\n"); // Ctrl+C / EOF — «нет»
    }
    if (allowPersonal && ["p", "л"].includes(reply.trim().toLowerCase())) return "personal";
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

/**
 * `--access full`: в терминале — вопрос (только «да» включает), без терминала флаг сам по
 * себе явное согласие. Ctrl+C / EOF — «нет».
 */
export async function confirmFullAccess(deps: CliDeps): Promise<boolean> {
  if (!isTty(deps)) return true;
  let reply = "";
  try {
    reply = await (deps.ask ?? askLine)(`Полный доступ: ${FULL_ACCESS_QUESTION} [y/N] `);
  } catch {
    deps.err("\n");
  }
  if (YES.has(reply.trim().toLowerCase())) return true;
  deps.err("luna: full access was not confirmed\n");
  return false;
}

/** Ответа нет: Ctrl+C, EOF или отмена. */
class NoAnswer extends Error {
  override name = "NoAnswer";
}

/**
 * Одна строка из stdin с вопросом в stderr. Ctrl+C, EOF и отмена `signal` — отклонённый
 * промис, а не пустая строка: пустой ответ на подтверждение значил бы «одобрить».
 */
function askLine(question: string, signal?: AbortSignal): Promise<string> {
  return new Promise((done, fail) => {
    if (signal?.aborted) {
      fail(new NoAnswer("cancelled"));
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let finished = false;
    const finish = (settle: () => void) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      rl.close();
      settle();
    };
    const onAbort = () => finish(() => fail(new NoAnswer("cancelled")));
    signal?.addEventListener("abort", onAbort, { once: true });
    rl.on("SIGINT", () => finish(() => fail(new NoAnswer("interrupted"))));
    rl.on("close", () => finish(() => fail(new NoAnswer("end of input"))));
    rl.question(question, (answer) => finish(() => done(answer)));
  });
}

const compact = (n: number) => (n >= 1000 ? `${pyFixed(n / 1000, 1)}k` : String(n));

/** Сумма стоимостей ходов; `null` — ни один ход не знал цены. */
const addCost = (sum: number | null, cost: number | null): number | null =>
  cost === null ? sum : (sum ?? 0) + cost;

/**
 * Строка итога хода: модель, токены и стоимость `spent` — сумма `cost` событий `turn_done`,
 * та же, что учёл агент для `max_cost` (сервер держит свой кэш цен). Пометка устаревания —
 * когда цену хотя бы одного хода агент взял из кэша OpenRouter (`price_source` события: модель
 * хода после ролей, а не модель запуска), а локальный кэш старше месяца.
 */
function usageLine(
  model: string,
  total: Usage,
  spent: number | null,
  fromCache: boolean,
  env: CliDeps["env"],
): string {
  let money = spent === null ? "" : ` · $${pyFixed(spent, 4)}`;
  if (spent !== null && fromCache) {
    const cache = loadPricingCache(userConfigDir(env));
    if (cache !== null && isPricingCacheStale(cache)) {
      money += ` (prices from ${pricingCacheDay(cache)} may be outdated: run luna models update)`;
    }
  }
  return `· ${model} · ${compact(total.input)} in / ${compact(total.output)} out${money}\n`;
}

export function render(event: TurnEvent, deps: CliDeps): void {
  switch (event.event) {
    case "text_delta":
      deps.out(event.text);
      return;
    case "tool_started":
      if (event.name === "ask_user") return;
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

// У мастера и TUI есть ленивые импорты помощников cli.ts. Top-level await
// оставлял точку входа незавершённой, и собранный Bun ждал загрузки самого себя.
async function runCli(): Promise<void> {
  // до любого `fetch`: локальный сервер и локальные модели — мимо `HTTP_PROXY`
  bypassProxyForLocal(process.env);
  const code = await main(process.argv.slice(2), {
    env: process.env,
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    cwd: process.cwd(),
  });
  // Парсер отдаёт JSON до 32 МиБ через pipe. Принудительный exit обрывает
  // асинхронную запись stdout и имитирует повреждение корректного документа.
  if (process.argv[2] === "__material-parse") process.exitCode = code;
  else process.exit(code);
}

if (import.meta.main) void runCli();
