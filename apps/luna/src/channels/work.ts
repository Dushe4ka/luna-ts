import { randomUUID } from "node:crypto";
import type { IndexedEvent, RunInfo, Session, TaskInfo } from "@luna/core";
import type { TurnEvent } from "@luna/protocol";
import type { ServerState } from "../server/app.ts";
import { decideFromChannel } from "../server/channel-decisions.ts";
import type { ChatScope } from "./agent.ts";
import { decisionText } from "./answers.ts";
import { sensitiveText } from "./attachment.ts";
import { visibleSchedule } from "./channel-planner.ts";
import { clearCommandTickets } from "./command-confirmation.ts";
import { confirmCommand } from "./commands.ts";
import type { ChannelContext } from "./context.ts";
import { safeReply } from "./files.ts";
import { type Button, shortTitle } from "./menu.ts";
import { ChannelQuestions } from "./questions.ts";
import { canManageQueue } from "./queue.ts";
import { label as projectLabel } from "./routes.ts";

const MAX_BUTTONS = 192;
const MAX_WATCHES = 32;
const MAX_GUIDANCE = 1500;
const PAGE = 8;
const stale = "Запуск или права изменились. Откройте /tasks заново.";
const commands = new Set([
  "/agent",
  "/tasks",
  "/open",
  "/status",
  "/stop",
  "/steer",
  "/watch",
  "/unwatch",
  "/approve",
  "/reject",
]);
const statuses = {
  running: "В работе",
  queued: "В очереди",
  waiting: "Ждёт решения",
  done: "Завершено",
  cancelled: "Остановлено",
  failed: "Ошибка. Подробности в Luna.",
};

interface Target {
  id: string;
  runId: string;
  version: string;
  history: string;
}

type Action =
  | { kind: "agent"; id: string; created: number; revision: string; text: string | null }
  | { kind: "stop" }
  | { kind: "steer"; text: string }
  | { kind: "call"; call: string; request: number | TurnEvent };

interface Ticket {
  context: ChannelContext;
  target: Target;
  command: string;
  action?: Action | undefined;
  expires: number;
}

type Watch = { context: ChannelContext; target: Target };
interface Local {
  target: Target;
  scope: ChatScope;
  run: RunInfo | null;
  tasks: TaskInfo[];
  outside: TurnEvent[];
}

/** Render only known actions, without paths, raw arguments or model text. */
export function progress(events: IndexedEvent[]) {
  let step = "";
  let count = 0;
  for (const e of events) {
    if (e.event === "tool_finished") {
      count++;
      step = "";
    }
    if (e.event === "tool_started") {
      switch (e.name) {
        case "read_file":
        case "read_attachment":
          step = "Читаю файл";
          break;
        case "grep":
        case "glob":
        case "search_documents":
          step = "Ищу материалы";
          break;
        case "execute":
          step = "Выполняю команду";
          break;
        case "write_file":
        case "edit_file":
          step = "Записываю изменения";
          break;
        case "task":
          step = "Жду исполнителя";
          break;
        default:
          step = "Выполняю действие";
      }
    }
  }
  return [step, count ? `Выполнено действий — ${count}` : ""].filter(Boolean).join(" · ");
}

function statusText({ run, outside }: Local) {
  if (outside.length || run?.status === "waiting") return statuses.waiting;
  return run?.finished === null ? statuses[run.status] : "В фоне";
}

function editable(scope: ChatScope) {
  return !!scope.project && scope.access === "edit" && !scope.noFiles;
}

function watchKey(ctx: ChannelContext, id: string) {
  return JSON.stringify([ctx.binding, ctx.threadId, id]);
}

// RunInfo.text объединяет шаги, включая текст перед вызовами инструментов.
function result(events: IndexedEvent[]) {
  let step = "";
  let answer = "";
  for (const event of events) {
    if (event.event === "text_delta" && step.length < 4096)
      step += event.text.slice(0, 4096 - step.length);
    if (event.event === "usage_delta") {
      answer = step;
      step = "";
    }
    if (
      event.event === "tool_started" ||
      event.event === "tool_finished" ||
      event.event === "approval_needed"
    ) {
      step = "";
      answer = "";
    }
  }
  const text = (step || answer).trim();
  return !text || sensitiveText(text) ? "Откройте результат в Luna." : safeReply(text);
}

