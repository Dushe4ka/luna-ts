import { createHash } from "node:crypto";
import { canonicalPath, type Session, type SessionInfo } from "@luna/core";
import {
  ScheduleBinding,
  type ScheduleChange,
  type ScheduleDelivery,
  type ScheduledTask,
} from "@luna/protocol";
import type { ChannelContext } from "../channels/context.ts";
import type { ScheduleTask } from "../extensions/schedule.ts";
import type { ScheduleManagement } from "../extensions/schedule-management.ts";
import type { ServerState } from "./app.ts";
import type { AutomationChannel } from "./automation/access.ts";

/** Непрозрачная привязка владельца. Без токена, chat_id или имени пользователя. */
export interface PlannerBinding {
  threadId?: number | undefined;
  id: string;
  /** Для revoke значение "*" отзывает все проекты привязки. */
  version: string | number;
  historyVersion?: string | undefined;
}

export interface PlannerTarget {
  sessionId: string;
  workdir: string;
  binding: PlannerBinding;
  /** Задача Telegram из общего локального чата. Повторная проверка по версии доступа к чатам. */
  shared?: boolean;
  runId: string;
  /** Повторная проверка прав шага после ожидания очереди транспорта. */
  canSend?: () => boolean;
  /** Подтвердить событие только при фактическом старте агента в менеджере. */
  acceptEvent?: () => void;
  signal: AbortSignal;
}

export interface PlannerResult {
  status: "ok" | "error" | "skipped";
  detail: string;
  /** Только итог этого запуска. Ограниченный агент сам пишет ход в историю сессии. */
  text?: string;
}

export interface TelegramSchedules {
  scheduleTask: ScheduleTask;
  scheduleManagement: ScheduleManagement;
  /** Только для авторизованных команд и кнопок в личке, вне хода модели. */
  list(): ScheduledTask[];
  approve(id: string, revision: number): Promise<ScheduledTask | null>;
  change(id: string, change: ScheduleChange): Promise<ScheduledTask | null>;
}

/** Зависимость может появиться как при сборке контекста, так и внутри list_schedules. */
export interface PlannerHistory {
  readonly historyVersion?: string;
  onHistory?: () => void;
}

export interface PlannerChannels {
  setDelivery(adapter: PlannerDelivery): void;
  telegram(
    state: ServerState,
    session: Session,
    shared?: boolean,
    history?: PlannerHistory,
    threadId?: number,
  ): TelegramSchedules;
  revoke(state: ServerState, binding: PlannerBinding): number;
}

/**
 * planner.setDelivery(adapter) до planner.start(state). Синхронные проверки локальны.
 * При отзыве после смены прав вызвать planner.revoke(state, стараяПривязка).
 * Для отдельного Agent: planner.telegram(state, session) → scheduleTask, scheduleManagement.
 */
export interface PlannerDelivery {
  /** Признак сессии сохраняется и после отзыва. Никаких данных из аргументов модели. */
  origin?(sessionId: string): boolean;
  /** Только действующий адрес с правами на проект. null при запрете или неоднозначности.
   * shared=true требует разрешения на этот чат, edit и отдельной версии той же привязки. */
  resolve(sessionId: string, workdir: string, shared?: boolean): PlannerBinding | null;
  /** Действующее разрешение на историю в чате, начатом в Telegram. */
  historyVersion?(binding: PlannerBinding): string | undefined;
  /** Повторно сверить привязку и права перед сетью. Исключение = исход неизвестен. */
  send(
    target: PlannerTarget & { text: string; attempt: number },
  ): Promise<"sent" | "failed" | "unknown" | "revoked">;
  /** Только отдельный ограниченный Agent, без отправки. Без адаптера запуск запрещён. */
  run?(target: PlannerTarget & { task: ScheduledTask; timeoutMs: number }): Promise<PlannerResult>;
}

export function toTelegram(delivery?: ScheduleDelivery) {
  return delivery === "telegram" || delivery === "both";
}

/** notify управляет только баннером, история сохраняется во всех режимах. */
export function localNotice(task: ScheduledTask) {
  return task.notify && task.delivery !== "telegram" && task.delivery !== "journal";
}

/** Наличие истории у получателя само по себе не делает задачу зависимой от неё. */
export function permitsBinding(required: ScheduleBinding | undefined, current: ScheduleBinding) {
  return (
    !!required &&
    required.id === current.id &&
    required.version === current.version &&
    required.projectKey === current.projectKey &&
    (required.historyVersion === undefined || required.historyVersion === current.historyVersion)
  );
}

export function sameBinding(a: ScheduleBinding | undefined, b: ScheduleBinding | null) {
  return (
    !!b &&
    permitsBinding(a, b) &&
    a?.historyVersion === b.historyVersion &&
    a?.threadId === b.threadId
  );
}

export function remoteSession(info: SessionInfo) {
  return Object.hasOwn(info.meta, "telegram");
}

export function sharedTask(info: SessionInfo, task?: ScheduledTask) {
  return task?.origin === "telegram" && !remoteSession(info);
}

