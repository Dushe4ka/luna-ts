/**
 * Приложение Hono локального сервера Luna (протокол v1 поверх `luna-core`). Порт
 * `PY/luna/server/app.py`: авторизация, `/health`, маршруты сессий, ключей, хода (SSE),
 * истории, подтверждений, отмены, фона, `/events`, `/agents`, `/state`, slash-команд;
 * обработчик конца запуска (`on_done`) и остановка (`shutdown`).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  AgentManager,
  EventLog,
  type FetchLike,
  type MaterialStore,
  type RunInfo,
  type SlotGate,
} from "@luna/core";
import { ChannelChange, PROTOCOL_VERSION, type TurnEvent } from "@luna/protocol";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { SmartRouter } from "hono/router/smart-router";
import { TrieRouter } from "hono/router/trie-router";
import pkg from "../../package.json" with { type: "json" };
import { type ChannelOptions, Gateway } from "../channels/gateway.ts";
import { automationsEnabled } from "../config/automation.ts";
import { loadServerConfig } from "../config/config.ts";
import { closeJournals, startBackground, stopBackground } from "../extensions/autoprofiles.ts";
import { bypassProxyFor } from "../noproxy.ts";
import { restrictToLocalOnly } from "../plugins/policy.ts";
import * as reviewGit from "../review/git.ts";
import { dbPath } from "../store.ts";
import { type Limits, parseLimits } from "./automation/capacity.ts";
import { type AutomationEnvironment, resolveEnvironment } from "./automation/environment.ts";
import { automationRoutes } from "./automation/routes.ts";
import type { AutomationService } from "./automation/service.ts";
import { canvasRoutes } from "./canvas.ts";
import { commandRoutes } from "./commands.ts";
import { credentialRoutes } from "./credentials.ts";
import { detachedNotices } from "./detached-notice.ts";
import { extensionRoutes } from "./extensions.ts";
import { registerForks } from "./forks.ts";
import { type MaterialExtractor, MaterialJobs, materialRoutes } from "./materials.ts";
import { ChatQueue, queueRoutes } from "./message-queue.ts";
import { type OcrPolicy, OcrService, ocrRoutes } from "./ocr.ts";
import { permissionRoutes } from "./permissions.ts";
import { Planner, plannerRoutes } from "./planner.ts";
import { pluginRoutes } from "./plugins.ts";
import { profileRoutes } from "./profiles.ts";
import { projectRoutes } from "./projects.ts";
import { providerCheckRoutes } from "./provider-check.ts";
import { reviewRoutes, withTaskTrust } from "./review.ts";
import { RuntimeRegistry, type SessionBuild, type SessionRuntime } from "./runtime.ts";
import { sessionRoutes } from "./sessions.ts";
import { settingsRoutes } from "./settings.ts";
import { sourceRoutes } from "./sources.ts";
import { stateRoutes } from "./state.ts";
import { StatusHub, statusRoutes } from "./status.ts";
import type { TrustCheck } from "./trust.ts";
import {
  completionNotice,
  defaultTurnDeps,
  endFollowers,
  type Follower,
  RUN_DONE,
  type TurnDeps,
  turnRoutes,
  usesSessionAgent,
} from "./turns.ts";

type Env = Record<string, string | undefined>;

/** Общее состояние приложения (Python `app.state`). */
export interface ServerState {
  readonly env: Env;
  readonly environment: AutomationEnvironment;
  readonly log: EventLog;
  readonly reviewing: Map<string, string>;
  reviewGit: Pick<typeof reviewGit, "readReview" | "performReview" | "createTaskTree">;
  readonly materials: MaterialStore;
  readonly materialJobs: MaterialJobs;
  readonly ocr: OcrService;
  readonly planner: Planner;
  automations?: AutomationService;
  readonly channels: Gateway;
  readonly messageQueue: ChatQueue;
  readonly manager: AgentManager;
  readonly runtimes: RuntimeRegistry;
  /** `null` — проверки доверия нет (тесты, встраивание). */
  readonly trustCheck: TrustCheck | null;
  /**
   * Обработчик конца запуска (Python `on_done`: уведомление, флаги перезагрузки,
   * `after_turn`). Вызывается `AgentManager` ровно один раз на запуск.
   */
  onRunDone: ((info: RunInfo) => void) | null;
  /** Потоки клиентов по сессиям (Python `app.state.followers`). */
  readonly followers: Map<string, Set<Follower>>;
  /** Подменяемые зависимости хода (подготовка, уведомления Luna). */
  readonly turnDeps: TurnDeps;
  /** Незаконченные обработчики конца запусков; `shutdown` их дожидается. */
  readonly finishing: Set<Promise<void>>;
  /** Закрыть ли журнал при `shutdown` (приложение открыло его само). */
  readonly ownsLog: boolean;
  /** Статусы задач и поток `GET /stream`. */
  readonly status: StatusHub;
  /** Предел одновременных запросов к модели; `PATCH /settings` пересчитывает его размер. */
  readonly slots: SlotGate | null;
  /** `fetch` для проверки своего сервера модели; `null` — настоящий (тесты подменяют). */
  readonly providerFetch: FetchLike | null;
}

