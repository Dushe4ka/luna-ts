/** Локальные поручения. Только владелец сервера будит очередь. Часовой пояс закреплён при создании. */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  AutomationStoreError,
  type EventLog,
  loadPricingCache,
  lookup,
  processAlive,
  type Session,
  type SessionInfo,
  userConfigDir,
} from "@luna/core";
import {
  EventRule,
  nextSchedule,
  PlannerSignal,
  resolveReminder,
  type ScheduleBinding,
  ScheduleChange,
  ScheduleDelivery,
  type ScheduledTask,
  ScheduleInput,
  scheduleLocal,
} from "@luna/protocol";
import type { Hono } from "hono";
import { safeReply } from "../channels/files.ts";
import { ChannelRoutes } from "../channels/routes.ts";
import { type LunaConfig, loadConfig } from "../config/config.ts";
import { mergeProviders } from "../config/providers.ts";
import { ScheduleDeliveryError, type ScheduleTask } from "../extensions/schedule.ts";
import type { ScheduleManagement, ScheduleReview } from "../extensions/schedule-management.ts";
import type { ServerState } from "./app.ts";
import { CapacityGate, type Limits, readLimits } from "./automation/capacity.ts";
import type { PlannerAutomation } from "./automation/clock.ts";
import {
  LegacyAutomation,
  LegacyGrant,
  LegacyReverse,
  projectLegacy,
} from "./automation/legacy.ts";
import { eventBody } from "./events/conditions.ts";
import { checkSource } from "./events/observe.ts";
import { EventProblem } from "./events/types.ts";
import { EventWatcher, problem } from "./events/watcher.ts";
import { personalDir, personalKey } from "./personal.ts";
import {
  type ChannelPlannerContext,
  channelGrant,
  localNotice,
  needsBinding,
  type PlannerBinding,
  type PlannerChannels,
  type PlannerDelivery,
  type PlannerHistory,
  type PlannerResult,
  permitsBinding,
  remoteSession,
  resolveBinding,
  sameBinding,
  sharedTask,
  type TelegramSchedules,
  toTelegram,
} from "./planner-delivery.ts";
import { ScheduleSuggestions } from "./planner-suggestion.ts";
import { isChatSession, runtimeFor, type SessionRuntime } from "./runtime.ts";
import { sessionThread } from "./session-threads.ts";
import { trustError } from "./trust.ts";
import { LUNA_NOTICE, runScheduled, usesSessionAgent } from "./turns.ts";

const GRACE_MS = 60_000;
// Без клиента нет /health и сигнала после сна. Сверяем только часы до четырёх раз
// в час на дальних сроках. Задержка заодно укладывается в 32 бита setTimeout.
const MAX_DELAY_MS = 15 * 60_000;
const CLOCK_DRIFT_MS = 1_000;
const MAX_ACTIVE = 3;
const MAX_RUN_MS = 60 * 60_000;
const MAX_SEND_MS = 30_000;
const NO_TARGET = "Выберите получателя. Проверьте привязку Telegram и права на этот проект.";
const STALE = "Задача изменилась. Откройте её заново.";
const CHANGED = "Профиль, модель или доступ изменились. Проверьте настройки задачи.";
const MISSED = "Время запуска пропущено.";
class PlanError extends Error {}

export type ChannelScheduleAction = Exclude<ScheduleChange["action"], "edit"> | ScheduleDelivery;

interface TelegramTurn {
  threadId: number | undefined;
  grant: ScheduleBinding | undefined;
  history: PlannerHistory | undefined;
}

/** Только после проверки прав и до выдачи текста. У команд вне хода модели нет history. */
function readSchedule(turn: TelegramTurn | undefined, task: ScheduledTask) {
  const binding = task.binding;
  if (!turn?.history || !binding?.historyVersion || turn.grant?.historyVersion) return;
  turn.history.onHistory?.();
  if (turn.history.historyVersion !== binding.historyVersion)
    throw new ScheduleDeliveryError(NO_TARGET);
  turn.grant = { ...binding };
}

function deliveryError(error: unknown, fallback: string) {
  return error instanceof PlanError ||
    error instanceof ScheduleDeliveryError ||
    error instanceof EventProblem
    ? error.message
    : fallback;
}

function session(state: ServerState, id: string) {
  const info = state.log.info(id);
  if (
    !info ||
    !isChatSession(info) ||
    info.meta.forkStatePending ||
    sessionThread(info)?.deletedAt !== undefined
  )
    throw new PlanError("Чат недоступен.");
  if (trustError(state.trustCheck, info.workdir))
    throw new PlanError("Нет доступа к папке проекта.");
  return info;
}

function next(input: ScheduleInput, now: number) {
  try {
    return nextSchedule(input.rule, input.zone, now);
  } catch {
    throw new PlanError("Проверьте дату, время и часовой пояс. Нужен будущий запуск.");
  }
}

function first(input: ScheduleInput, now: number) {
  if (input.rule.type !== "event") return next(input, now);
  return input.rule.source.type === "signal" ? null : now;
}

function validateEvent(state: ServerState, input: ScheduleInput, runtime: SessionRuntime) {
  if (input.rule.type !== "event") return;
  try {
    checkSource(state, input.rule, runtime);
  } catch (error) {
    throw new ScheduleDeliveryError(problem(error));
  }
}

function telegramProject(state: ServerState, info: SessionInfo) {
  if (info.workdir === personalKey(state.env)) return false;
  if (!remoteSession(info)) return true;
  const source = info.meta.telegram;
  return (
    !!source && typeof source === "object" && "project" in source && source.project === info.workdir
  );
}

/** Доступ с телефона к истории «Личного» не даёт права запускать его файловые задачи. */
function localFileInPersonal(state: ServerState, info: SessionInfo, task: ScheduledTask) {
  return (
    task.origin !== "telegram" &&
    task.rule.type === "event" &&
    task.rule.source.type === "file" &&
    !telegramProject(state, info)
  );
}

/** Проверка по смыслу обращается только к основной модели, без ролей и субагентов. */
function primaryRoute(runtime: SessionRuntime, config: LunaConfig) {
  const spec = mergeProviders(config.customProviders)[config.provider];
  if (!spec) throw new ScheduleDeliveryError("Проверьте настройки модели Telegram.");
  const model = config.model || spec.defaultModel;
  const key = runtime.routeKey({
    ...config,
    model,
    roles: {},
    subagentsModels: [],
    customProviders: { [config.provider]: spec },
  });
  return { key, model };
}

/** Как в semantic-model, берём действующие цены и размеры окна для выбранной модели. */
function samePricing(dir: string, model: string, chat: LunaConfig, user: LunaConfig) {
  if (JSON.stringify(chat.pricing) === JSON.stringify(user.pricing)) return true;
  const cache = loadPricingCache(dir);
  const a = lookup(model, chat.pricing, cache, chat.provider);
  const b = lookup(model, user.pricing, cache, user.provider);
  return (
    a.inputPrice === b.inputPrice &&
    a.outputPrice === b.outputPrice &&
    a.cacheReadPrice === b.cacheReadPrice &&
    a.cacheWritePrice === b.cacheWritePrice &&
    a.contextWindow === b.contextWindow &&
    a.maxOutput === b.maxOutput
  );
}

/** Повторяем выбор чата из Gateway.turn до наблюдения и после ожидания слота модели. */
function checkTelegramEvent(
  state: ServerState,
  info: SessionInfo,
  runtime: SessionRuntime,
  rule: EventRule | "suggest",
  binding: string,
) {
  const file = rule !== "suggest" && rule.source.type === "file";
  const usesModel = rule === "suggest" || rule.condition.type === "semantic";
  if (!file && !usesModel) return;
  if (file && !telegramProject(state, info))
    throw new ScheduleDeliveryError(
      "В «Личном» Telegram нет доступа к файлам. Выберите разрешённый проект.",
    );

  const routes = new ChannelRoutes(state);
  const scope = routes.scope(binding, info);
  if (file && scope?.noFiles)
    throw new ScheduleDeliveryError("У профиля нет доступа к файлам в Telegram.");
  if ((scope?.shared || scope?.history) && routes.control(binding) !== "limited") return;
  if (remoteSession(info) && runtime.binding())
    throw new ScheduleDeliveryError("Профиль чата недоступен в ограниченном режиме Telegram.");
  if (!usesModel) return;

  // remoteAgent берёт модель из настроек пользователя. Проверка по смыслу работает
  // через runtime чата, поэтому до отправки фрагментов сверяем оба маршрута.
  const { env } = state;
  const dir = userConfigDir(env);
  const user = loadConfig({ env, cwd: dir });
  const chat = runtime.config();
  const route = primaryRoute(runtime, chat);
  if (route.key !== primaryRoute(runtime, user).key)
    throw new ScheduleDeliveryError(
      "Модель чата отличается от настроек Telegram. Для проверки по смыслу выберите ту же модель и сервер, что в настройках пользователя.",
    );
  if (
    chat.maxCost !== user.maxCost ||
    chat.maxTokens !== user.maxTokens ||
    !samePricing(dir, route.model, chat, user)
  )
    throw new ScheduleDeliveryError(
      "Лимиты или цены модели в проекте отличаются от настроек Telegram. Для проверки по смыслу используйте пользовательские лимиты и цены.",
    );
}

