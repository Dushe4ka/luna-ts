/**
 * Разговор поверх журнала событий: очередь, подтверждения, отмена хода, undo/redo,
 * ветки и экспорт. Перенос класса `Session` из `PY/packages/luna-core/src/luna_core/session.py`.
 */
import {
  emptyUsage,
  type Material,
  type Message,
  messageText,
  resultText,
  text,
  toolCalls,
  Usage,
  userMessage,
} from "@luna/protocol";
import { LunaError } from "./errors.ts";
import type { TurnInput } from "./loop.ts";
import type { AbsPath } from "./platform/paths.ts";
import { type ApprovalDecision, decisionFromWire } from "./policy/policy.ts";
import { pyJsonDumps, pyRepr, pySlice, splitlines, strip } from "./policy/pystr.ts";
import { buildContext, type ContextEntry, contextEntries, scanRecords } from "./store/context.ts";
import type { EventLog, EventRecord, RecordType, ReminderTurn } from "./store/eventlog.ts";
import type { UndoJournal, UndoResult } from "./undo.ts";
import { BEGIN_TURN, END_TURN, WITHDRAW } from "./util/turnctl.ts";

/** Python `title[:80]`: длина заголовка из первой строки запроса. */
const TITLE_CHARS = 80;
/** Дочерние сессии, чья стоимость входит в стоимость родителя. */
const BILLED_CHILDREN: ReadonlySet<unknown> = new Set(["subagent", "background"]);

export type ExportFormat = "md" | "html" | "json";

export interface SessionOpenOptions {
  /** Журнал /undo этой сессии; нет — undo/redo только перематывают разговор. */
  undo?: UndoJournal | null | undefined;
}

export interface SessionCreateOptions extends SessionOpenOptions {
  title?: string;
  meta?: Record<string, unknown>;
  /** Родительская сессия (субагент, фоновая задача). */
  parentId?: string;
}

interface PendingDecision {
  resolve(decision: ApprovalDecision): void;
  reject(err: Error): void;
}

/** Python `Usage.from_dict`: неизвестные ключи игнорируются, недостающие — 0. */
function usageFrom(raw: unknown): Usage {
  const data = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const out = emptyUsage();
  for (const key of Object.keys(out) as (keyof Usage)[]) {
    const value = Number(data[key] ?? 0);
    out[key] = Number.isFinite(value) ? Math.trunc(value) : 0;
  }
  return Usage.parse(out);
}

const htmlEscape = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");

/** Разговор, хранящийся в журнале событий. */
export class Session {
  /** Access snapshot captured by descendants before they enter a queue. */
  turnScope: TurnInput["scope"];
  /** Состояние в памяти процесса (Python `session.state`): метки компакции, состояние инструментов. */
  readonly state = new Map<string, unknown>();
  readonly undoJournal: UndoJournal | null;
  private pendingQueue: string[] = [];
  private readonly decisions = new Map<string, PendingDecision>();
  private cancel: AbortController | null = null;
  private turnStart: number | undefined;
  private turnSubmission: { seq: number; message: Message } | undefined;
  private readonly children: Session[] = [];
  private readonly listeners: Array<(event: unknown) => void> = [];

  private constructor(
    readonly log: EventLog,
    readonly id: string,
    readonly workdir: AbsPath,
    undo: UndoJournal | null,
  ) {
    this.undoJournal = undo;
  }

