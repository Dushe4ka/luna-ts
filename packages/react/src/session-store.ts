/**
 * Состояние ленты одной сессии, не зависящее от рендерера: перенос `_LiveReply`,
 * `render_history` и обработки событий `ChatPane` из Python TUI (`luna/tui/chat.py`).
 *
 * Хранилище совместимо с `useSyncExternalStore`: `getSnapshot` отдаёт тот же неизменяемый
 * объект, пока ничего не менялось, а подписчики уведомляются через {@link Scheduler} не чаще
 * раза за «кадр».
 */

import { type LunaClient, ServerError, type WireDecision, type WireImage } from "@luna/client";
import {
  type ApprovalRequest,
  addUsage,
  assertNever,
  emptyUsage,
  NOTICE_LEVELS,
  type NoticeLevel,
  type TurnEvent,
  type Usage,
} from "@luna/protocol";
import { frameScheduler, type Scheduler } from "./scheduler.ts";

/** Элемент ленты. */
export type Item =
  | { kind: "user"; id: string; text: string }
  | { kind: "assistant"; id: string; text: string; done: boolean }
  | {
      kind: "tool";
      id: string;
      callId: string;
      name: string;
      preview: string;
      status: "running" | "ok" | "failed";
      detail: string;
    }
  | { kind: "notice"; id: string; level: NoticeLevel; text: string }
  /** Ответы slash-команд, справка, ошибки загрузки. */
  | { kind: "system"; id: string; text: string };

/** Снимок состояния сессии для рендера. */
export interface SessionView {
  items: readonly Item[];
  busy: boolean;
  /** Последняя непустая строка рассуждений модели. */
  thought: string;
  approvals: readonly ApprovalRequest[];
  usage: Usage | null;
  cost: number | null;
  todos: readonly Record<string, unknown>[];
  error: string | null;
}

/** Методы клиента, нужные хранилищу; тесты подставляют объект без HTTP. */
export type SessionClient = Pick<
  LunaClient,
  "send" | "decide" | "cancel" | "history" | "attach" | "runCommand"
>;

export interface SessionStoreOptions {
  client: SessionClient;
  sessionId: string;
  workdir: string;
  /** По умолчанию — таймер на ~33 мс ({@link frameScheduler}). */
  scheduler?: Scheduler;
}

/** Деталь инструмента, оставшегося незаконченным, когда ход оборвался. */
const INTERRUPTED = "прервано";

/** Русское множественное число слова «сообщение» (Python `_messages_word`). */
export function messagesWord(n: number): string {
  if (n % 10 === 1 && n % 100 !== 11) return "сообщение";
  if (n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14)) return "сообщения";
  return "сообщений";
}