function identity(runtime: SessionRuntime) {
  const binding = runtime.binding();
  const config = runtime.config();
  return {
    profile: binding?.record.spec.name ?? "Основной",
    reviewId: [binding?.reviewId ?? "", runtime.routeKey(config)].join("/"),
    access: config.access,
  };
}

function semantic(input: ScheduleInput) {
  return input.rule.type === "event" && input.rule.condition.type === "semantic";
}

function sameContext(runtime: SessionRuntime, task: ScheduledTask) {
  // Проверка по смыслу даже для напоминания передаёт данные модели.
  // При смене получателя нельзя молча продолжить со старым разрешением.
  if (task.origin === "telegram")
    return !semantic(task) || task.reviewId === identity(runtime).reviewId;
  const context = identity(runtime);
  return task.reviewId === context.reviewId && task.access === context.access;
}

function directReminder(input: ScheduleInput, delivery = input.delivery) {
  return input.kind === "reminder" && input.rule.type === "once" && delivery === "telegram";
}

// Системный баннер привязан к завершению отдельного запуска. Подменять им статус
// текущего ответа нельзя. Для сообщения без баннера достаточно события вне хода.
function outsideTurn(task: ScheduledTask) {
  return task.kind === "reminder" && !localNotice(task);
}

export class Planner implements PlannerChannels {
  readonly suggestions = new ScheduleSuggestions();
  private readonly store;
  private readonly events = new EventWatcher();
  private readonly viewedChecks = new Set<string>();

  // Если клиент успел увидеть короткую фоновую проверку, обновим его по её окончании.
  observeTasks(tasks: ScheduledTask[]) {
    for (const task of tasks)
      if (task.running && task.rule.type === "event") this.viewedChecks.add(task.id);
    return tasks;
  }
  private delivery?: PlannerDelivery;
  private readonly transfers = new Map<AbortController, PlannerBinding>();
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private armQueued = false;
  private readonly pending = new Set<Promise<void>>();
  private readonly waiting = new Map<string, Promise<void>>();
  private readonly executing = new Map<string, string>();
  private readonly manualChecks = new WeakMap<ScheduledTask, () => boolean>();
  private readonly channelTurns = new Map<string, { ctx: ChannelPlannerContext; key: string }>();
  reserved(sessionId: string) {
    return this.executing.has(sessionId);
  }
  private enabled = false;
  private missedThrough = -Infinity;
  private readonly gate = new CapacityGate();
  private managedCapacity = false;
  private automation?: PlannerAutomation | undefined;
  private automationMissedThrough = -Infinity;
  private clockOrigin = 0;
  private stopped = false;

  constructor(log: EventLog) {
    this.store = log.planner();
  }

  /** Служба автоматизаций подключается только на сервере, владеющем очередью. */
  setAutomationClock(state: ServerState, automation: PlannerAutomation | undefined) {
    this.automation = automation;
    if (automation && !this.managedCapacity) {
      this.managedCapacity = true;
      this.gate.configure(readLimits(state.env));
    }
    this.automationMissedThrough = Date.now() - CLOCK_DRIFT_MS;
    this.arm(state);
  }

  automationSlots(active: number) {
    return this.gate.free(this.pending.size + active);
  }
  configureCapacity(state: ServerState, config: Limits) {
    this.managedCapacity = true;
    this.gate.configure(config);
    this.arm(state);
    if (this.automation) state.automations?.execution.wakeReady();
  }
  private freeSlots() {
    return this.managedCapacity
      ? this.automationSlots(this.automation?.active?.() ?? 0)
      : MAX_ACTIVE - this.pending.size;
  }

  setDelivery(adapter: PlannerDelivery) {
    this.delivery = adapter;
  }

  /** Регистрация из startChannelTurn живёт только до manager.wait этого хода. */
  channelTurn(ctx: ChannelPlannerContext) {
    const id = ctx.sessionId;
    const access = channelGrant(ctx, this.delivery, session(ctx.state, id));
    if (
      ctx.state.planner !== this ||
      this.stopped ||
      !access?.editable ||
      this.channelTurns.has(id)
    )
      throw new ScheduleDeliveryError(NO_TARGET);
    const turn = { ctx, key: access.key };
    this.channelTurns.set(id, turn);
    return () => {
      if (this.channelTurns.get(id) === turn) this.channelTurns.delete(id);
    };
  }

  private trustedTurn(state: ServerState, id: string) {
    const run = state.manager.get(id);
    return (
      !!run?.telegram &&
      run.origin === "message" &&
      !run.scheduled &&
      run.finished === null &&
      usesSessionAgent(run)
    );
  }

  /** Доступ к чатам проверяем отдельно от выбора адресата локального расписания. */
  channelAccess(ctx: ChannelPlannerContext, task: ScheduledTask) {
    try {
      if (this.stopped || ctx.state.planner !== this) return null;
      const info = session(ctx.state, task.sessionId);
      if (localFileInPersonal(ctx.state, info, task)) return null;
      return channelGrant(ctx, this.delivery, info, task);
    } catch {
      return null;
    }
  }

  /** Кнопка не принимает от клиента текст задания, рабочий каталог или адрес получателя. */
  async channelChange(
    ctx: ChannelPlannerContext,
    id: string,
    revision: number,
    key: string,
    action: ChannelScheduleAction,
  ) {
    const { state } = ctx;
    const current = () => {
      const task = this.store.get(id);
      if (!task || task.running || task.revision !== revision) throw new PlanError(STALE);
      const access = this.channelAccess(ctx, task);
      if (!access?.editable || access.key !== key) throw new PlanError(CHANGED);
      return { task, access };
    };
    const info = session(state, current().task.sessionId);
    const runtime = await runtimeFor(state.runtimes, info.id, info.workdir);
    if (
      runtime instanceof Response ||
      runtime.state.plan ||
      runtime.lock.locked ||
      !state.runtimes.store.matchesSchedule(runtime.state)
    )
      throw new PlanError(CHANGED);
    const { task, access } = current();
    const local = task.origin !== "telegram";
    if (
      local &&
      task.kind !== "reminder" &&
      ctx.control === "ask" &&
      task.access !== "ask" &&
      (action === "approve" || action === "resume" || action === "run")
    )
      throw new PlanError(CHANGED);
    const delivery = ScheduleDelivery.safeParse(action);
    if (delivery.success) {
      if (task.state === "done" || !sameContext(runtime, task)) throw new PlanError(CHANGED);
      const route = this.route(state, info, runtime, { ...task, delivery: delivery.data }, task);
      if (route.binding) {
        if (route.binding.id !== ctx.binding) throw new PlanError(CHANGED);
        if (local) {
          if (
            route.binding.historyVersion &&
            route.binding.historyVersion !== access.historyVersion
          )
            throw new PlanError(CHANGED);
          route.binding.historyVersion = access.historyVersion;
          if (ctx.threadId) route.binding.threadId = ctx.threadId;
        }
        task.binding = route.binding;
      } else delete task.binding;
      task.delivery = route.delivery;
      if (!this.store.update(task)) throw new PlanError(STALE);
      this.changed(state);
      return;
    }
    await this.change(
      state,
      id,
      ScheduleChange.parse({ action, revision }),
      runtime,
      undefined,
      undefined,
      undefined,
      (running) => {
        const grant = this.channelAccess(ctx, running);
        return !!grant?.editable && grant.key === key;
      },
    );
  }

  revoke(state: ServerState, binding: PlannerBinding) {
    for (const [controller, address] of this.transfers) {
      if (
        binding.id === address.id &&
        (binding.version === "*" ||
          binding.version === address.version ||
          binding.version === address.historyVersion)
      )
        controller.abort();
    }
    const count = this.store.revoke(binding);
    this.changed(state);
    return count;
  }