  /** Новая сессия в `workdir`. */
  static create(log: EventLog, workdir: AbsPath, opts: SessionCreateOptions = {}): Session {
    const id = log.create(workdir, {
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.meta !== undefined ? { meta: opts.meta } : {}),
      ...(opts.parentId !== undefined ? { parentId: opts.parentId } : {}),
    });
    return new Session(log, id, workdir, opts.undo ?? null);
  }

  /** Открыть существующую сессию. */
  static open(log: EventLog, id: string, opts: SessionOpenOptions = {}): Session {
    const info = log.info(id);
    if (info === null) throw new LunaError(`no session ${pyRepr(id)}`);
    return new Session(log, id, info.workdir, opts.undo ?? null);
  }

  // -- журнал ----------------------------------------------------------------

  /** Добавить событие; первое сообщение пользователя даёт заголовок безымянной сессии. */
  append(type: RecordType, payload: Record<string, unknown>): number {
    const seq = this.log.append(this.id, type, payload);
    if (type === "turn_started" && this.busy) this.turnStart = seq;
    if (type === "turn_done" || type === "turn_error" || type === "cancelled") {
      this.turnStart = undefined;
      this.turnSubmission = undefined;
    }
    const info = type === "user" ? this.log.info(this.id) : null;
    if (info !== null && !info.title) {
      const lines = splitlines(strip(messageText(payload.message as Message)));
      if (lines.length > 0) this.log.setTitle(this.id, pySlice(lines[0] as string, 0, TITLE_CHARS));
    }
    return seq;
  }

  /** Готовый ход напоминания меняет состояние сессии только после записи turn_done. */
  appendReminder(turn: ReminderTurn, accept?: () => void): void {
    this.log.appendReminder(this.id, turn, accept);
    this.turnStart = undefined;
    this.turnSubmission = undefined;
  }

  /** Временный контекст модели привязываем к записи только после успешной транзакции. */
  appendSubmission(
    message: Message,
    modelMessage: Message,
    materials: readonly Material[],
    accept: () => void,
    transientModelMessage = false,
  ): void {
    const seq = this.log.transaction(() => {
      const seq = this.append("user", {
        message,
        ...(transientModelMessage ? {} : { model_message: modelMessage }),
        materials,
      });
      accept();
      return seq;
    });
    if (transientModelMessage && this.turnStart !== undefined)
      this.turnSubmission = { seq, message: modelMessage };
  }

  /** Все события. */
  records(): EventRecord[] {
    return this.log.records(this.id);
  }

  /** Заголовок (первая строка запроса, если сессию не переименовали). */
  get title(): string {
    return this.log.info(this.id)?.title ?? "";
  }

  /** При восстановлении после переполнения компактор оставляет живой ход для повтора. */
  entries(): ContextEntry[] {
    // В старых журналах read_file и grep ещё не отмечены флагом sourceLinks.
    return contextEntries(this.modelRecords(this.turnStart, true));
  }

  /** По умолчанию даже во время хода побочный запрос получает только историю. */
  messages(opts: { currentTurn?: boolean; sourceLinks?: boolean } = {}): Message[] {
    return buildContext(
      this.modelRecords(opts.currentTurn ? this.turnStart : undefined, opts.sourceLinks),
    );
  }

  /** Только шаги текущего хода. Историю для удалённого агента отбирает сам канал. */
  turnMessages(): Message[] {
    if (this.turnStart === undefined) return [];
    const records = this.log.records(this.id, this.turnStart);
    return buildContext(this.modelRecords(this.turnStart, false, records));
  }

  private modelRecords(
    turnStart?: number,
    sourceLinks = false,
    records = this.records(),
  ): EventRecord[] {
    const scoped =
      sourceLinks ||
      records.some((r) => r.type === "turn_started" && r.payload.sourceLinks === true);
    return records.map((record) => {
      if (turnStart !== undefined && record.seq > turnStart) {
        // Вход таймера доступен провайдеру лишь во время исполнения этого поручения.
        if (record.type === "scheduled_input") {
          return {
            ...record,
            type: "user" as const,
            payload: { message: { ...userMessage(""), content: record.payload.content } },
          };
        }
        if (record.type !== "user") return record;
        const message =
          this.turnSubmission?.seq === record.seq
            ? this.turnSubmission.message
            : record.payload.model_message;
        return message === undefined
          ? record
          : { ...record, payload: { ...record.payload, message } };
      }
      if (record.type !== "user" && record.type !== "tool_results") return record;
      const message = record.payload.message as Message;
      // Старые клиенты без client_message_id сохраняли изображения прямо в message.
      // У результата оставляем call_id, чтобы не разорвать пару с вызовом инструмента.
      const content = message.content.map((block) => {
        if (block.type === "image") return text("[Image omitted.]");
        if (block.type !== "tool_result") return block;
        if (
          block.name === "search_documents" ||
          block.name === "read_attachment" ||
          (scoped && (block.name === "read_file" || block.name === "grep"))
        ) {
          return { ...block, content: [text("[Document excerpt omitted. Read again if needed.]")] };
        }
        return {
          ...block,
          content: block.content.map((part) =>
            part.type === "image" ? text("[Image omitted.]") : part,
          ),
        };
      });
      return { ...record, payload: { ...record.payload, message: { ...message, content } } };
    });
  }

  /** Записано ли хоть одно сообщение пользователя. */
  get hasUserMessages(): boolean {
    return this.records().some((r) => r.type === "user");
  }

  /** Видимые ходы с сообщениями, старые первыми. */
  turnIds(): string[] {
    const seen: string[] = [];
    for (const e of this.entries()) {
      if (e.turnId && !seen.includes(e.turnId)) seen.push(e.turnId);
    }
    return seen;
  }

  /** Токены всех запросов модели в этой сессии. */
  usage(): Usage {
    // Смысловые проверки не создают сообщений ассистента и не раздувают контекст.
    let total = usageFrom(this.log.info(this.id)?.meta.semanticUsage);
    for (const r of this.records()) {
      if (r.type !== "assistant" || !r.payload.usage) continue;
      const u = usageFrom(r.payload.usage);
      total = {
        input: total.input + u.input,
        output: total.output + u.output,
        cache_read: total.cache_read + u.cache_read,
        cache_write: total.cache_write + u.cache_write,
        reasoning: total.reasoning + u.reasoning,
      };
    }
    return total;
  }

  /** USD, потраченные сессией и её субагентами / фоновыми задачами (ходы с известной ценой). */
  cost(): number {
    const filter = this.log.info(this.id)?.meta.semanticUsage;
    const amount = filter && typeof filter === "object" && "cost" in filter ? filter.cost : 0;
    let own = typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : 0;
    for (const r of this.records()) {
      if (r.type === "turn_done") own += Number(r.payload.cost || 0);
    }
    for (const info of this.log.children(this.id)) {
      if (BILLED_CHILDREN.has(info.meta.kind)) {
        own += new Session(this.log, info.id, info.workdir, null).cost();
      }
    }
    return own;
  }

  // -- дочерние сессии и слушатели ---------------------------------------------

  /** Подтверждения `child` (сессии субагента) идут через эту сессию. */
  adopt(child: Session): void {
    this.children.push(child);
  }

  /** Больше не направлять подтверждения `child`. */
  release(child: Session): void {
    const k = this.children.indexOf(child);
    if (k >= 0) this.children.splice(k, 1);
  }

  /** Слушатель событий вне хода (завершение фоновых задач); возвращает отписку. */
  subscribe(fn: (event: unknown) => void): () => void {
    this.listeners.push(fn);
    return () => {
      const k = this.listeners.indexOf(fn);
      if (k >= 0) this.listeners.splice(k, 1);
    };
  }

  /** Событие вне хода всем слушателям; сбой слушателя не ломает агента. */
  notify(event: unknown): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(event);
      } catch (err) {
        console.warn(`session listener failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /** Последний план из `write_todos`. */
  todos(): Record<string, unknown>[] {
    const records = this.records();
    for (let k = records.length - 1; k >= 0; k--) {
      const r = records[k] as EventRecord;
      if (r.type === "todos") return r.payload.todos as Record<string, unknown>[];
    }
    return [];
  }

  // -- подтверждения ---------------------------------------------------------

  /** Промис решения по `callId`; его выполняет `decide`, конец хода отклоняет. */
  expectDecision(callId: string): Promise<ApprovalDecision> {
    this.decisions.get(callId)?.reject(new LunaError(`approval for ${pyRepr(callId)} replaced`));
    const { promise, resolve, reject } = Promise.withResolvers<ApprovalDecision>();
    promise.catch(() => {}); // отклонение без ожидающего — не «unhandled rejection»
    this.decisions.set(callId, { resolve, reject });
    return promise;
  }

  /**
   * Ответ на ожидающее подтверждение. Неизвестный или уже решённый `callId` и неверное
   * решение — `LunaError` (подтверждение тогда остаётся ожидающим). Id вида
   * `"<child id>:<call id>"` идут в принятую дочернюю сессию.
   */
  decide(callId: string, decision: ApprovalDecision | unknown): void {
    const pending = this.decisions.get(callId);
    if (pending === undefined) {
      for (const child of this.children) {
        const prefix = `${child.id}:`;
        if (callId.startsWith(prefix)) {
          child.decide(callId.slice(prefix.length), decision);
          return;
        }
      }
      throw new LunaError(`no approval is pending for call ${pyRepr(callId)}`);
    }
    const parsed = decisionFromWire(decision);
    this.decisions.delete(callId);
    pending.resolve(parsed);
  }

  /** Снять ожидание `callId` (ход отменён во время подтверждения). @internal */
  [WITHDRAW](callId: string): void {
    const pending = this.decisions.get(callId);
    if (pending === undefined) return;
    this.decisions.delete(callId);
    pending.reject(new LunaError(`approval for ${pyRepr(callId)} withdrawn`));
  }

  /**
   * Id вызовов, ждущих решения. Id принятых дочерних сессий идут с префиксом
   * `"<child id>:"` (рекурсивно), как в их событиях `approval_needed`.
   */
  pendingApprovals(): string[] {
    return [
      ...this.decisions.keys(),
      ...this.children.flatMap((c) => c.pendingApprovals().map((id) => `${c.id}:${id}`)),
    ];
  }

  // -- очередь и управление ходом ----------------------------------------------

  /** `text` придёт сообщением пользователя на следующей границе шага. */
  queue(text: string): void {
    this.pendingQueue.push(text);
  }

  get hasQueuedInput(): boolean {
    return this.pendingQueue.length > 0;
  }
  /** Забрать все тексты из очереди. */
  drainQueue(): string[] {
    const items = this.pendingQueue;
    this.pendingQueue = [];
    return items;
  }

  /** Идёт ли ход. */
  get busy(): boolean {
    return this.cancel !== null;
  }

  /** Начало хода (только `Agent.run`): сигнал отмены хода; второй ход — `LunaError`. @internal */
  [BEGIN_TURN](scope?: TurnInput["scope"]): AbortSignal {
    if (this.cancel !== null) throw new LunaError("a turn is already running in this session");
    this.turnScope = scope;
    this.cancel = new AbortController();
    return this.cancel.signal;
  }

  /** Конец хода (только `Agent.run`): ожидающие подтверждения снимаются. @internal */
  [END_TURN](): void {
    this.turnScope = undefined;
    this.cancel = null;
    this.turnStart = undefined;
    this.turnSubmission = undefined;
    const pending = [...this.decisions.values()];
    this.decisions.clear();
    for (const p of pending) p.reject(new LunaError("the turn ended"));
  }

  /** Попросить идущий ход остановиться; `false`, если хода нет. */
  cancelTurn(): boolean {
    if (this.cancel === null) return false;
    this.cancel.abort();
    return true;
  }

  // -- история ---------------------------------------------------------------

  /** Сколько ходов может отменить /undo. */
  async undoDepth(): Promise<number> {
    return this.turnIds().length;
  }

  /**
   * Отменить последний ход: файлы (если ход в журнале) и разговор. Верх журнала и последний
   * видимый ход могут разойтись: ход, отменённый после `beginTurn`, но до первой записи
   * сообщения, оставляет запись журнала без видимого хода. Такие записи-призраки
   * отбрасываются (их файлы не трогаются), пока верх журнала не совпадёт с последним ходом
   * или журнал не кончится; ход без записи в журнале лишь перематывает разговор.
   */
  async undo(): Promise<UndoResult | null> {
    const turns = this.turnIds();
    const last = turns.at(-1);
    if (last === undefined) return null;
    let note = "conversation rewound";
    const journal = this.undoJournal;
    if (journal !== null) {
      let top = await journal.topTurn();
      while (top !== null && !turns.includes(top)) {
        await journal.discardTop();
        top = await journal.topTurn();
      }
      if (top === last) {
        const res = await journal.undo();
        if (res !== null) note = `${res.note}; conversation rewound`;
      } else {
        note = "files not journaled for this turn; conversation rewound";
      }
    }
    this.append("rewound", { turn_id: last });
    return { turnId: last, note };
  }

  /** Вернуть последний отменённый ход. */
  async redo(): Promise<UndoResult | null> {
    const turnId = scanRecords(this.records()).redo.at(-1);
    if (turnId === undefined) return null;
    let note = "turn restored";
    const journal = this.undoJournal;
    if (journal !== null) {
      if ((await journal.topRedo()) === turnId) {
        const res = await journal.redo();
        if (res !== null) note = `${res.note}; turn restored`;
      } else {
        note = "files not journaled for this turn; turn restored";
      }
    }
    this.append("restored", { turn_id: turnId });
    return { turnId, note };
  }

  /** Отменить каждый видимый ход, начавшийся после `toSeq`; возвращает сколько. */
  async rewind(toSeq: number): Promise<number> {
    const started = new Map<string, number>();
    for (const r of this.records()) {
      if (r.type === "turn_started") started.set(r.payload.turn_id as string, r.seq);
    }
    let count = 0;
    for (const turnId of this.turnIds().reverse()) {
      if ((started.get(turnId) ?? 0) <= toSeq) break;
      await this.undo();
      count++;
    }
    return count;
  }

  /**
   * Новая сессия с историей этой до `atSeq` (вся — без него). Журнал /undo открывается
   * асинхронно, поэтому у ветки его нет: вызывающий открывает его сам через `Session.open`.
   */
  fork(atSeq?: number): Session {
    const childId = this.log.fork(this.id, atSeq ?? null, {
      workdir: this.workdir,
      title: this.title,
    });
    return new Session(this.log, childId, this.workdir, null);
  }

  /** Стенограмма в Markdown, HTML или JSON. */
  export(fmt: ExportFormat = "md"): string {
    if (fmt === "json") {
      return JSON.stringify(
        {
          id: this.id,
          title: this.title,
          records: this.records().map(({ seq, ts, type, payload }) => ({ seq, ts, type, payload })),
        },
        null,
        2,
      );
    }
    const parts: Array<[string, string]> = [];
    for (const message of this.messages()) {
      if (message.role === "user") parts.push(["You", messageText(message)]);
      else if (message.role === "assistant") {
        const text = messageText(message);
        const lines = text ? [text] : [];
        for (const c of toolCalls(message)) {
          lines.push(`→ ${c.name}(${pySlice(pyJsonDumps(c.args), 0, 200)})`);
        }
        parts.push(["Luna", lines.join("\n")]);
      } else {
        for (const r of message.content) {
          if (r.type !== "tool_result") continue;
          const who = `${r.name || "tool"}${r.is_error ? " (error)" : ""}`;
          parts.push([who, pySlice(resultText(r), 0, 2000)]);
        }
      }
    }
    if (fmt === "md") {
      const body = parts.map(([who, text]) => `## ${who}\n\n${text}`).join("\n\n");
      return `# ${this.title || this.id}\n\n${body}\n`;
    }
    if (fmt === "html") {
      const body = parts
        .map(
          ([who, text]) =>
            `<section><h2>${htmlEscape(who)}</h2><pre>${htmlEscape(text)}</pre></section>`,
        )
        .join("\n");
      const title = htmlEscape(this.title);
      return `<!doctype html><meta charset="utf-8"><title>${title}</title>\n${body}\n`;
    }
    throw new LunaError(`unknown export format ${pyRepr(fmt)}`);
  }
}