/** Текст ошибки для пользователя. */
function errorText(err: unknown): string {
  if (err instanceof ServerError) return err.message;
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

const isNoticeLevel = (value: unknown): value is NoticeLevel =>
  typeof value === "string" && (NOTICE_LEVELS as readonly string[]).includes(value);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Результат фоновой задачи в уведомлении (Python `LunaApp._VERBS`). */
const BACKGROUND_VERBS = { done: "завершена", failed: "ошибка" } as const;

export class SessionStore {
  readonly sessionId: string;
  private readonly client: SessionClient;
  private readonly workdir: string;
  private readonly scheduler: Scheduler;
  private readonly listeners = new Set<() => void>();

  private items: Item[] = [];
  private busy = false;
  private thoughtText = "";
  private thought = "";
  private approvals: ApprovalRequest[] = [];
  private usage: Usage | null = null;
  private cost: number | null = null;
  private todos: readonly Record<string, unknown>[] = [];
  private error: string | null = null;

  /** Индекс в `items` незакрытого блока ассистента. */
  private openAssistant: number | null = null;
  /** Индексы в `items` идущих инструментов по `call_id`. */
  private readonly running = new Map<string, number>();
  /** Usage текущего хода, собранный из `usage_delta`. */
  private turnUsage: Usage = emptyUsage();
  /** Последний увиденный `index` события запуска (`attach({ after })`). */
  private lastIndex = -1;
  /** Фоновые задачи, о которых уже сообщено (сообщается один раз). */
  private readonly announced = new Set<string>();

  private nextId = 0;
  private snapshot: SessionView;
  private dirty = false;
  private cancelFrame: (() => void) | null = null;
  private turnAbort: AbortController | null = null;
  private disposed = false;

  constructor(opts: SessionStoreOptions) {
    this.client = opts.client;
    this.sessionId = opts.sessionId;
    this.workdir = opts.workdir;
    this.scheduler = opts.scheduler ?? frameScheduler;
    this.snapshot = this.build();
  }

  /** Текущий снимок; тот же объект, пока ничего не изменилось. */
  getSnapshot = (): SessionView => {
    if (this.dirty) {
      this.dirty = false;
      this.snapshot = this.build();
    }
    return this.snapshot;
  };

  /** Подписка на изменения; возвращает отписку. */
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** Заменить ленту историей сессии (перенос `load_history` / `render_history`). */
  async loadHistory(): Promise<void> {
    let messages: Record<string, unknown>[];
    try {
      messages = await this.client.history(this.sessionId, this.workdir);
    } catch (err) {
      this.resetFeed();
      this.push({ kind: "system", id: this.id(), text: `⚠ ${errorText(err)}` });
      return;
    }
    this.resetFeed();
    for (const m of messages) this.items.push(this.historyItem(m));
    this.changed();
  }

  /** Отправить сообщение и стримить ход в ленту. */
  async send(text: string, opts: { images?: WireImage[] } = {}): Promise<void> {
    if (this.busy) {
      this.push({
        kind: "notice",
        id: this.id(),
        level: "warn",
        text: "Дождитесь окончания ответа.",
      });
      return;
    }
    this.push({ kind: "user", id: this.id(), text });
    this.busy = true;
    this.error = null;
    this.turnUsage = emptyUsage();
    const abort = new AbortController();
    this.turnAbort = abort;
    try {
      const stream = this.client.send(this.sessionId, text, {
        workdir: this.workdir,
        signal: abort.signal,
        ...(opts.images ? { images: opts.images } : {}),
      });
      for await (const event of stream) {
        if (this.disposed) break;
        this.track(event);
        this.apply(event);
      }
    } catch (err) {
      this.fail(errorText(err));
    } finally {
      if (this.turnAbort === abort) this.turnAbort = null;
      this.finishTurn();
    }
  }

  /** Отменить идущий ход. Без хода ничего не делает. */
  async cancel(): Promise<void> {
    if (!this.busy) return;
    try {
      await this.client.cancel(this.sessionId);
    } catch (err) {
      this.fail(errorText(err));
    }
  }

  /** Ответить на подтверждение; решённый запрос уходит из `approvals`. */
  async decide(callId: string, decision: WireDecision): Promise<void> {
    try {
      await this.client.decide(this.sessionId, callId, decision);
    } catch (err) {
      // не доставлено: запрос остаётся, его можно решить снова
      this.push({
        kind: "notice",
        id: this.id(),
        level: "warn",
        text: `Решение не принято: ${errorText(err)}`,
      });
      return;
    }
    this.dropApproval(callId);
  }

  /**
   * Следить за событиями сессии вне хода (`attach`): подтверждения фоновых субагентов и
   * запусков, конец фоновых задач. Текст и инструменты чужого запуска в ленту не идут
   * (как `ChatPane._watch`). Заканчивается с концом потока или по `signal`.
   */
  async watchOutOfTurn(signal: AbortSignal): Promise<void> {
    if (this.busy || signal.aborted) return;
    try {
      const stream = this.client.attach(this.sessionId, { after: this.lastIndex, signal });
      for await (const event of stream) {
        if (this.disposed) break;
        this.track(event);
        this.applyOutOfTurn(event);
      }
    } catch {
      // Python тоже глотает ServerError наблюдателя: следующий attach попробует снова
    }
  }

  /** Применить одно событие хода к состоянию (редьюсер). */
  apply(event: TurnEvent): void {
    switch (event.event) {
      case "turn_started":
        this.turnUsage = emptyUsage();
        return;
      case "reload_requested":
        // Python TUI его не показывает: перечитывает конфигурацию сервер
        return;
      case "text_delta":
        this.dropThought();
        this.write(event.text);
        break;
      case "thinking_delta":
        this.addThought(event.text);
        break;
      case "tool_started":
        this.dropThought();
        this.closeAssistant();
        this.dropApproval(event.call_id);
        this.running.set(event.call_id, this.items.length);
        this.items.push({
          kind: "tool",
          id: this.id(),
          callId: event.call_id,
          name: event.name,
          preview: event.args_preview,
          status: "running",
          detail: "",
        });
        break;
      case "tool_finished":
        this.dropApproval(event.call_id);
        this.finishTool(event.call_id, event.ok, event.detail);
        break;
      case "approval_needed":
        this.addApprovals(event.value.action_requests);
        break;
      case "todos":
        this.todos = event.todos;
        break;
      case "notice":
        this.notice(event.level, event.text);
        break;
      case "usage_delta":
        this.turnUsage = addUsage(this.turnUsage, event.usage);
        this.usage = this.turnUsage;
        break;
      case "compacted":
        this.notice("info", `история сжата: ${event.removed} ${messagesWord(event.removed)}`);
        break;
      case "background_done":
        this.backgroundDone(event.handle, event.ok);
        return;
      case "turn_done":
        this.closeAssistant();
        this.approvals = [];
        this.usage = event.usage;
        this.cost = event.cost;
        this.busy = false;
        break;
      case "error":
        this.approvals = [];
        this.fail(event.message);
        return;
      case "cancelled":
        this.approvals = [];
        this.notice("warn", INTERRUPTED);
        this.busy = false;
        break;
      default:
        assertNever(event, "turn event");
    }
    this.changed();
  }

  /** Отписать всех, отменить ожидающее уведомление и поток хода. */
  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.cancelFrame?.();
    this.cancelFrame = null;
    this.turnAbort?.abort();
    this.turnAbort = null;
  }

  // --- внутреннее -----------------------------------------------------------------

  /** Событие вне хода: только подтверждения и фоновые задачи (Python `_watch`). */
  private applyOutOfTurn(event: TurnEvent): void {
    switch (event.event) {
      case "approval_needed":
      case "background_done":
        this.apply(event);
        return;
      case "tool_started":
      case "tool_finished":
        // уже решённое подтверждение в повторе не спрашивается
        if (this.dropApproval(event.call_id)) this.changed();
        return;
      case "turn_done":
      case "error":
      case "cancelled":
        if (this.approvals.length > 0) {
          this.approvals = [];
          this.changed();
        }
        return;
      default:
        return;
    }
  }

  private track(event: TurnEvent & { index?: number }): void {
    if (typeof event.index === "number") this.lastIndex = event.index;
  }

  private id(): string {
    this.nextId += 1;
    return `i${this.nextId}`;
  }

  private push(item: Item): void {
    if (item.kind !== "assistant") this.closeAssistant();
    this.items.push(item);
    this.changed();
  }

  private resetFeed(): void {
    this.items = [];
    this.openAssistant = null;
    this.running.clear();
  }

  private historyItem(m: Record<string, unknown>): Item {
    const id = this.id();
    switch (m.role) {
      case "user":
        return { kind: "user", id, text: str(m.content) };
      case "tool":
        return {
          kind: "tool",
          id,
          callId: "",
          name: str(m.name),
          preview: str(m.args_preview),
          status: m.ok === true ? "ok" : "failed",
          detail: str(m.detail),
        };
      case "notice":
        return {
          kind: "notice",
          id,
          level: isNoticeLevel(m.level) ? m.level : "info",
          text: str(m.text),
        };
      default:
        return { kind: "assistant", id, text: str(m.content), done: true };
    }
  }

  private write(text: string): void {
    const at = this.openAssistant;
    const item = at === null ? undefined : this.items[at];
    if (at !== null && item?.kind === "assistant") {
      this.items[at] = { ...item, text: item.text + text };
      return;
    }
    this.openAssistant = this.items.length;
    this.items.push({ kind: "assistant", id: this.id(), text, done: false });
  }

  private closeAssistant(): void {
    const at = this.openAssistant;
    if (at === null) return;
    this.openAssistant = null;
    const item = this.items[at];
    if (item?.kind === "assistant") this.items[at] = { ...item, done: true };
    this.dirty = true;
  }

  private addThought(text: string): void {
    this.thoughtText += text;
    const lines = this.thoughtText.split(/\r?\n/).filter((line) => line.trim() !== "");
    const last = lines.at(-1);
    if (last !== undefined) this.thought = last.trim();
  }

  private dropThought(): void {
    this.thoughtText = "";
    this.thought = "";
  }

  private finishTool(callId: string, ok: boolean, detail: string): void {
    const at = this.running.get(callId);
    if (at === undefined) return;
    this.running.delete(callId);
    const item = this.items[at];
    if (item?.kind === "tool") this.items[at] = { ...item, status: ok ? "ok" : "failed", detail };
  }

  private notice(level: NoticeLevel, text: string): void {
    this.closeAssistant();
    this.items.push({ kind: "notice", id: this.id(), level, text });
  }

  private addApprovals(requests: readonly ApprovalRequest[]): void {
    const known = new Set(this.approvals.map((a) => a.call_id));
    const fresh = requests.filter((r) => !known.has(r.call_id));
    if (fresh.length > 0) this.approvals = [...this.approvals, ...fresh];
  }

  /** Убрать подтверждение по `call_id`; true, если оно было. */
  private dropApproval(callId: string): boolean {
    const next = this.approvals.filter((a) => a.call_id !== callId);
    if (next.length === this.approvals.length) return false;
    this.approvals = next;
    this.dirty = true;
    this.changed();
    return true;
  }

  /** Конец фоновой задачи — уведомление, один раз на задачу (Python `announce_background_done`). */
  private backgroundDone(handle: string, ok: boolean): void {
    if (this.announced.has(handle)) return;
    this.announced.add(handle);
    const verb = ok ? BACKGROUND_VERBS.done : BACKGROUND_VERBS.failed;
    this.notice(ok ? "info" : "error", `Фоновая задача «${handle}» ${verb}`);
    this.changed();
  }

  /** Ошибка хода или вызова: `error` и уведомление уровня `error`, ход окончен. */
  private fail(message: string): void {
    this.error = message;
    this.busy = false;
    this.notice("error", message);
    this.changed();
  }

  /**
   * Конец потока хода (Python `_LiveReply.stop`): мысли и открытый блок закрываются, а
   * инструменты без `tool_finished` становятся `failed` с деталью «прервано».
   */
  private finishTurn(): void {
    this.dropThought();
    this.closeAssistant();
    for (const callId of [...this.running.keys()]) this.finishTool(callId, false, INTERRUPTED);
    this.busy = false;
    this.changed();
  }

  /** Отметить изменение и запланировать одно уведомление на «кадр». */
  private changed(): void {
    this.dirty = true;
    if (this.disposed || this.cancelFrame !== null) return;
    this.cancelFrame = this.scheduler.schedule(() => {
      this.cancelFrame = null;
      for (const fn of [...this.listeners]) fn();
    });
  }

  private build(): SessionView {
    return Object.freeze({
      items: Object.freeze([...this.items]),
      busy: this.busy,
      thought: this.thought,
      approvals: Object.freeze([...this.approvals]),
      usage: this.usage,
      cost: this.cost,
      todos: this.todos,
      error: this.error,
    });
  }
}