  private address(
    state: ServerState,
    info: SessionInfo,
    task?: ScheduledTask,
    grant?: ScheduleBinding,
  ) {
    if (task?.deliveryIssue) throw new ScheduleDeliveryError(NO_TARGET);
    const shared = (!!grant && !remoteSession(info)) || sharedTask(info, task);
    const address = resolveBinding(state, this.delivery, info, shared);
    if (
      !address ||
      (grant && !permitsBinding(grant, address)) ||
      (task && !permitsBinding(task.binding, address))
    )
      throw new ScheduleDeliveryError(NO_TARGET);
    return address;
  }

  private route(
    state: ServerState,
    info: SessionInfo,
    runtime: SessionRuntime,
    input: ScheduleInput,
    previous?: ScheduledTask,
    grant?: ScheduleBinding,
  ) {
    // При создании источник задаёт серверный инструмент, далее он закреплён за задачей.
    const native = remoteSession(info);
    const sharedLocal = !!grant && !!previous && previous.origin !== "telegram" && !native;
    if (sharedLocal) {
      this.address(state, info, undefined, grant);
      if (input.rule.type === "event")
        checkTelegramEvent(state, info, runtime, input.rule, grant.id);
    }
    const remote = native || (!!grant && !sharedLocal) || previous?.origin === "telegram";
    if (previous && remote !== (previous.origin === "telegram")) throw new PlanError(CHANGED);
    const delivery = input.delivery ?? previous?.delivery ?? (remote ? "telegram" : "local");
    const kind = input.kind ?? previous?.kind ?? resolveReminder(input).kind;
    if (kind === "reminder" && delivery === "journal")
      throw new ScheduleDeliveryError("Для напоминания нужен хотя бы один получатель.");
    if (!remote && !toTelegram(delivery)) {
      if (input.expectedBinding !== undefined) throw new ScheduleDeliveryError(NO_TARGET);
      delete input.expectedBinding;
      return { delivery };
    }
    // Новый адрес можно выбрать только с хоста для локальной задачи. Обычная правка
    // времени и старые клиенты не переносят результат на другую привязку.
    const selected =
      !remote &&
      input.expectedBinding !== undefined &&
      toTelegram(input.delivery) &&
      (previous?.deliveryIssue || previous?.binding?.id !== input.expectedBinding);
    const pinned =
      previous?.binding || remote || toTelegram(previous?.delivery) ? previous : undefined;
    const binding = this.address(
      state,
      info,
      selected ? undefined : pinned,
      sharedLocal ? undefined : grant,
    );
    // У независимого напоминания нет зависимости от истории просто потому, что она
    // сейчас доступна. При правке сохраняем прежнюю зависимость или добавляем её от хода.
    if (pinned?.binding?.threadId) binding.threadId = pinned.binding.threadId;
    if (sharedLocal) {
      if (binding.historyVersion !== grant.version) throw new ScheduleDeliveryError(NO_TARGET);
    } else if (!pinned?.binding?.historyVersion && !grant?.historyVersion)
      delete binding.historyVersion;
    if (input.expectedBinding !== undefined && input.expectedBinding !== binding.id)
      throw new ScheduleDeliveryError(NO_TARGET);
    delete input.expectedBinding;
    if (remote && input.rule.type === "event")
      checkTelegramEvent(state, info, runtime, input.rule, binding.id);
    if (remote && kind !== "reminder" && (!this.delivery?.run || !telegramProject(state, info)))
      throw new ScheduleDeliveryError(
        "Для поручения из Telegram нужен разрешённый проект и ограниченный агент.",
      );
    return { delivery, binding };
  }

  /** Для ограниченного агента и кнопок канала. Не выдаём полномочия локального runtime. */
  telegram(
    state: ServerState,
    chat: Session,
    shared = false,
    history?: PlannerHistory,
    threadId?: number,
  ): TelegramSchedules {
    const context = () => {
      const rt = state.runtimes.peek(chat.id);
      const info = session(state, chat.id);
      if (
        this.stopped ||
        !rt ||
        rt.session !== chat ||
        remoteSession(info) === shared ||
        rt.state.plan
      )
        throw new PlanError(CHANGED);
      return { rt, info };
    };
    // Инструменты одного хода не должны переходить на новую версию разрешения.
    const historyVersion = history?.historyVersion;
    const grant =
      shared || historyVersion !== undefined
        ? resolveBinding(state, this.delivery, context().info, shared)
        : undefined;
    if (grant === null || grant?.historyVersion !== historyVersion)
      throw new ScheduleDeliveryError(NO_TARGET);
    const turn = { grant, history, threadId };
    const list = () => {
      const tasks = this.remoteTasks(state, context().info, turn);
      for (const task of tasks) readSchedule(turn, task);
      return tasks;
    };
    const scheduleTask: ScheduleTask = (input, turnId, caller, delayMs) => {
      if (caller !== chat) throw new PlanError(CHANGED);
      return this.create(state, context().rt, input, "chat", turnId, delayMs, turn.grant, threadId);
    };
    const scheduleManagement = this.management(state, chat, () => context().rt, turn);
    const change = async (id: string, raw: ScheduleChange) => {
      const update = ScheduleChange.parse(raw);
      const { rt, info } = context();
      const task = this.store.get(id);
      if (
        update.action === "run" ||
        task?.sessionId !== rt.id ||
        task.origin !== "telegram" ||
        task.binding?.threadId !== threadId
      )
        throw new PlanError(STALE);
      this.address(state, info, task, turn.grant);
      readSchedule(turn, task);
      await this.change(state, id, update, rt, undefined, undefined, turn.grant);
      return this.store.get(id);
    };
    return {
      scheduleTask,
      scheduleManagement,
      list,
      change,
      approve: (id: string, revision: number) => change(id, { action: "approve", revision }),
    };
  }

  private remoteTasks(state: ServerState, info: SessionInfo, turn?: TelegramTurn) {
    const binding = this.address(state, info, undefined, turn?.grant);
    return this.store
      .forSession(info.id)
      .filter(
        (task) =>
          task.origin === "telegram" &&
          task.binding?.threadId === turn?.threadId &&
          !task.deliveryIssue &&
          permitsBinding(task.binding, binding),
      );
  }

  start(state: ServerState) {
    if (this.enabled || this.stopped) return;
    this.store.recoverAbandoned(processAlive);
    this.enabled = true;
    // Отсчёт нужен и при старте без таймера, когда все слоты уже заняты.
    this.clockOrigin = Date.now() - performance.now();
    this.missedThrough = Date.now() - GRACE_MS;
    this.automationMissedThrough = Date.now() - CLOCK_DRIFT_MS;
    this.arm(state);
  }

  /** Сигнал после сна не даёт встроенному или остановленному серверу владение очередью. */
  wake(state: ServerState) {
    if (this.enabled && !this.stopped) this.dispatch(state, Date.now());
  }

  /** Существующий пульс Desktop. В обычном случае нет обращения к БД или замены таймера. */
  checkClock(state: ServerState) {
    if (!this.timer) return;
    if (Math.abs(Date.now() - performance.now() - this.clockOrigin) >= CLOCK_DRIFT_MS)
      this.wake(state);
  }

  private dispatch(state: ServerState, now: number, expected?: number) {
    try {
      this.tick(state, now, expected);
    } catch {
      this.unavailable(state, now);
    }
  }

  private unavailable(state: ServerState, now: number) {
    console.warn("Luna: planner unavailable");
    if (!this.enabled || this.stopped) return;
    clearTimeout(this.timer);
    this.scheduleTimer(state, now, now + GRACE_MS);
  }

  /** Вызывать после фиксации изменений сроков или освобождения слотов. */
  arm(state: ServerState) {
    clearTimeout(this.timer);
    this.timer = undefined;
    // Освобождение слота или чата само вызывает changed(). Опрос не нужен.
    if (!this.enabled || this.stopped) return;
    const free = this.freeSlots();
    const now = Date.now();
    const legacy = this.legacyWake(now, free);
    const wake = this.automation?.clock.nextWake(now, Math.max(0, free));
    const at = Math.min(legacy ?? Infinity, wake ?? Infinity);
    if (Number.isFinite(at)) this.scheduleTimer(state, now, at);
  }

  private legacyWake(now: number, free: number) {
    if (free > 0 && !this.waiting.size && !this.executing.size) return this.store.nextDue();
    if (this.managedCapacity) {
      // Сначала проверяем один ближайший срок. Если чат занят, за ним
      // может стоять независимая доставка, её ищем обычной выборкой.
      const first = this.store.earliestScheduled(free <= 0);
      if (!first) return null;
      const { task } = first;
      if (
        task.nextAt !== null &&
        task.nextAt > now &&
        (free > 0 || task.kind === "reminder") &&
        (first.free
          ? !this.waiting.has(task.sessionId) || outsideTurn(task)
          : this.executing.has(task.sessionId) && outsideTurn(task))
      )
        return task.nextAt;
    }
    return this.ready(Number.MAX_SAFE_INTEGER, Math.min(free, 1))[0]?.nextAt;
  }