/** Приложение Hono с состоянием сервера. */
export type LunaApp = Hono & { readonly state: ServerState };

export interface CreateAppOptions {
  channels?: ChannelOptions;
  /** Снимок доверенного запуска serve. При встраивании вычисляется из env. */
  environment?: AutomationEnvironment;
  /** Bearer-токен, без которого сервер отвечает `401`. */
  token: string;
  /** Собирает бандл агента сессии (см. `makeSessionBuild`). */
  build: SessionBuild;
  /**
   * Проверка доверия каждого маршрута с `workdir` (см. `makeTrustCheck`); `null` — без
   * проверки. Обязательный параметр: отказаться от проверки можно только явно.
   */
  trustCheck: TrustCheck | null;
  /** Окружение: каталоги настроек и состояния, ключи. */
  env: Env;
  /** Журнал событий; по умолчанию — `luna.db` приложения. */
  log?: EventLog;
  /** Сколько runtime'ов держать загруженными. */
  capacity?: number;
  /** Дополнительные маршруты, подключаются после базовых. */
  routes?: (app: Hono, state: ServerState) => void;
  /** Подменить зависимости хода (тесты; Python — `monkeypatch`). */
  turnDeps?: Partial<TurnDeps>;
  /** Буфер повтора событий хода (`AgentManager`); по умолчанию `EVENT_BUFFER`. */
  eventBuffer?: number;
  /**
   * Недельный анализ автопрофилей при старте (`luna serve` — `weeklyDistill`): идёт в фоне
   * процесса, `shutdown` его отменяет. Нет — не запускается (тесты, встраивание).
   */
  weekly?: (signal: AbortSignal) => Promise<void>;
  /**
   * Срок неотвеченного подтверждения без клиентов, мс (`AgentManager`); по умолчанию
   * `UNATTENDED_APPROVAL_MS`.
   */
  unattendedMs?: number;
  /** Общий `SlotGate` процесса (его размер зависит от настроек); нет — не пересчитывается. */
  slots?: SlotGate;
  /** Подменить `fetch` проверки сервера модели (`POST /providers/check`); для тестов. */
  providerFetch?: FetchLike;
  /** Позволяет тестировать очередь без подпроцесса разбора. */
  materialExtractor?: MaterialExtractor;
  /** Только доверенная конфигурация хоста. */
  ocr?: OcrPolicy;
}

/** SHA-256 строки: сравниваются дайджесты равной длины. */
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();