/** Только ходы локального менеджера. Очередью канала и расписаниями управляет шлюз. */
export class ChannelWork {
  private readonly tickets = new Map<string, Ticket>();
  private readonly watches = new Map<string, Watch>();
  private readonly guidance = new Map<string, Watch & { session: Session; text: string }>();
  private unsubscribe?: (() => void) | undefined;

  constructor(
    private readonly state: ServerState,
    private readonly questions = new ChannelQuestions(),
  ) {}

  revoke(binding: string): void {
    this.questions.clear(binding);
    clearCommandTickets(this.state, binding);
    for (const [id, item] of this.guidance) if (item.context.binding === binding) this.withdraw(id);
    for (const [key, watch] of this.watches)
      if (watch.context.binding === binding) this.watches.delete(key);
    for (const [token, ticket] of this.tickets)
      if (ticket.context.binding === binding) this.tickets.delete(token);
  }

  stop(): void {
    this.questions.clear();
    clearCommandTickets(this.state);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.tickets.clear();
    this.watches.clear();
    for (const id of this.guidance.keys()) this.withdraw(id);
  }

  private target(
    ctx: ChannelContext,
    id: string,
    expected?: Target,
    finished = false,
    agent = false,
  ): Local | undefined {
    if (
      (ctx.threadId !== undefined && id !== ctx.sessionId) ||
      this.state.runtimes.deleting.has(id) ||
      !ctx.allowed()
    )
      return;
    const run = this.state.manager.get(id);
    const runId = run?.runId ?? "";
    if (
      (run && !runId) ||
      (run?.telegram &&
        !(
          id === ctx.sessionId &&
          // После отправки ответа шлюз освобождает channelRun. Фоновые поручения
          // остаются в ActivityTracker этого чата и проверяются по собственному ID.
          (ctx.channelRun === runId || (agent && run.finished !== null)) &&
          (agent ||
            ctx.command === "/steer" ||
            (expected && ["/approve", "/reject"].includes(ctx.command)))
        )) ||
      run?.scheduled ||
      (expected && expected.runId !== runId)
    )
      return;
    const scope = ctx.scopeFor(id);
    if (
      !scope ||
      scope.binding !== ctx.binding ||
      (id === ctx.sessionId &&
        (scope.version !== ctx.scope.version ||
          scope.project !== ctx.scope.project ||
          scope.access !== ctx.scope.access ||
          (!ctx.scope.shared && !ctx.scope.history)))
    )
      return;
    // У чата компьютера сама версия маршрута — разрешение на историю.
    // У чата бота разрешение на локальные ходы отзывается отдельно.
    const history = scope.shared
      ? scope.version
      : scope.history &&
        ctx.routes.grants(ctx.binding).find((g) => g.version === scope.version)?.chatVersion;
    if (
      !history ||
      (expected && (expected.version !== scope.version || expected.history !== history))
    )
      return;
    const runtime = this.state.runtimes.peek(id);
    const tasks = runtime?.background.list(id).filter((t) => t.finished === null) ?? [];
    const outside = runtime?.pendingOutOfTurn() ?? [];
    if (
      !agent &&
      !tasks.length &&
      !outside.length &&
      (!run || (!finished && run.finished !== null))
    )
      return;
    const target = { id, runId, version: scope.version, history };
    return { target, scope, run, tasks, outside };
  }

  private title(id: string) {
    const info = this.state.log.info(id);
    return info && !sensitiveText(info.title) ? shortTitle(info.title, "Чат Luna") : "Чат Luna";
  }

  private ticket(context: ChannelContext, target: Target, command: string, action?: Action) {
    const now = Date.now();
    for (const [key, item] of this.tickets) {
      if (item.expires > now && this.tickets.size < MAX_BUTTONS) break;
      this.tickets.delete(key);
    }
    const token = `w${randomUUID().replaceAll("-", "")}`;
    this.tickets.set(token, { context, target, command, action, expires: now + 120_000 });
    return token;
  }