  private scheduleTimer(state: ServerState, now: number, at: number) {
    // Изменение очереди могло опередить /health после скачка часов.
    const origin = now - performance.now();
    if (Math.abs(origin - this.clockOrigin) >= GRACE_MS) this.missedThrough = now - GRACE_MS;
    if (Math.abs(origin - this.clockOrigin) >= CLOCK_DRIFT_MS)
      this.automationMissedThrough = now - CLOCK_DRIFT_MS;
    this.clockOrigin = origin;
    const delay = Math.max(0, Math.min(at - now, MAX_DELAY_MS));
    const timer = setTimeout(() => {
      if (this.timer !== timer || this.stopped) return;
      this.timer = undefined;
      const current = Date.now();
      // Дальний срок или откат часов. Сохранённый срок остаётся абсолютным.
      if (current < at) this.scheduleTimer(state, current, at);
      else this.dispatch(state, current, now + delay);
    }, delay);
    timer.unref();
    this.timer = timer;
  }

  private publishChanged(state: ServerState, finished?: string) {
    state.status.publish({
      event: "planner_changed",
      ...(finished && readable(state, finished) ? { finished } : {}),
    });
  }

  private changed(state: ServerState) {
    this.publishChanged(state);
    this.arm(state);
  }

  // При одновременном завершении сохраняем каждое событие, но ближайший срок
  // вычисляем один раз до следующего системного таймера.
  private armAfterCompletion(state: ServerState) {
    if (this.armQueued || !this.enabled || this.stopped) return;
    this.armQueued = true;
    queueMicrotask(() => {
      this.armQueued = false;
      if (this.stopped) return;
      try {
        this.arm(state);
      } catch {
        this.unavailable(state, Date.now());
      }
    });
  }

  create(
    state: ServerState,
    runtime: SessionRuntime,
    raw: ScheduleInput,
    source: "chat" | "manual",
    turnId?: string,
    delayMs?: number,
    grant?: ScheduleBinding,
    threadId?: number,
  ) {
    const fromChat = source === "chat";
    const telegram = fromChat && state.manager.get(runtime.id)?.telegram;
    const turn = telegram ? this.channelTurns.get(runtime.id) : undefined;
    if (turn) {
      const current = channelGrant(turn.ctx, this.delivery, session(state, runtime.id));
      if (
        !current?.editable ||
        current.key !== turn.key ||
        (grant && !permitsBinding(grant, current.address))
      )
        throw new ScheduleDeliveryError(NO_TARGET);
      grant = current.address;
      threadId = turn.ctx.threadId;
    }
    if (!fromChat && grant) throw new PlanError(CHANGED);
    const info = fromChat ? this.requireChat(state, runtime, grant) : session(state, runtime.id);
    const input = resolveReminder(ScheduleInput.parse(raw));
    validateEvent(state, input, runtime);
    if (this.stopped || (!fromChat && !state.runtimes.store.matchesSchedule(runtime.state)))
      throw new PlanError(CHANGED);
    const remote = !!grant || remoteSession(info);
    const context = remote
      ? {
          profile: "Telegram",
          access: "telegram",
          ...(semantic(input) && { reviewId: identity(runtime).reviewId }),
        }
      : identity(runtime);
    const route = this.route(state, info, runtime, input, undefined, grant);
    // Только доверенный шлюз передаёт тему, выбранную при создании задачи.
    if (remote && fromChat && threadId && route.binding) route.binding.threadId = threadId;
    // В чате бота возможны и ходы с компьютера. Для активации важен источник хода.
    const draft =
      fromChat &&
      (remote
        ? !telegram || !directReminder(input, route.delivery)
        : context.access !== "full" || runtime.turnAccess() !== "full");
    // Короткий таймер не должен истечь, пока человек читает карточку подтверждения.
    const now = Date.now();
    if (delayMs && input.rule.type === "once") {
      const atMs = now + delayMs;
      input.rule = { type: "once", ...scheduleLocal(atMs, input.zone), atMs };
    }
    const task: ScheduledTask = {
      ...input,
      ...context,
      ...route,
      origin: remote ? "telegram" : "local",
      sessionId: runtime.id,
      id: randomUUID(),
      project: info.workdir === personalDir(state.env) ? "Личное" : basename(info.workdir),
      state: draft ? "draft" : "active",
      nextAt: draft && (delayMs || input.rule.type === "event") ? null : first(input, now),
      ...(draft && delayMs ? { draftDelayMs: delayMs } : {}),
      revision: 1,
      running: false,
      ...(turnId ? { turnId } : {}),
    };
    this.store.create(task);
    this.changed(state);
    return task;
  }

  private requireChat(state: ServerState, runtime: SessionRuntime, grant?: ScheduleBinding) {
    const info = session(state, runtime.id);
    const run = state.manager.get(runtime.id);
    if (
      run?.origin !== "message" ||
      run.scheduled ||
      // В общем чате один SessionRuntime обслуживает два разных набора инструментов.
      (!remoteSession(info) && !!run.telegram !== !!grant) ||
      runtime.state.plan ||
      run.finished !== null ||
      this.stopped ||
      !state.runtimes.store.matchesSchedule(runtime.state)
    )
      throw new PlanError(CHANGED);
    return info;
  }

  management(
    state: ServerState,
    chat: Session,
    runtime: () => SessionRuntime,
    turn?: TelegramTurn,
  ): ScheduleManagement {
    return {
      session: chat,
      list: () => this.chatTasks(state, runtime(), turn),
      onListed: (task) => readSchedule(turn, task),
      reviewBinding: (task, input) => {
        const grant = turn?.grant;
        const rt = runtime();
        const info = this.requireChat(state, rt, grant);
        if (task.sessionId !== info.id || !this.chatTaskAllowed(state, info, task, turn))
          throw new PlanError(STALE);
        const binding = this.route(state, info, rt, input, task, grant).binding;
        readSchedule(turn, task);
        return binding;
      },
      change: (id, change, review, delayMs) =>
        this.changeFromChat(state, runtime(), id, change, review, delayMs, turn),
    };
  }

  /** Только общий ход turns.ts может работать с локальными заданиями из Telegram. */
  private chatTaskAllowed(
    state: ServerState,
    info: SessionInfo,
    task: ScheduledTask,
    turn?: TelegramTurn,
  ) {
    if (!turn) return remoteSession(info) === (task.origin === "telegram");
    if (task.deliveryIssue || task.sessionId !== info.id || localFileInPersonal(state, info, task))
      return false;
    if (task.origin === "telegram") {
      if (task.binding?.threadId !== turn.threadId) return false;
      this.address(state, info, task, turn.grant);
      return true;
    }
    if (
      !turn.grant ||
      remoteSession(info) ||
      !this.trustedTurn(state, info.id) ||
      (task.binding?.threadId !== undefined && task.binding.threadId !== turn.threadId)
    )
      return false;
    this.address(state, info, undefined, turn.grant);
    if (task.binding || toTelegram(task.delivery)) this.address(state, info, task);
    return true;
  }

  private chatTasks(
    state: ServerState,
    runtime: SessionRuntime,
    turn?: TelegramTurn,
  ): ScheduledTask[] {
    const info = this.requireChat(state, runtime, turn?.grant);
    if (turn?.grant && !remoteSession(info) && this.trustedTurn(state, info.id)) {
      this.address(state, info, undefined, turn.grant);
      return this.store.forSession(info.id).filter((task) => {
        try {
          return this.chatTaskAllowed(state, info, task, turn);
        } catch {
          return false;
        }
      });
    }
    if (turn || remoteSession(info)) return this.remoteTasks(state, info, turn);
    return this.store.forSession(runtime.id).filter((task) => task.origin !== "telegram");
  }