/** До вызова адаптера проверяем политику хоста. Не разрешаем подмену корня симлинком,
 * смену владельца чата или перенос результата на другой проект той же привязки. */
export function resolveBinding(
  state: ServerState,
  adapter: PlannerDelivery | undefined,
  info: SessionInfo,
  shared = false,
): ScheduleBinding | null {
  if (!adapter) return null;
  try {
    if (!state.environment.telegram) return null;
    if (canonicalPath(info.workdir) !== info.workdir) return null;
    const remote = remoteSession(info);
    if ((shared && remote) || (adapter.origin && adapter.origin(info.id) !== remote)) return null;
    const project = adapter.resolve(info.id, info.workdir);
    if (!project || project.version === "*") return null;
    const address = shared ? adapter.resolve(info.id, info.workdir, true) : project;
    // Старый адаптер игнорирует третий аргумент. Доставка в проект сама по себе
    // не разрешает управление расписаниями из Telegram в локальном чате.
    if (
      !address ||
      address.version === "*" ||
      address.id !== project.id ||
      (shared && address.version === project.version)
    )
      return null;
    if (remote) {
      const source = info.meta.telegram;
      if (
        !source ||
        typeof source !== "object" ||
        !("binding" in source) ||
        source.binding !== address.id ||
        ("version" in source && source.version !== address.version) ||
        !("project" in source) ||
        (source.project !== null && source.project !== info.workdir)
      )
        return null;
    }
    // Локальная задача, направленная в Telegram с телефона, закрепляет обе версии.
    // У общего чата с origin=telegram сама version уже является версией истории.
    const historyVersion = shared ? undefined : adapter.historyVersion?.(address);
    return ScheduleBinding.parse({
      id: address.id,
      version: address.version,
      ...(historyVersion !== undefined && { historyVersion }),
      projectKey: createHash("sha256").update(info.workdir).digest("hex"),
    });
  } catch {
    return null;
  }
}

export function needsBinding(task: ScheduledTask) {
  return task.origin === "telegram" || (task.delivery === "telegram" && task.kind === "reminder");
}

export type ChannelPlannerContext = Pick<
  ChannelContext,
  "state" | "binding" | "sessionId" | "scope" | "threadId" | "control" | "allowed" | "scopeFor"
> & { routes: Pick<ChannelContext["routes"], "control" | "grants"> };

/** Текущая привязка проверяется отдельно от прав на конкретный чат в общем списке. */
export function channelGrant(
  ctx: ChannelPlannerContext,
  adapter: PlannerDelivery | undefined,
  info: SessionInfo,
  task?: ScheduledTask,
) {
  const { binding, sessionId, threadId, routes } = ctx;
  if (
    (ctx.control !== "ask" && ctx.control !== "full" && ctx.control !== "session") ||
    !ctx.allowed() ||
    ctx.scope.binding !== binding ||
    routes.control(binding) !== ctx.control ||
    (threadId && info.id !== sessionId) ||
    task?.deliveryIssue
  )
    return null;
  const scope = ctx.scopeFor(info.id);
  if (
    !scope ||
    scope.binding !== binding ||
    !!scope.shared === remoteSession(info) ||
    (info.id === sessionId && scope.version !== ctx.scope.version) ||
    (!scope.shared && !scope.history)
  )
    return null;
  const project = resolveBinding(ctx.state, adapter, info);
  if (!project || project.id !== binding) return null;
  const grant = routes.grants(binding).find((g) => g.version === project.version);
  if (
    !grant?.chatVersion ||
    project.historyVersion !== grant.chatVersion ||
    grant.path !== (scope.project ?? info.workdir) ||
    (scope.shared ? grant.chatVersion : grant.version) !== scope.version
  )
    return null;
  const remote = task ? task.origin === "telegram" : true;
  if (
    task &&
    ((!remote && !scope.shared) ||
      ((remote || task.binding?.threadId !== undefined) && task.binding?.threadId !== threadId))
  )
    return null;
  const address = remote && scope.shared ? resolveBinding(ctx.state, adapter, info, true) : project;
  if (
    !address ||
    (remote && address.version !== scope.version) ||
    ((remote || task?.binding || toTelegram(task?.delivery)) &&
      task &&
      !permitsBinding(task.binding, address))
  )
    return null;
  const editable = scope.project
    ? scope.access === "edit" && !scope.noFiles
    : task?.kind === "reminder" || !task;
  // В общем чате address.version относится к истории. Для фонового решения
  // отдельно фиксируем версию проекта и точную тему исходного сообщения.
  const channel: AutomationChannel = {
    ...project,
    historyVersion: grant.chatVersion,
    threadId,
    shared: !!scope.shared,
    access: scope.access,
    noFiles: !!scope.noFiles,
    control: ctx.control,
  };
  return {
    origin: "telegram" as const,
    channel,
    address,
    editable,
    historyVersion: grant.chatVersion,
    key: JSON.stringify([
      project.id,
      project.projectKey,
      grant.version,
      grant.chatVersion,
      scope.access,
      scope.noFiles,
      ctx.control,
      scope.shared,
      threadId,
    ]),
  };
}