  private take(ctx: ChannelContext) {
    const ticket = this.tickets.get(ctx.arg);
    if (!ticket) return;
    const original = ticket.context;
    if (
      original.binding !== ctx.binding ||
      original.threadId !== ctx.threadId ||
      (original.sessionId !== ctx.sessionId && ctx.command !== "/unwatch") ||
      original.control !== ctx.control ||
      (ticket.command !== ctx.command && !(ticket.action && ctx.command === "/reject"))
    )
      return;
    this.tickets.delete(ctx.arg);
    if (ticket.expires > Date.now() && original.allowed()) return ticket;
  }

  private list(ctx: ChannelContext, page: number) {
    const lines: string[] = [];
    const buttons: Button[] = [];
    const ids = new Set(
      ctx.threadId === undefined ? this.state.manager.liveSessions() : [ctx.sessionId],
    );
    if (ctx.threadId === undefined) {
      for (const rt of this.state.runtimes.all())
        if (rt.background.liveCount || rt.pendingOutOfTurn().length) ids.add(rt.id);
    }
    let count = 0;
    for (const id of ids) {
      const current = this.target(ctx, id);
      if (!current || ++count <= (page - 1) * PAGE) continue;
      if (lines.length === PAGE) {
        buttons.push({ label: "Дальше ›", data: `/tasks ${page + 1}` });
        break;
      }
      const title = `${this.title(id)} · ${projectLabel(current.scope.project)}`;
      lines.push(`${lines.length + 1}. ${title} · ${statusText(current)}`);
      buttons.push({
        label: `${lines.length} · ${title}`,
        data: `/status ${this.ticket(ctx, current.target, "/status")}`,
      });
    }
    if (!lines.length && page === 1) return false;
    if (page > 1) buttons.push({ label: "‹ Назад", data: `/tasks ${page - 1}` });
    buttons.push({ label: "Задачи Telegram", data: "/tasks telegram" });
    if (ctx.allowed()) ctx.reply(["На компьютере", ...lines].join("\n"), buttons, ctx.sessionId);
    return true;
  }

  private pending({ target: { id }, run, outside }: Local) {
    const waiting = new Set(this.state.runtimes.peek(id)?.session.pendingApprovals());
    const calls = new Map<
      string,
      { request: number | TurnEvent; description: string; question?: Record<string, unknown> }
    >();
    if (waiting.size) {
      const add = (event: TurnEvent, key: number | TurnEvent) => {
        if (event.event !== "approval_needed") return;
        for (const request of event.value.action_requests) {
          if (!waiting.has(request.call_id)) continue;
          if (request.name === "ask_user") {
            calls.set(request.call_id, { request: key, description: "", question: request.args });
            continue;
          }
          const description = decisionText(request);
          if (
            ((!request.description.trim() || request.description.endsWith("…")) &&
              description === `${request.name} · ${request.description}`) ||
            description.length > 900 ||
            (request.name === "change_schedule"
              ? !visibleSchedule(description)
              : sensitiveText(description) || safeReply(description) !== description)
          ) {
            calls.delete(request.call_id);
            continue;
          }
          calls.set(request.call_id, { request: key, description });
        }
      };
      if (run?.status === "waiting")
        for (const event of this.state.manager.events(id)) add(event, event.index);
      // У фонового вызова нет index менеджера. Повтор с тем же call_id заменяет объект.
      for (const event of outside) add(event, event);
    }
    return calls;
  }

  private decision(ctx: ChannelContext, target: Target, action: Action, label: string): Button[] {
    const token = this.ticket(ctx, target, "/approve", action);
    return [
      { label, data: `/approve ${token}`, row: "actions" },
      { label: "Отклонить", data: `/reject ${token}`, row: "actions" },
    ];
  }