  private async changeFromChat(
    state: ServerState,
    runtime: SessionRuntime,
    id: string,
    change: ScheduleChange,
    review: ScheduleReview | undefined,
    delayMs?: number,
    turn?: TelegramTurn,
  ): Promise<ScheduledTask | null> {
    const grant = turn?.grant;
    const info = this.requireChat(state, runtime, grant);
    if (runtime.state.plan || change.action === "run") throw new PlanError(STALE);
    const remote = !!grant || remoteSession(info);
    if (
      !review &&
      (runtime.turnAccess() !== "full" ||
        (remote
          ? !grant || !this.trustedTurn(state, info.id)
          : identity(runtime).access !== "full"))
    )
      throw new PlanError(CHANGED);
    const task = this.store.get(id);
    if (!task || task.sessionId !== runtime.id || !this.chatTaskAllowed(state, info, task, turn))
      throw new PlanError(STALE);
    // change_schedule не может расширить автоматически выданное разрешение.
    if (
      turn &&
      !review &&
      task.origin === "telegram" &&
      task.state !== "draft" &&
      directReminder(task) &&
      change.input &&
      !directReminder(change.input, change.input.delivery ?? task.delivery)
    )
      throw new ScheduleDeliveryError("Подтвердите изменение задания или получателя в Luna.");
    if (remote && !turn) this.address(state, info, task, grant);
    if (
      turn &&
      task.origin !== "telegram" &&
      task.kind !== "reminder" &&
      runtime.turnAccess() === "ask" &&
      task.access !== "ask" &&
      (change.action === "approve" || change.action === "resume" || change.action === "edit")
    )
      throw new PlanError(CHANGED);
    readSchedule(turn, task);
    await this.change(
      state,
      id,
      ScheduleChange.parse(change),
      runtime,
      delayMs,
      review,
      turn?.grant,
    );
    return this.store.get(id);
  }

  async change(
    state: ServerState,
    id: string,
    change: ScheduleChange,
    chat?: SessionRuntime,
    delayMs?: number,
    review?: ScheduleReview,
    grant?: ScheduleBinding,
    channelCheck?: (task: ScheduledTask) => boolean,
  ) {
    const task = this.store.get(id);
    if (!task || task.running || task.revision !== change.revision) throw new PlanError(STALE);
    const { action, input } = change;
    if ((action === "edit") !== !!input) throw new PlanError(STALE);
    if (action === "run") {
      if (this.stopped || this.freeSlots() <= 0 || state.runtimes.running(task.sessionId))
        throw new PlanError("Чат или планировщик занят. Повторите запуск позже.");
      const info = session(state, task.sessionId);
      const runtime = chat ?? (await runtimeFor(state.runtimes, info.id, info.workdir));
      if (channelCheck) this.manualChecks.set(task, () => channelCheck(task));
      if (runtime instanceof Response || !this.canStart(state, runtime, task))
        throw new PlanError(CHANGED);
      if (
        this.freeSlots() <= 0 ||
        state.runtimes.running(task.sessionId) ||
        state.channels.waitForTurn(task.sessionId)
      )
        throw new PlanError(STALE);
      const run = this.store.claimNow(task, Date.now());
      if (!run) throw new PlanError(STALE);
      this.launch(state, task, run.id, false, Date.now(), true);
    } else if (action === "delete") {
      if (!this.store.remove(id, change.revision)) throw new PlanError(STALE);
    } else {
      if (action === "pause") {
        if (task.state !== "active") throw new PlanError(STALE);
        task.state = "paused";
        task.nextAt = null;
      } else {
        if (
          (action === "approve" && task.state !== "draft") ||
          (action === "resume" && task.state !== "paused") ||
          task.state === "done"
        )
          throw new PlanError(STALE);
        const info = session(state, task.sessionId);
        const runtime = chat ?? (await runtimeFor(state.runtimes, task.sessionId, info.workdir));
        if (runtime instanceof Response) throw new PlanError(STALE);
        if (!state.runtimes.store.matchesSchedule(runtime.state) || !sameContext(runtime, task))
          throw new PlanError(CHANGED);
        validateEvent(state, input ?? task, runtime);
        const route = this.route(
          state,
          info,
          runtime,
          input ?? task,
          task,
          input ? grant : undefined,
        );
        if (input) {
          if (
            review &&
            (review.binding || route.binding) &&
            !sameBinding(review.binding, route.binding ?? null)
          )
            throw new ScheduleDeliveryError(NO_TARGET);
          if (input.rule.type === "once" && task.state === "paused") next(input, Date.now());
          if (
            input.rule.type !== "once" ||
            task.rule.type !== "once" ||
            input.rule.atMs !== task.rule.atMs ||
            input.zone !== task.zone
          )
            delete task.draftDelayMs;
          if (delayMs && task.state === "draft") task.draftDelayMs = delayMs;
          Object.assign(task, input);
          if (task.origin === "telegram") {
            if (semantic(input)) task.reviewId = identity(runtime).reviewId;
            else delete task.reviewId;
          }
        }
        task.delivery = route.delivery;
        if (route.binding) task.binding = route.binding;
        else delete task.binding;
        delete task.deliveryIssue;
        const now = Date.now();
        if (action === "approve" && task.draftDelayMs) {
          const atMs = now + task.draftDelayMs;
          task.rule = { type: "once", ...scheduleLocal(atMs, task.zone), atMs };
          delete task.draftDelayMs;
        }
        // У ручной паузы срока нет. После отключения канала разовый срок уже
        // наступил, но таймер мог работать без сна и не заметить опоздание.
        const pendingOnce = action === "resume" && task.rule.type === "once" ? task.nextAt : null;
        if (pendingOnce !== null && task.miss === "skip" && pendingOnce <= now - GRACE_MS) {
          const run = this.store.claimNow(task, now);
          if (!run) throw new PlanError(STALE);
          this.store.finish(run.id, "skipped", MISSED);
          this.changed(state);
          return;
        }
        if (action !== "edit") task.state = "active";
        task.nextAt =
          task.state === "paused" ||
          task.draftDelayMs ||
          (task.state === "draft" && task.rule.type === "event")
            ? null
            : (pendingOnce ?? first(task, now));
        if (
          task.state === "active" &&
          task.rule.type === "event" &&
          task.rule.source.type === "signal" &&
          this.store.eventSignals(task.id).length
        )
          task.nextAt = now;
      }
      if (!this.store.update(task)) throw new PlanError(STALE);
    }
    if (action !== "run") this.events.clear(id);
    this.changed(state);
  }

  private ready(now: number, slots: number) {
    // Один резерв для готового текста. Проверка события может вызвать модель.
    const reserve = slots === 0 && this.managedCapacity;
    if (!reserve && slots <= 0) return [];
    const ready: ScheduledTask[] = [];
    if (reserve) {
      const reminder = this.store.firstReminder(
        now,
        null,
        (task) => !this.waiting.has(task.sessionId) || outsideTurn(task),
        "deliveryOnly",
      );
      if (reminder) ready.push(reminder);
    } else {
      const tasks = this.store.due(now, slots + this.waiting.size);
      if (!this.waiting.size && !this.executing.size) return tasks;
      for (const task of tasks) {
        if (!this.waiting.has(task.sessionId) || outsideTurn(task)) ready.push(task);
        else {
          const reminder = this.nextReminder(task.sessionId, now);
          if (reminder) ready.push(reminder);
        }
      }
    }
    // Обычная выборка исключает занятые расписанием чаты. Только владелец
    // текущего запуска может добавить к нему доставку без нового хода.
    for (const id of this.executing.keys()) {
      const reminder = this.nextReminder(id, now, reserve);
      if (reminder) ready.push(reminder);
    }
    ready.sort((a, b) => (a.nextAt ?? 0) - (b.nextAt ?? 0));
    return reserve ? ready.slice(0, 1) : ready;
  }

  // За занятой головой чата или тяжёлым поручением бывает независимое напоминание.
  private nextReminder(sessionId: string, now: number, deliveryOnly = false) {
    return this.store.firstReminder(
      now,
      sessionId,
      outsideTurn,
      deliveryOnly ? "deliveryOnly" : "all",
    );
  }

  private busy(state: ServerState, id: string): Promise<unknown> | undefined {
    const telegram = state.channels.waitForTurn(id);
    if (telegram) return telegram;
    if (state.manager.get(id)?.finished === null) return state.manager.wait(id);
    // После хода Desktop обработчик afterTurn освобождает чат через Gateway.sessionIdle.
    if (state.runtimes.finishing.has(id) && state.finishing.size)
      return Promise.race(state.finishing);
    const runtime = state.runtimes.peek(id);
    if (runtime?.lock.locked) return runtime.lock.run(async () => {});
    return undefined;
  }