/** Собрать приложение Hono поверх `luna-core`. */
export function createApp(opts: CreateAppOptions): LunaApp {
  const environment = opts.environment ?? resolveEnvironment({ env: opts.env });
  if (environment.localOnly) restrictToLocalOnly(opts.env);
  let initialLimits: Limits | undefined;
  // свои серверы модели в локальной сети — мимо прокси, как и их проверка (см. `noproxy.ts`)
  try {
    const user = loadServerConfig(opts.env);
    initialLimits = parseLimits(user.capacity);
    for (const spec of Object.values(user.customProviders))
      if (spec.baseUrl) bypassProxyFor(spec.baseUrl, opts.env);
  } catch {
    // битый конфиг не мешает старту: ошибку покажет сам `GET /settings`
  }
  const log = opts.log ?? new EventLog(dbPath(opts.env));
  const materials = log.materialStore();
  materials.recover(() => log.channels().pendingMaterialIds());
  const materialJobs = new MaterialJobs(materials, opts.materialExtractor);
  let state: ServerState;
  const manager = new AgentManager({
    onDone: (info) => state.onRunDone?.(info),
    ...(opts.eventBuffer !== undefined ? { buffer: opts.eventBuffer } : {}),
    ...(opts.unattendedMs !== undefined ? { unattendedMs: opts.unattendedMs } : {}),
  });
  const planner = new Planner(log);
  const build: SessionBuild = async (runtime) => {
    runtime.scheduleTask = (input, turnId, delayMs) =>
      planner.create(state, runtime, input, "chat", turnId, delayMs);
    runtime.scheduleManagement = planner.management(state, runtime.session, () => runtime);
    return opts.build(runtime);
  };
  const runtimes = new RuntimeRegistry(
    Object.assign(build, opts.build.modelAccess ? { modelAccess: opts.build.modelAccess } : {}),
    {
      log,
      manager,
      materialStore: materials,
      env: opts.env,
      ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {}),
    },
  );
  const trustCheck = withTaskTrust(opts.trustCheck, log);
  state = {
    get messageQueue() {
      return messageQueue;
    },
    get channels() {
      return channels;
    },
    reviewing: new Map(),
    reviewGit,
    planner,
    environment,
    env: opts.env,
    log,
    materials,
    materialJobs,
    ocr: new OcrService(log, opts.env, opts.ocr),
    manager,
    runtimes,
    // создаётся при старте: разбор запусков, прерванных падением, — до первого клиента
    status: new StatusHub({ log, manager, runtimes, trustCheck, env: opts.env }),
    trustCheck,
    slots: opts.slots ?? null,
    providerFetch: opts.providerFetch ?? null,
    onRunDone: null,
    followers: new Map(),
    turnDeps: { ...defaultTurnDeps(opts.env), ...opts.turnDeps },
    finishing: new Set(),
    ownsLog: opts.log === undefined,
  };
  const messageQueue: ChatQueue = new ChatQueue(state);
  const channels: Gateway = new Gateway(state, opts.channels);
  planner.setDelivery(channels.delivery);
  const notify = detachedNotices(opts.env, opts.token);
  state.onRunDone = (info) => {
    onDone(state, info);
    if (!info.scheduled || info.silent) return;
    const notification = notify(info)
      .then((result) => {
        if (result && result.exitCode !== 0) console.warn("Luna: OS notification unavailable");
      })
      .catch(() => {
        console.warn("Luna: unable to send OS notification");
      })
      .finally(() => state.finishing.delete(notification));
    state.finishing.add(notification);
  };
  // анализ никогда не мешает старту сервера: ошибки — предупреждение в фоне
  if (opts.weekly && !environment.localOnly) startBackground("weekly distill", opts.weekly);

  // Шаблоны /sessions с пересекающимися параметрами приводят Hono к TrieRouter.
  // Оставляем отложенную сборку при первом запросе без пробной компиляции RegExpRouter.
  const app = new Hono({ router: new SmartRouter({ routers: [new TrieRouter()] }) });
  const expected = digest(`Bearer ${opts.token}`);
  // Bearer-токен на каждом пути, включая несуществующие; сравнение за постоянное время.
  app.use("*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    if (!timingSafeEqual(digest(header), expected)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });
  app.get("/health", (c) => {
    state.planner.checkClock(state);
    return c.json({ ok: true, version: pkg.version, protocol: PROTOCOL_VERSION });
  });
  // Клиенты D9.1 строго проверяют ответ и не знают поля control.
  function channelStatus(status: ReturnType<Gateway["status"]>, control?: string) {
    if (control === "1") return status;
    const { control: _, ...legacy } = status;
    return legacy;
  }
  app.get("/channels", (c) => c.json(channelStatus(channels.status(), c.req.query("control"))));
  app.post("/channels", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const parsed = ChannelChange.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    try {
      const status = await channels.change(parsed.data);
      return c.json(channelStatus(status, c.req.query("control")));
    } catch {
      return c.json(
        { error: "channel_change_failed", detail: "Проверьте подключение и доступ к проектам." },
        400,
      );
    }
  });
  sessionRoutes(app, state);
  registerForks(app, state);
  canvasRoutes(app, state);
  reviewRoutes(app, state);
  extensionRoutes(app, state);
  pluginRoutes(app, state);
  const enableAutomations = automationsEnabled(state.env);
  plannerRoutes(app, state, enableAutomations, initialLimits);
  if (enableAutomations) {
    state.automations = automationRoutes(app, state);
    state.automations.start();
  }
  profileRoutes(app, state);
  materialRoutes(app, state);
  sourceRoutes(app, state);
  ocrRoutes(app, state);
  credentialRoutes(app, state);
  queueRoutes(app, state);
  turnRoutes(app, state);
  stateRoutes(app, state);
  commandRoutes(app, state);
  statusRoutes(app, state);
  projectRoutes(app, state);
  settingsRoutes(app, state);
  permissionRoutes(app, state);
  providerCheckRoutes(app, state);
  opts.routes?.(app, state);
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    // Только имя ошибки: сообщение или стек могли бы процитировать тело запроса (ключ из
    // `POST /credentials`), а ключ не должен попасть в лог ни при какой регрессии.
    console.error(`luna server: unhandled ${err.name} on ${c.req.method} ${c.req.path}`);
    return c.json({ error: "internal_error" }, 500);
  });
  messageQueue.start();
  return Object.assign(app, { state });
}