  private agent(ctx: ChannelContext, ticket?: Ticket) {
    const id = ctx.sessionId;
    const respond = (text: string, buttons: Button[] = []) => {
      if (ctx.allowed()) ctx.reply(safeReply(text), buttons, id);
      return true;
    };
    const expired = "Исполнитель или права изменились. Откройте /agent заново.";
    const local = this.target(ctx, id, ticket?.target, false, true);
    const runtime = this.state.runtimes.peek(id);
    if (!local || !runtime)
      return respond(ticket ? expired : "Нет доступных исполнителей в этом чате.");
    const { activity } = runtime;
    const action = ticket?.action;
    const active = activity
      .snapshot()
      .map((run, index) => ({ run, number: index + 1 }))
      .filter(
        ({ run }) =>
          run.sessionId === id &&
          (run.status === "running" || run.status === "queued") &&
          (!local.run?.telegram || local.run.finished === null || run.background),
      );
    const title = ({ run, number }: (typeof active)[number]) => {
      const name = run.assignment?.name || run.name;
      const label =
        sensitiveText(name) || safeReply(name) !== name
          ? "Исполнитель"
          : shortTitle(name, "Исполнитель");
      return `№${number} · ${label} · ${run.status === "queued" ? statuses.queued : statuses.running} · шагов ${run.steps}`;
    };
    const canChange = () =>
      editable(local.scope) &&
      !ctx.scope.noFiles &&
      (runtime.binding()?.record.spec.capabilities.includes("write") ?? true);
    if (action?.kind === "agent") {
      if (ctx.command === "/reject") return respond("Отменено.");
      if (
        !canChange() ||
        runtime.accessRevision !== action.revision ||
        !active.some(({ run }) => run.id === action.id && run.createdAt === action.created)
      )
        return respond(expired);
      if (action.text === null)
        return respond(activity.stop(action.id) ? "Останавливаю исполнителя." : expired);
      const sent = activity.chat(action.id, action.text);
      return respond(sent && sent !== "read_only" ? "Уточнение передано исполнителю." : expired);
    }
    if (!active.length) return respond("В этом чате нет активных исполнителей.");
    // Номер сохраняется при завершении соседних запусков. Кнопка привязана к ID запуска.
    const page = /^page ([1-9]\d{0,5})$/.exec(ctx.arg);
    if (!ctx.arg || page) {
      const offset = (Number(page?.[1] ?? 1) - 1) * PAGE;
      const items = active.slice(offset, offset + PAGE);
      if (!items.length) return respond(expired);
      const more = active.length > offset + PAGE ? `Дальше — /agent page ${offset / PAGE + 2}` : "";
      return respond(
        [
          "Исполнители этого чата",
          ...items.map(title),
          `Открыть переписку — /agent ${items[0]?.number}`,
          more,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
    const match = /^([1-9]\d{0,8})(?:\s+([\s\S]+))?$/.exec(ctx.arg);
    const selected = active.find((item) => item.number === Number(match?.[1]));
    if (!selected) return respond(expired);
    const { run, number } = selected;
    const message = match?.[2]?.trim();
    const chat = activity.chat(run.id);
    if (!message) {
      const lines = [title(selected)];
      if (chat && chat !== "read_only") {
        for (const { role, text } of chat.messages.filter((m) => m.role !== "activity").slice(-4)) {
          const body =
            sensitiveText(text) || safeReply(text) !== text
              ? "Смотрите в Luna."
              : text.slice(0, 550).toWellFormed();
          lines.push(
            `${role === "assistant" ? "Ответ" : role === "task" ? "Задача" : "Вы"} · ${body}`,
          );
        }
        if (canChange() && chat.canSend) lines.push(`Уточнить — /agent ${number} текст`);
      }
      if (canChange()) lines.push(`Остановить — /agent ${number} stop`);
      return respond(lines.join("\n"));
    }
    if (!canChange())
      return respond("Для управления нужны права на правки проекта и доступ к чату.");
    const stop = message === "stop";
    if (!stop && (!chat || chat === "read_only" || !chat.canSend))
      return respond("Исполнитель не принимает уточнения.");
    if (message.length > MAX_GUIDANCE || sensitiveText(message) || safeReply(message) !== message)
      return respond("Передайте уточнение в Luna на компьютере.");
    const prompt = stop ? "Остановить исполнителя?" : `Передать уточнение?\n${message}`;
    return respond(
      `${title(selected)}\n${prompt}`,
      this.decision(
        ctx,
        local.target,
        {
          kind: "agent",
          id: run.id,
          created: run.createdAt,
          revision: runtime.accessRevision,
          text: stop ? null : message,
        },
        stop ? "Остановить" : "Передать",
      ),
    );
  }

  private status(ctx: ChannelContext, current: Local) {
    const { target, run, scope, tasks, outside } = current;
    const lines = [
      `${this.title(target.id)} · ${projectLabel(scope.project)}`,
      statusText(current),
    ];
    if (run?.status === "running") {
      const summary = progress(this.state.manager.events(target.id));
      if (summary) lines.push(summary);
    }
    for (const task of tasks.slice(0, 3)) {
      const label = sensitiveText(task.label)
        ? "Фоновая задача"
        : shortTitle(task.label, "Фоновая задача");
      lines.push(`${safeReply(label)} · ${statuses[task.status]}`);
    }
    const buttons: Button[] = [];
    if (!ctx.threadId && target.id !== ctx.sessionId)
      buttons.push({ label: "Перейти в чат", data: `/open ${this.ticket(ctx, target, "/open")}` });
    if ((run?.status === "waiting" || outside.length) && canManageQueue(scope)) {
      const calls = this.pending(current);
      for (const [id, item] of calls) {
        // Из /tasks другого чата сначала переходим в него. Персональный чат
        // принимает ответы, но никогда не получает права на операции проекта.
        if (item.question ? target.id !== ctx.sessionId : !editable(scope)) calls.delete(id);
      }
      let n = 0;
      for (const [call, { request, description, question }] of [...calls].slice(0, 3)) {
        if (question) {
          const runtime = this.state.runtimes.peek(target.id);
          if (!runtime) return;
          const card = this.questions.open(
            {
              binding: ctx.binding,
              threadId: ctx.threadId,
              sessionId: ctx.sessionId,
              title: this.title(target.id),
              live: () => {
                const now = this.target(ctx, target.id, target);
                if (
                  !now ||
                  !canManageQueue(now.scope) ||
                  this.state.runtimes.peek(target.id) !== runtime
                )
                  return false;
                const pending = this.pending(now).get(call);
                return pending?.request === request && !!pending.question;
              },
              finish: (answer) => {
                decideFromChannel(runtime.session, call, answer);
                runtime.answered(call);
              },
            },
            question,
          );
          if (card) {
            ctx.reply(card.text, card.buttons, target.id, card.permitted);
            return;
          }
          lines.push("Ответьте на вопрос в Luna на компьютере.");
          continue;
        }
        n++;
        lines.push(`№${n} · ${description}`);
        const pair = this.decision(
          ctx,
          target,
          { kind: "call", call, request },
          "Разрешить один раз",
        );
        if (calls.size > 1) for (const b of pair) b.label += ` №${n}`;
        buttons.push(...pair);
      }
      if (!calls.size) lines.push("Проверьте запрос в Luna на компьютере.");
    }
    if (run?.finished === null) {
      buttons.push({ label: "Обновить", data: `/status ${this.ticket(ctx, target, "/status")}` });
      const watching = this.watches.has(watchKey(ctx, target.id));
      const command = watching ? "/unwatch" : "/watch";
      buttons.push({
        label: watching ? "Не присылать итог" : "Прислать итог",
        data: `${command} ${this.ticket(ctx, target, command)}`,
      });
      if (editable(scope))
        buttons.push({
          label: "Остановить",
          data: `/stop ${this.ticket(ctx, target, "/stop")}`,
          style: "danger",
        });
    }
    if (ctx.allowed()) ctx.reply(lines.join("\n"), buttons, target.id);
  }

  private completed(ctx: ChannelContext, run: RunInfo, watched: boolean) {
    const id = run.sessionId;
    if (!watched) {
      // Не перекрываем более свежий ответ телефона или его очередь в этой теме.
      const job = this.state.log.channels().latest(ctx.binding, id, ctx.threadId ?? null);
      if (
        job &&
        (job.received >= run.started * 1000 ||
          ["queued", "starting", "running", "sending"].includes(job.state))
      )
        return false;
    }
    const events = this.state.manager.events(id);
    const started = events.find((e) => e.event === "turn_started");
    if (
      !watched &&
      run.status === "done" &&
      (!started || !ctx.routes.visibleResult(ctx.binding, id, started.turn_id))
    )
      return false;
    const answer = run.status === "done" ? result(events) : "";
    const text = [this.title(id), statuses[run.status], answer].filter(Boolean).join("\n");
    if (ctx.allowed() && this.state.manager.get(id) === run) ctx.reply(safeReply(text), [], id);
    return true;
  }

  private listen() {
    this.unsubscribe ??= this.state.manager.onChange((run) => {
      if (!run.runId) return;
      const queued = this.guidance.get(run.runId);
      if (
        queued &&
        (run.finished !== null ||
          !queued.session.hasQueuedInput ||
          !this.target(queued.context, queued.target.id, queued.target))
      )
        this.withdraw(run.runId);
      for (const [key, watch] of this.watches) {
        const { context, target } = watch;
        if (target.id !== run.sessionId) continue;
        if (target.runId !== run.runId || !context.allowed()) {
          this.watches.delete(key);
          continue;
        }
        if (run.finished === null) {
          // onChange вызывается перед записью approval_needed в буфер менеджера.
          if (run.status === "waiting")
            queueMicrotask(() => {
              if (this.watches.get(key) !== watch || run.status !== "waiting") return;
              const current = this.target(context, target.id, target);
              if (current) this.status(context, current);
            });
          continue;
        }
        this.watches.delete(key);
        if (this.target(context, target.id, target, true)?.run === run)
          this.completed(context, run, true);
      }
    });
  }

  // Session.queue переживает конец хода. Не оставляем телефонное уточнение следующему запуску.
  private withdraw(runId: string) {
    const item = this.guidance.get(runId);
    this.guidance.delete(runId);
    if (!item?.session.hasQueuedInput) return;
    const queued = item.session.drainQueue();
    if (queued[0] === item.text) {
      queued.shift();
      const steering = this.state.manager.steeringFor(item.session.id, runId);
      if (steering) steering.pending = false;
    }
    for (const text of queued) item.session.queue(text);
  }

  private apply(ctx: ChannelContext, target: Target, action: Exclude<Action, { kind: "agent" }>) {
    const current = this.target(ctx, target.id, target);
    if (
      !current ||
      !editable(current.scope) ||
      (action.kind !== "call" && current.run?.finished !== null)
    )
      return stale;
    if (action.kind === "stop")
      return this.state.manager.cancel(target.id) ? "Останавливаю задачу." : stale;
    const runtime = this.state.runtimes.peek(target.id);
    if (!runtime) return stale;
    if (action.kind === "steer") {
      if (runtime.session.hasQueuedInput) return "Уточнение уже ждёт следующего шага.";
      this.listen();
      // Отличаем от одноимённого уточнения, отправленного из Desktop после чтения очереди.
      const text = `Уточнение из Telegram\n${action.text}`;
      this.guidance.set(target.runId, {
        context: ctx,
        target,
        session: runtime.session,
        text,
      });
      const steering = this.state.manager.steeringFor(target.id, target.runId);
      if (!steering?.canSend) {
        this.guidance.delete(target.runId);
        return "Уточнение не принято. Дождитесь следующего шага или отправьте его отдельным сообщением.";
      }
      steering.pending = true;
      runtime.session.queue(text);
      return "Уточнение поставлено в очередь на следующий шаг этого запуска.";
    }
    const pending = this.pending(current).get(action.call);
    if (!pending || pending.question || pending.request !== action.request) return stale;
    try {
      decideFromChannel(runtime.session, action.call, {
        type: ctx.command === "/approve" ? "approve" : "reject",
      });
      runtime.answered(action.call);
      return ctx.command === "/approve" ? "Разрешено один раз." : "Отклонено.";
    } catch {
      return stale;
    }
  }

  async command(ctx: ChannelContext): Promise<boolean> {
    const { command, arg } = ctx;
    if (
      (ctx.control !== "ask" && ctx.control !== "full" && ctx.control !== "session") ||
      !commands.has(command) ||
      (command === "/stop" && /^-?\d+$/.test(arg)) ||
      (command === "/tasks" && arg && !/^[1-9]\d{0,4}$/.test(arg))
    )
      return false;
    if (ctx.state !== this.state || !ctx.allowed()) return true;
    if (command === "/agent") return this.agent(ctx);
    if (command === "/tasks") return this.list(ctx, Number(arg || "1"));
    const decision = command === "/approve" || command === "/reject";
    if (decision) {
      const confirmation = confirmCommand(ctx);
      if (confirmation) return confirmation;
    }
    const fromButton = decision || (command !== "/steer" && !!arg);
    const ticket = fromButton ? this.take(ctx) : undefined;
    const id = ticket?.target.id ?? ctx.sessionId;
    const reply = (text: string, buttons: Button[] = []) => {
      if (ctx.allowed()) ctx.reply(text, buttons, id);
      return true;
    };
    if (fromButton && !ticket) return reply(stale);
    if (ticket?.action?.kind === "agent") return this.agent(ctx, ticket);
    const current = this.target(
      ctx,
      id,
      ticket?.target,
      (!fromButton && command === "/status") || command === "/open",
    );
    if (command === "/open") {
      if (
        !ticket ||
        !current ||
        ctx.threadId ||
        !ctx.routes.chooseTask(ctx.binding, id, current.scope.version)
      )
        return reply(stale);
      return reply(`Открыт чат «${this.title(id)}» · ${projectLabel(current.scope.project)}`, [
        { label: "Статус", data: "/status" },
        { label: "История", data: "/history" },
      ]);
    }
    if (!current || (command !== "/status" && !decision && current.run?.finished !== null)) {
      if (!fromButton && (command === "/status" || command === "/stop")) return false;
      return reply("Нет доступного запуска на компьютере.");
    }
    const { target, scope } = current;
    if (command === "/status") {
      if (
        current.run &&
        current.run.finished !== null &&
        !current.tasks.length &&
        !current.outside.length
      )
        return this.completed(ctx, current.run, false);
      this.status(ctx, current);
      return true;
    }
    if (command === "/watch" || command === "/unwatch") {
      const key = watchKey(ctx, id);
      if (command === "/unwatch") {
        this.watches.delete(key);
        return reply("Итог этого запуска сюда не придёт.");
      }
      if (!this.watches.has(key) && this.watches.size >= MAX_WATCHES)
        return reply("Слишком много подписок. Отмените ненужные через /unwatch.");
      this.listen();
      this.watches.set(key, { context: ctx, target });
      return reply("Пришлю итог этого запуска сюда.", [
        { label: "Не присылать итог", data: `/unwatch ${this.ticket(ctx, target, "/unwatch")}` },
      ]);
    }
    if (!editable(scope))
      return reply("Для управления нужен доступ к правкам проекта и его чатам.");
    if (decision) {
      if (!ticket?.action) return reply(stale);
      if (command === "/reject" && ticket.action.kind !== "call") return reply("Отменено.");
      return reply(this.apply(ctx, target, ticket.action));
    }
    if (command === "/steer" && (!arg || arg.length > MAX_GUIDANCE))
      return reply(`Напишите /steer и уточнение до ${MAX_GUIDANCE} символов.`);
    const action: Action = command === "/stop" ? { kind: "stop" } : { kind: "steer", text: arg };
    if (
      ctx.control === "full" ||
      (ctx.control === "session" && this.state.runtimes.peek(target.id)?.access() === "full")
    )
      return reply(this.apply(ctx, target, action));
    const prompt = action.kind === "stop" ? "Остановить задачу?" : `Передать уточнение?\n${arg}`;
    if (sensitiveText(prompt) || safeReply(prompt) !== prompt)
      return reply("Передайте уточнение в Luna на компьютере.");
    return reply(`${this.title(id)}\n${prompt}`, this.decision(ctx, target, action, "Подтвердить"));
  }
}