  private defer(
    state: ServerState,
    { id, sessionId, revision }: ScheduledTask,
    now: number,
    overdue: boolean,
    blocker: Promise<unknown>,
  ) {
    const wait = async () => {
      let current: Promise<unknown> | undefined = blocker;
      while (current) {
        await current.catch(() => {});
        if (this.stopped) return;
        // За время ожидания шлюз мог начать следующий ход в том же чате.
        current = this.busy(state, sessionId);
        if (!current && !this.managedCapacity && this.pending.size >= MAX_ACTIVE)
          current = Promise.race(this.pending);
      }
      this.waiting.delete(sessionId);
      // При ручном tick часы теста могут опережать часы процесса.
      const time = this.enabled ? Date.now() : Math.max(now, Date.now());
      try {
        const task = this.store.get(id);
        if (
          this.freeSlots() > 0 &&
          task?.revision === revision &&
          task.state === "active" &&
          task.nextAt !== null &&
          task.nextAt <= time
        ) {
          // wake в процессе ожидания не превращает своевременный запуск в пропуск.
          this.startDue(state, task, time, overdue);
          this.changed(state);
        } else this.arm(state);
      } catch {
        this.unavailable(state, time);
      }
    };
    this.waiting.set(sessionId, wait());
  }

  /** Занятый чат ждёт без захвата срока и слота. Свободный резервируем до любого await. */
  tick(state: ServerState, now: number, expected?: number) {
    if (this.stopped) return;
    // Сравниваем с ожидаемым срабатыванием. Долгое ожидание свободного чата
    // или слота само по себе не означает пропуск. При откате часов сдвигаем границу назад.
    if (expected === undefined || now - expected >= GRACE_MS) this.missedThrough = now - GRACE_MS;
    else this.missedThrough = Math.min(this.missedThrough, now - GRACE_MS);
    const free = this.freeSlots();
    const due = this.ready(now, free);
    for (const task of due) {
      if (free > 0 && this.freeSlots() <= 0) break;
      if (task.nextAt !== null) this.startDue(state, task, now, task.nextAt <= this.missedThrough);
    }
    if (this.automation) {
      if (expected === undefined || now - expected >= CLOCK_DRIFT_MS)
        this.automationMissedThrough = now - CLOCK_DRIFT_MS;
      else
        this.automationMissedThrough = Math.min(this.automationMissedThrough, now - CLOCK_DRIFT_MS);
      const { clock, accept } = this.automation;
      clock.dispatchDue(now, Math.max(0, this.freeSlots()), accept, this.automationMissedThrough);
    }
    if (due.every((t) => t.rule.type === "event")) this.arm(state);
    else this.changed(state);
  }

  private startDue(state: ServerState, task: ScheduledTask, now: number, overdue: boolean) {
    // Не расходуем единственный срок, если адресат недоступен. Локальная часть
    // «оба» не зависит от телефона, разрешение проверим перед самой отправкой.
    if (needsBinding(task)) {
      const target = this.recipient(state, task);
      if (typeof target === "string") {
        this.store.update({
          ...task,
          state: "paused",
          nextAt: target !== "revoked" && task.rule.type === "once" ? task.nextAt : null,
          ...(target === "revoked" && { deliveryIssue: "revoked" }),
        });
        if (task.rule.type === "event") this.changed(state);
        return;
      }
    }
    const blocker = this.busy(state, task.sessionId);
    if (blocker && !outsideTurn(task)) {
      this.defer(state, task, now, overdue, blocker);
      const reminder = this.nextReminder(task.sessionId, now, this.freeSlots() <= 0);
      if (reminder?.nextAt != null)
        this.startDue(state, reminder, now, reminder.nextAt <= this.missedThrough);
      return;
    }
    let nextAt: number | null = null;
    let invalid = false;
    if (task.rule.type !== "once") {
      try {
        nextAt =
          task.rule.type === "event" && task.rule.source.type === "signal" ? null : next(task, now);
      } catch {
        invalid = true;
      }
    }
    const duringRun = this.executing.get(task.sessionId);
    const run = this.store.claim(task, nextAt, now, duringRun);
    if (!run) return;
    if (invalid || (task.rule.type !== "event" && overdue && task.miss === "skip")) {
      this.store.finish(
        run.id,
        invalid ? "error" : "skipped",
        invalid ? "Не удалось рассчитать повтор." : MISSED,
      );
      return;
    }
    const background = outsideTurn(task) && state.runtimes.peek(task.sessionId)?.hasLiveTasks;
    this.launch(state, task, run.id, !!blocker || !!duringRun || !!background, now);
  }

  private async checkEvent(
    state: ServerState,
    task: ScheduledTask,
    runId: string,
    outside: boolean,
    now: number,
    manual: boolean,
  ) {
    if (task.rule.type !== "event") return false;
    let accept: () => void;
    try {
      const info = session(state, task.sessionId);
      const runtime = await runtimeFor(state.runtimes, info.id, info.workdir);
      if (runtime instanceof Response || !this.validContext(state, runtime, task))
        throw new PlanError(CHANGED);
      const { result, commit } = await this.events.poll(state, info, runtime, task, runId, now);
      const matched = result.status === "match";
      if (
        !this.validContext(state, runtime, task) ||
        state.reviewing.has(info.workdir) ||
        (matched && !this.canStart(state, runtime, task))
      )
        throw new PlanError(CHANGED);
      if (!matched) commit();
      if (result.status === "empty" && !manual) {
        this.store.quiet(runId);
        return true;
      }
      if (!matched) {
        this.store.finish(
          runId,
          result.status === "error" ? "error" : "skipped",
          [result.detail, ...result.examples].join("\n").slice(0, 2048),
        );
        return false;
      }
      // task — снимок конкретного запуска. spec правила не меняется.
      accept = () => {
        if (!this.canStart(state, runtime, task) || state.reviewing.has(info.workdir))
          throw new PlanError(CHANGED);
        commit();
      };
      task.text = eventBody(task.text, task.kind, result);
    } catch (error) {
      const detail = deliveryError(error, problem(error));
      if (this.events.backoff(state, task, runId, detail, now) && !manual) {
        this.store.quiet(runId);
        return true;
      }
      this.store.finish(runId, "error", detail);
      return false;
    }
    await this.execute(state, task, runId, outside, accept, now);
    return false;
  }

  private launch(
    state: ServerState,
    task: ScheduledTask,
    id: string,
    outside: boolean,
    now: number,
    manual = false,
  ) {
    let quiet = false;
    const work =
      task.rule.type === "event"
        ? this.checkEvent(state, task, id, outside, now, manual).then((silent) => {
            quiet = silent;
          })
        : this.execute(state, task, id, outside);
    const job = work
      .catch(() => {
        console.warn("Luna: failed to record schedule result");
      })
      .finally(() => {
        this.pending.delete(job);
        if (this.automation) state.automations?.execution.wakeReady();
        const viewed = this.viewedChecks.delete(task.id);
        if (!quiet || viewed || manual) this.publishChanged(state, task.sessionId);
        this.armAfterCompletion(state);
      });
    this.pending.add(job);
  }

  private recipient(
    state: ServerState,
    task: ScheduledTask,
  ): SessionInfo | "disabled" | "closed" | "revoked" {
    if (!task.binding || task.deliveryIssue) return "revoked";
    try {
      const info = session(state, task.sessionId);
      if (remoteSession(info) && task.origin !== "telegram") return "revoked";
      const binding = resolveBinding(state, this.delivery, info, sharedTask(info, task));
      if (binding) return permitsBinding(task.binding, binding) ? info : "revoked";
      // При disable шлюз скрывает адрес доставки, но помнит владельца. Статус
      // даёт лишь право сохранить паузу, для запуска нужен полный resolve с версией.
      const status = state.channels.status();
      if (status.state === "closed") return "closed";
      if (status.state === "disabled" && status.binding === task.binding.id) return "disabled";
    } catch {
      // Недоступный чат или потеря доверия не дают права сохранять результат для отправки.
    }
    return "revoked";
  }

  /** Отмена при отзыве, остановке или таймауте относится только к этому вызову канала. */
  private async external<T>(
    binding: PlannerBinding,
    ms: number,
    work: (signal: AbortSignal) => Promise<T>,
  ) {
    if (this.stopped) throw new PlanError(CHANGED);
    const controller = new AbortController();
    this.transfers.set(controller, binding);
    const timer = setTimeout(() => controller.abort(), ms);
    const aborted = new Promise<never>((_, reject) =>
      controller.signal.addEventListener(
        "abort",
        () => reject(new PlanError("Выполнение остановлено.")),
        { once: true },
      ),
    );
    try {
      return await Promise.race([aborted, work(controller.signal)]);
    } finally {
      clearTimeout(timer);
      this.transfers.delete(controller);
    }
  }