/** Законченный запуск: уведомление о конце, флаги перезагрузки, `afterTurn`. */
async function finished(
  state: ServerState,
  info: RunInfo,
  watched: boolean,
  events: readonly TurnEvent[],
  runtime: SessionRuntime | null,
): Promise<void> {
  try {
    if (!watched && !(info.scheduled && info.status === "done")) {
      // конец никто не видел: уведомление покажется, когда сессию откроют
      const [level, text] = completionNotice(info);
      try {
        state.log.append(info.sessionId, RUN_DONE, { level, text });
      } catch {
        // Python `contextlib.suppress(Exception)`: сессию могли удалить
      }
    }
    if (runtime === null || !usesSessionAgent(info)) return;
    if (events.some((e) => e.event === "reload_requested")) runtime.reloadRequested = true;
    try {
      await runtime.afterTurn(!!info.scheduled);
    } catch (err) {
      // обработчик конца никогда не роняет сервер
      const name = err instanceof Error ? err.name : typeof err;
      console.error(`after_turn failed for ${info.sessionId}: ${name}`);
    }
  } finally {
    state.runtimes.finishing.delete(info.sessionId);
    state.messageQueue.finished(info);
    state.channels.sessionIdle(info.sessionId);
  }
}

/** Python `on_done`: вызывается `AgentManager` синхронно, сразу после последнего события. */
function onDone(state: ServerState, info: RunInfo): void {
  // кто подключён *сейчас*, когда последнее событие только что доставлено
  const watched = state.manager.hasListeners(info.sessionId);
  const events = state.manager.events(info.sessionId);
  endFollowers(state, info, events);
  // закреплён сейчас: выгрузка до запуска задачи не должна пропустить afterTurn
  const runtime = state.runtimes.peek(info.sessionId);
  if (runtime !== null) state.runtimes.finishing.add(info.sessionId);
  // как `create_task`: обработчик идёт после текущего шага, а не внутри `AgentManager`
  const task: Promise<void> = Promise.resolve()
    .then(() => finished(state, info, watched, events, runtime))
    .finally(() => state.finishing.delete(task));
  state.finishing.add(task);
}

/**
 * Отменить недельный и фоновые анализы автопрофилей и все запуски, дождаться их
 * обработчиков, закрыть все runtime'ы и журналы.
 */
export async function shutdown(app: LunaApp): Promise<void> {
  const { state } = app;
  state.messageQueue.stop();
  state.channels.stop();
  await state.automations?.stop();
  state.planner.stop();
  await stopBackground();
  // до отмены запусков: прерванная остановкой работа не должна выглядеть успешной
  state.status.stop();
  await state.ocr.stop();
  await state.manager.shutdown();
  await state.planner.settled();
  await state.channels.settled();
  while (state.finishing.size > 0) await Promise.allSettled([...state.finishing]);
  await state.runtimes.aclose();
  // фоновый анализ, который успел запустить последний запуск субагента
  await stopBackground();
  state.trustCheck?.close?.();
  await state.materialJobs.stop();
  if (state.ownsLog) state.log.close();
  closeJournals();
}