  private async restrictedRun(
    state: ServerState,
    task: ScheduledTask,
    runId: string,
    accept?: () => void,
  ): Promise<PlannerResult> {
    const { sessionId } = task;
    const active = state.manager.get(sessionId);
    if (active?.finished === null) await state.manager.wait(sessionId);
    const info = session(state, sessionId);
    const { workdir } = info;
    const runtime = await runtimeFor(state.runtimes, sessionId, workdir);
    const adapter = this.delivery;
    if (
      !adapter?.run ||
      !task.binding ||
      runtime instanceof Response ||
      runtime.lock.locked ||
      state.runtimes.running(sessionId) ||
      !this.canStart(state, runtime, task)
    )
      throw new PlanError(CHANGED);
    const run = adapter.run.bind(adapter);
    const binding = task.binding;
    return this.external(binding, MAX_RUN_MS, (signal) =>
      run({
        sessionId,
        workdir,
        binding,
        runId,
        signal,
        task,
        timeoutMs: MAX_RUN_MS,
        ...(accept && { acceptEvent: accept }),
        ...(sharedTask(info, task) ? { shared: true } : {}),
      }),
    );
  }

  private async execute(
    state: ServerState,
    task: ScheduledTask,
    runId: string,
    outside: boolean,
    accept?: () => void,
    now = Date.now(),
  ) {
    // Фиксируем событие только после взятия блокировки и последней проверки доступа.
    // Ошибка уже начавшегося задания не должна приводить к повторным действиям.
    let accepted = false;
    const commit =
      accept &&
      (() => {
        accept();
        accepted = true;
      });
    // claim и резервирование выполняются синхронно до первого await.
    if (!outside) this.executing.set(task.sessionId, runId);
    let result: PlannerResult;
    try {
      const info = session(state, task.sessionId);
      if (outside) {
        const runtime =
          state.runtimes.peek(task.sessionId) ??
          (await runtimeFor(state.runtimes, task.sessionId, info.workdir));
        if (
          runtime instanceof Response ||
          state.reviewing.has(info.workdir) ||
          !this.validContext(state, runtime, task)
        )
          throw new PlanError(CHANGED);
        // Отдельная запись видна в истории даже при отмене текущего хода.
        // Она не закрывает ход, не попадает в его ответ или в контекст модели.
        const notice = { level: "info", text: task.text };
        const append = () => runtime.session.append(LUNA_NOTICE, notice);
        if (commit) {
          state.log.transaction(() => {
            commit();
            append();
          });
        } else append();
        if (task.delivery !== "telegram") runtime.session.notify({ event: "notice", ...notice });
        result = { status: "ok", detail: "Напоминание сохранено в чате.", text: task.text };
      } else {
        result =
          task.origin === "telegram" && task.kind !== "reminder"
            ? await this.restrictedRun(state, task, runId, commit)
            : await runScheduled(state, task, info.workdir, MAX_RUN_MS, commit);
      }
    } catch (error) {
      result = {
        status: "error",
        detail: deliveryError(
          error,
          "Не удалось запустить задачу. Проверьте чат и доступ к проекту.",
        ),
      };
    } finally {
      // Медленная отправка результата больше не удерживает место в чате.
      if (!outside) {
        this.executing.delete(task.sessionId);
        state.messageQueue.wake(task.sessionId);
        state.channels.sessionIdle(task.sessionId);
      }
    }
    // Сбой записи сообщения может откатить транзакцию после вызова commit().
    if (commit && accepted && result.status === "error" && task.rule.type === "event") {
      accepted =
        task.rule.source.type === "signal"
          ? !this.store.eventSignals(task.id).length
          : !this.store.eventRecord(task.id)?.pending;
    }
    if (commit && !accepted && task.state === "active") {
      if (result.status === "skipped") {
        // Не опрашиваем сайт или диск раньше интервала, даже если чат был занят.
        if (task.rule.type === "event" && task.rule.source.type === "signal")
          this.store.postposeEvent(task.id, runId, now + 1000);
      } else this.events.backoff(state, task, runId, result.detail, now);
    }
    const { status, detail, text } = result;
    if (status !== "ok" || !toTelegram(task.delivery)) {
      this.store.finish(
        runId,
        status,
        task.delivery === "journal" && status === "ok" && text ? text.slice(0, 4096) : detail,
      );
      return;
    }
    const info = this.recipient(state, task);
    if (info === "revoked" || info === "closed") {
      this.store.finish(runId, status, detail, "revoked");
      return;
    }
    const body = text && safeReply(text);
    if (!body?.trim()) {
      this.store.finish(runId, status, detail, "failed");
      return;
    }
    if (this.store.finish(runId, status, detail, { body })) {
      // Локальный результат уже готов. После enable можно явно повторить только доставку.
      if (info === "disabled") this.store.delivered(runId, 1, "failed");
      else await this.send(info, task, runId, 1, body);
    }
  }

  private async send(
    info: SessionInfo,
    task: ScheduledTask,
    runId: string,
    attempt: number,
    text: string,
  ) {
    const { sessionId, binding } = task;
    const adapter = this.delivery;
    if (!binding || !adapter || this.stopped) {
      this.store.delivered(runId, attempt, "revoked");
      return;
    }
    const { workdir } = info;
    const outcome = await this.external(binding, MAX_SEND_MS, (signal) =>
      adapter.send({
        sessionId,
        workdir,
        runId,
        binding,
        text,
        signal,
        attempt,
        ...(sharedTask(info, task) ? { shared: true } : {}),
      }),
    ).catch(() => "unknown" as const);
    this.store.delivered(runId, attempt, outcome);
    if (outcome === "revoked") this.store.revoke(binding, task.id);
  }

  async retry(state: ServerState, runId: string, attempt: number) {
    const saved = this.store.retryable(runId, attempt);
    const task = saved && this.store.get(saved.taskId);
    if (
      this.stopped ||
      this.freeSlots() <= 0 ||
      !saved ||
      !task ||
      !toTelegram(task.delivery) ||
      !sameBinding(task.binding, saved.binding)
    )
      throw new PlanError(STALE);
    const info = this.recipient(state, task);
    if (typeof info === "string" || !this.store.retry(runId, attempt)) throw new PlanError(STALE);
    const job = this.send(info, task, runId, attempt + 1, saved.text);
    this.pending.add(job);
    try {
      await job;
    } finally {
      this.pending.delete(job);
      if (this.automation) state.automations?.execution.wakeReady();
      this.changed(state);
    }
  }

  stop() {
    this.stopped = true;
    this.suggestions.stop();
    this.events.stop();
    this.waiting.clear();
    for (const controller of this.transfers.keys()) controller.abort();
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  canStart(state: ServerState, runtime: SessionRuntime, task: ScheduledTask) {
    // Готовый текст не запускает агента и не забирает решения фоновых задач.
    return (
      this.validContext(state, runtime, task) &&
      (task.kind === "reminder" ||
        (!runtime.hasLiveTasks && !runtime.session.pendingApprovals().length))
    );
  }

  /** Наблюдатель проверяет права независимо от занятости. Готовность к ходу проверяет canStart. */
  validContext(state: ServerState, runtime: SessionRuntime, task: ScheduledTask) {
    if (task.sessionId !== runtime.id || this.manualChecks.get(task)?.() === false) return false;
    const info = session(state, runtime.id);
    const remote = task.origin === "telegram";
    if (
      info.workdir !== runtime.workdir ||
      (remoteSession(info) && !remote) ||
      remote !== (task.access === "telegram")
    )
      return false;
    if (needsBinding(task)) this.route(state, info, runtime, task, task);
    return (
      !this.stopped &&
      state.runtimes.store.matchesSchedule(runtime.state) &&
      !runtime.state.plan &&
      sameContext(runtime, task)
    );
  }

  checkPreviewAccess(
    state: ServerState,
    info: SessionInfo,
    runtime: SessionRuntime,
    rule: EventRule | "suggest",
  ) {
    if (!remoteSession(info)) return;
    if (rule !== "suggest") {
      if (rule.source.type === "signal") return;
      if (rule.source.type !== "file" && rule.condition.type !== "semantic") return;
    }
    const current = session(state, info.id);
    if (!remoteSession(current) || current.workdir !== runtime.workdir)
      throw new PlanError(CHANGED);
    checkTelegramEvent(state, current, runtime, rule, this.address(state, current).id);
  }

  async previewEvent(state: ServerState, id: string, rule: EventRule, signal: AbortSignal) {
    const info = session(state, id);
    const runtime = await runtimeFor(state.runtimes, id, info.workdir);
    if (this.stopped || runtime instanceof Response) throw new PlanError(CHANGED);
    this.checkPreviewAccess(state, info, runtime, rule);
    return this.events.preview(state, info, runtime, rule, signal);
  }

  emitEvent(state: ServerState, id: string, event: PlannerSignal) {
    if (this.stopped) throw new PlanError(CHANGED);
    const accepted = state.log.transaction(() => {
      session(state, id);
      let count = 0;
      const now = Date.now();
      for (const task of this.store.forSession(id)) {
        const { rule } = task;
        if (
          task.state === "active" &&
          rule.type === "event" &&
          rule.source.type === "signal" &&
          rule.source.name === event.name &&
          this.store.emitEvent(task.id, id, event.id, event.text, now, event.name)
        )
          count++;
      }
      return state.automations
        ? count + this.events.emitAutomation(state.log, id, event, now)
        : count;
    });
    if (accepted) {
      this.arm(state);
      state.automations?.execution.wakeReady();
    }
    return accepted;
  }

  async settled() {
    await this.suggestions.settled();
    while (this.pending.size || this.waiting.size)
      await Promise.allSettled([...this.pending, ...this.waiting.values()]);
  }
}

function readable(state: ServerState, id: string) {
  try {
    session(state, id);
    return true;
  } catch {
    return false;
  }
}

export function plannerRoutes(
  app: Hono,
  state: ServerState,
  automationsEnabled: boolean,
  initialLimits?: Limits,
) {
  if (automationsEnabled) {
    state.planner.configureCapacity(state, initialLimits ?? readLimits(state.env));
    const root = "/sessions/:id/automations/legacy/:taskId";
    app.get(`${root}/blockers`, (c) => {
      if (!state.automations) return c.json({ error: "not_found" }, 404);
      try {
        const legacy = new LegacyAutomation(state.automations, c.req.param("id"));
        return c.json(legacy.blockers(c.req.param("taskId"), Number(c.req.query("offset") ?? 0)));
      } catch (e) {
        if (e instanceof AutomationStoreError) return c.json({ error: e.code }, e.status);
        throw e;
      }
    });
    app.get(`${root}/projection`, (c) => {
      const sid = c.req.param("id"),
        task = state.log.planner().get(c.req.param("taskId"));
      if (!task || task.sessionId !== sid || !state.automations || !readable(state, sid))
        return c.json({ error: "not_found" }, 404);
      try {
        state.automations.require(sid);
        const legacy = new LegacyAutomation(state.automations, sid);
        const content = projectLegacy(task);
        try {
          return c.json({ content, revision: task.revision, remainder: legacy.inspect(task.id) });
        } catch {
          return c.json({ content, revision: task.revision, blocked: true });
        }
      } catch {
        return c.json({ error: "not_found" }, 404);
      }
    });
    app.post(`${root}/reverse`, async (c) => {
      if (!state.automations) return c.json({ error: "not_found" }, 404);
      const cmd = LegacyReverse.safeParse(await c.req.json().catch(() => null));
      if (!cmd.success) return c.json({ error: "bad_request" }, 400);
      try {
        const legacy = new LegacyAutomation(state.automations, c.req.param("id"));
        return c.json(legacy.reverse(c.req.param("taskId"), cmd.data));
      } catch (error) {
        if (error instanceof AutomationStoreError)
          return c.json({ error: error.code }, error.status);
        return c.json({ error: "schedule_conflict" }, 409);
      }
    });
    for (const operation of ["baseline", "convert"] as const)
      app.post(`${root}/${operation}`, async (c) => {
        const body = await c.req.json().catch(() => null);
        const grant = LegacyGrant.safeParse(body?.grant);
        if (!grant.success || !Number.isSafeInteger(body?.revision))
          return c.json({ error: "bad_request" }, 400);
        const api = state.automations;
        if (!api) return c.json({ error: "not_found" }, 404);
        try {
          const legacy = new LegacyAutomation(api, c.req.param("id"));
          const id = c.req.param("taskId");
          if (operation === "baseline")
            return c.json({ baseline: await legacy.baseline(id, body.revision, grant.data) });
          return c.json(await legacy.confirm(id, body.revision, grant.data));
        } catch (error) {
          if (error instanceof AutomationStoreError)
            return c.json({ error: error.code }, error.status);
          return c.json({ error: "schedule_conflict" }, 409);
        }
      });
    app.post(`${root}/resolve`, async (c) => {
      if (!state.automations) return c.json({ error: "not_found" }, 404);
      const body = await c.req.json().catch(() => null);
      if (
        !Number.isSafeInteger(body?.revision) ||
        !Number.isSafeInteger(body?.attempt) ||
        // 0 — сверка восстановленной записи с потерянным номером попытки.
        body.attempt < 0 ||
        typeof body.runId !== "string" ||
        !["verified", "abandon"].includes(body.decision)
      )
        return c.json({ error: "bad_request" }, 400);
      try {
        new LegacyAutomation(state.automations, c.req.param("id")).resolve(
          c.req.param("taskId"),
          body.revision,
          body.runId,
          body.attempt,
          body.decision,
        );
        return c.json({ ok: true });
      } catch (e) {
        if (e instanceof AutomationStoreError) return c.json({ error: e.code }, e.status);
        throw e;
      }
    });
  }
  state.planner.suggestions.register(app, state, session);
  app.get("/planner/count", (c) =>
    c.json({
      count: state.log.planner().count((id) => readable(state, id), c.req.query("active") === "1"),
      ...(c.req.query("features") === "1" && { automationsV1: !!state.automations }),
    }),
  );
  app.post("/planner/wake", (c) => {
    state.planner.wake(state);
    return c.json({ ok: true });
  });
  app.get("/planner", (c) => {
    const filter = ScheduleDelivery.optional().safeParse(c.req.query("delivery"));
    if (!filter.success) return c.json({ error: "bad_request" }, 400);
    const channel = filter.data;
    const snapshot = state.log.planner().list();
    state.planner.observeTasks(snapshot.tasks);
    const visible = new Map<string, boolean>();
    function canRead({ sessionId }: { sessionId: string }) {
      if (!visible.has(sessionId)) {
        visible.set(sessionId, readable(state, sessionId));
      }
      return visible.get(sessionId);
    }
    return c.json({
      ...(c.req.query("features") === "1" && { automationsV1: !!state.automations }),
      tasks: snapshot.tasks.filter(
        (task) =>
          (!channel ||
            (task.delivery ?? "local") === channel ||
            (task.delivery === "both" && (channel === "local" || channel === "telegram"))) &&
          canRead(task),
      ),
      history: snapshot.history.filter(
        (run) =>
          (!channel ||
            (channel === "both"
              ? run.deliveries?.local && run.deliveries.telegram
              : run.deliveries
                ? !!run.deliveries[channel]
                : channel === "local")) &&
          canRead(run),
      ),
    });
  });
  app.get("/sessions/:id/schedules", (c) => {
    try {
      session(state, c.req.param("id"));
    } catch {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json({
      tasks: state.planner.observeTasks(state.log.planner().forSession(c.req.param("id"))),
    });
  });
  app.post("/sessions/:id/schedules/preview", async (c) => {
    const parsed = EventRule.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    try {
      return c.json(
        await state.planner.previewEvent(state, c.req.param("id"), parsed.data, c.req.raw.signal),
      );
    } catch (error) {
      return c.json({
        status: "error",
        detail: deliveryError(error, problem(error)),
        examples: [],
      });
    }
  });
  app.post("/sessions/:id/schedules/emit", async (c) => {
    const parsed = PlannerSignal.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    try {
      return c.json({ accepted: state.planner.emitEvent(state, c.req.param("id"), parsed.data) });
    } catch {
      return c.json({ error: "schedule_conflict" }, 409);
    }
  });
  app.post("/sessions/:id/schedules", async (c) => {
    const parsed = ScheduleInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    try {
      const info = session(state, c.req.param("id"));
      const runtime = await runtimeFor(state.runtimes, info.id, info.workdir);
      if (runtime instanceof Response) return runtime;
      return c.json(state.planner.create(state, runtime, parsed.data, "manual"));
    } catch (error) {
      return c.json(
        {
          error: "schedule_invalid",
          detail: deliveryError(error, "Проверьте настройки чата."),
        },
        409,
      );
    }
  });
  app.post("/planner/runs/:id/retry", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!Number.isSafeInteger(body?.attempt) || body.attempt < 1)
      return c.json({ error: "bad_request" }, 400);
    try {
      await state.planner.retry(state, c.req.param("id"), body.attempt);
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "schedule_conflict", detail: STALE }, 409);
    }
  });
  app.post("/planner/:id", async (c) => {
    const parsed = ScheduleChange.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "bad_request" }, 400);
    try {
      await state.planner.change(state, c.req.param("id"), parsed.data);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: "schedule_conflict", detail: deliveryError(error, STALE) }, 409);
    }
  });
}
