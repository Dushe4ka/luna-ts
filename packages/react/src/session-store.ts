import { AnswerSources, AutomationSuggestion } from "@luna/protocol";
/**
 * Состояние ленты одной сессии, не зависящее от рендерера: перенос `_LiveReply`,
 * `render_history` и обработки событий `ChatPane` из Python TUI (`luna/tui/chat.py`).
 *
 * Хранилище совместимо с `useSyncExternalStore`: `getSnapshot` отдаёт тот же неизменяемый
 * объект, пока ничего не менялось, а подписчики уведомляются через {@link Scheduler} не чаще
 * раза за «кадр».
 */

import {
  type LunaClient,
  type MaterialSendOptions,
  ServerError,
  type WireDecision,
  type WireImage,
} from "@luna/client";
import {
  type ApprovalRequest,
  addUsage,
  assertNever,
  emptyUsage,
  type Material,
  NOTICE_LEVELS,
  type NoticeLevel,
  outputDocumentPath,
  TurnAuthor,
  type TurnEvent,
  type Usage,
  UserHistoryMessage,
  UserQuestion,
} from "@luna/protocol";
import { readable } from "./errors.ts";
import { frameScheduler, type Scheduler } from "./scheduler.ts";

/** Элемент ленты. */
export type Item =
  | { kind: "user"; id: string; text: string; turnId?: string; materials?: readonly Material[] }
  | ({
      kind: "assistant";
      scheduledStart?: boolean;
      id: string;
      text: string;
      done: boolean;
      author?: TurnAuthor;
    } & AnswerSources)
  | {
      kind: "tool";
      scheduledStart?: boolean;
      author?: TurnAuthor;
      id: string;
      callId: string;
      runId?: string;
      name: string;
      preview: string;
      /** Принятый ответ ask_user. Пустой массив означает явный пропуск. */
      answers?: readonly string[];
      suggestion?: AutomationSuggestion;
      documentPath?: string;
      status: "running" | "ok" | "failed";
      detail: string;
      /**
       * Когда хранилище увидело `tool_started`, мс по часам `now`. Только у живых вызовов: у
       * истории времени нет (не хранится), как в Python.
       */
      startedAt?: number;
      /** Когда вызов завершился (`tool_finished` или обрыв хода), мс по часам `now`. */
      finishedAt?: number;
    }
  | { kind: "notice"; id: string; level: NoticeLevel; text: string }
  /** Ответы slash-команд, справка, ошибки загрузки. */
  | { kind: "system"; id: string; text: string };

/** Снимок состояния сессии для рендера. */
export interface SessionView {
  items: readonly Item[];
  busy: boolean;
  /** Автор текущего хода для строки ожидания до первого фрагмента. */
  activeAuthor?: TurnAuthor;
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
> &
  Partial<Pick<LunaClient, "getSubmission">>;

export interface SessionStoreOptions {
  client: SessionClient;
  sessionId: string;
  workdir: string;
  /** По умолчанию — таймер на ~33 мс ({@link frameScheduler}). */
  scheduler?: Scheduler;
  /** Часы и сон наблюдателя вне хода; по умолчанию — {@link realWatchTimers}. */
  timers?: WatchTimers;
  /** Часы для длительности инструментов, мс; по умолчанию — `timers.now()`. */
  now?: () => number;
  /**
   * Не транспортная ошибка наблюдателя вне хода (сбой редьюсера и т. п., R6): по умолчанию —
   * `console.error`. `ServerError` (сеть, ответ сервера) сюда не идёт: следующий проход
   * наблюдателя попробует снова, как в Python.
   */
  onError?: (err: unknown) => void;
}

/** Запись ленты от клиента: эхо команды, её ответ или уведомление (Python `transcript.mount`). */
export type FeedEntry =
  | { kind: "user"; text: string }
  | { kind: "system"; text: string }
  | { kind: "notice"; level: NoticeLevel; text: string };

/** Настройки `send`. */
export interface SendTurnOptions extends MaterialSendOptions {
  /** Вызывающий сам обработает гонку с другим ходом через серверную очередь. */
  returnBusy?: boolean;
  ocrIds?: readonly string[];
  /** Ответ модели подтверждает запись сообщения в журнал. */
  onAccepted?: () => void;
  /** Снимки прикреплённых файлов для живой ленты, в порядке materialIds. */
  materials?: readonly Material[];
  images?: WireImage[];
  /** Перечитать конфигурацию агента после хода (эффект `reload_after_turn`, `/init`). */
  reloadAfter?: boolean;
  /** Отправить сводку дословно, без раскрытия упоминаний. */
  automationSuggestions?: boolean;
  literalSummary?: boolean;
  /** Ожидаемый reviewId или null для сессии без привязки. */
  expectedProfile?: string | null;
  /**
   * Показать текст сообщением пользователя (по умолчанию да). `false` — промпт команды: строка
   * команды уже показана (Python `_send(..., echo=None)`).
   */
  echo?: boolean;
}

/** Результат записи пользовательского сообщения с ключом D2. */
export type SubmissionResult =
  | { status: "accepted"; materialIds: readonly string[]; turnId?: string }
  | { status: "rejected"; error?: ServerError }
  | { status: "unknown" };

/** Часы и сон цикла наблюдателя; тесты подставляют поддельные. */
export interface WatchTimers {
  /** Монотонное время, мс. */
  now(): number;
  /** Пауза на `ms` мс; по `signal` заканчивается сразу (без исключения). */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** Сколько живёт желание наблюдать после последнего `startWatching`, мс (Python `WATCH_GRACE`). */
export const WATCH_GRACE_MS = 8_000;

/** Пауза между подключениями наблюдателя: от и до, мс (Python `WATCH_BACKOFF`). */
export const WATCH_BACKOFF_MS = [1_000, 5_000] as const;

/**
 * Настоящие часы и сон. Таймер сна `unref`-ится, чтобы наблюдатель не держал процесс; в
 * браузере `unref` нет.
 */
export const realWatchTimers: WatchTimers = {
  now: () => performance.now(),
  sleep(ms, signal) {
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      (timer as unknown as { unref?: () => void }).unref?.();
      signal.addEventListener("abort", done, { once: true });
    });
  },
};

/** Деталь инструмента, оставшегося незаконченным, когда ход оборвался. */
const INTERRUPTED = "прервано";

/** Русское множественное число слова «сообщение» (Python `_messages_word`). */
export function messagesWord(n: number): string {
  if (n % 10 === 1 && n % 100 !== 11) return "сообщение";
  if (n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14)) return "сообщения";
  return "сообщений";
}

/** Текст ошибки для пользователя: `ServerError` — по-русски, как Python `readable`. */
function errorText(err: unknown): string {
  if (err instanceof ServerError) return readable(err);
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

const isNoticeLevel = (value: unknown): value is NoticeLevel =>
  typeof value === "string" && (NOTICE_LEVELS as readonly string[]).includes(value);

function questionAnswers(value: unknown): string[] | undefined {
  if (typeof value !== "object" || value === null) return;
  if ("skipped" in value && value.skipped === true) return [];
  if (
    "answers" in value &&
    Array.isArray(value.answers) &&
    value.answers.length &&
    value.answers.every((v) => typeof v === "string")
  ) {
    return [...value.answers];
  }
}

/** Старые серверы передают только первую строку JSON результата, иногда обрезанную. */
function historyAnswers(message: Record<string, unknown>): string[] | undefined {
  const answers = questionAnswers(message);
  if (answers) return answers;
  if (typeof message.detail !== "string" || !message.detail.startsWith("{")) return;
  try {
    return questionAnswers(JSON.parse(message.detail));
  } catch {
    return;
  }
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Значки статуса задачи в строке списка дел (Python `_apply_event`, `todos`). */
const TODO_MARKS: Record<string, string> = { completed: "✓", in_progress: "▸", pending: "·" };

/** Список дел одной строкой на задачу, как приглушённая строка Python TUI. */
function todosText(todos: readonly Record<string, unknown>[]): string {
  return todos.map((t) => `${TODO_MARKS[str(t.status)] ?? "·"} ${str(t.content)}`).join("\n");
}

/** Результат фоновой задачи в уведомлении (Python `LunaApp._VERBS`). */
const BACKGROUND_VERBS = { done: "завершена", failed: "ошибка" } as const;

export class SessionStore {
  readonly sessionId: string;
  private readonly client: SessionClient;
  private readonly workdir: string;
  private readonly scheduler: Scheduler;
  private readonly timers: WatchTimers;
  private readonly now: () => number;
  private readonly onError: (err: unknown) => void;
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
  private turnStart = 0;
  private turnAuthor: TurnAuthor | undefined;
  private turnUsage: Usage = emptyUsage();
  /** Последний увиденный `index` события запуска (`attach({ after })`). */
  private lastIndex = -1;
  /** Фоновые задачи, о которых уже сообщено (сообщается один раз). */
  private readonly announced = new Set<string>();

  private nextId = 0;
  private historyVersion = 0;
  private snapshot: SessionView;
  private dirty = false;
  /** Кадр запланирован; флаг ставится до `schedule`, чтобы синхронный планировщик не застрял. */
  private framePending = false;
  private cancelFrame: (() => void) | null = null;
  /** Поток идущего хода; не `null`, пока `send` читает события. */
  private turnAbort: AbortController | null = null;
  /** Поток наблюдателя вне хода; `send` обрывает его (Python `stop_watching`). */
  private watchAbort: AbortController | null = null;
  /** Откуда пришло применяемое событие: ход (`send`, прямой `apply`) или наблюдатель. */
  private origin: "turn" | "watch" = "turn";
  /** Цикл наблюдателя (`startWatching`); не `null`, пока цикл идёт. */
  private loopAbort: AbortController | null = null;
  /** До какого момента (`timers.now()`) цикл наблюдателя ещё нужен (Python `_watch_until`). */
  private watchUntil = 0;
  /** Подтверждения, пришедшие вне хода: финал хода их не снимает, и наоборот. */
  private readonly watchApprovals = new Set<string>();
  /** Запуск, которому принадлежат карточки. У фоновых запросов без index его нет. */
  private readonly approvalRuns = new WeakMap<ApprovalRequest, string>();
  private currentRunId: string | undefined;
  private disposed = false;
  private directRunId: string | undefined;

  /** Последний запуск, для которого эта лента сама читала поток /messages. */
  receivedRun(id: string | undefined): boolean {
    return id !== undefined && this.directRunId === id;
  }

  constructor(opts: SessionStoreOptions) {
    this.client = opts.client;
    this.sessionId = opts.sessionId;
    this.workdir = opts.workdir;
    this.scheduler = opts.scheduler ?? frameScheduler;
    this.timers = opts.timers ?? realWatchTimers;
    const timers = this.timers;
    this.now = opts.now ?? (() => timers.now());
    this.onError = opts.onError ?? ((err) => console.error("luna: наблюдатель сессии:", err));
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

  /**
   * Заменить ленту историей сессии (перенос `load_history` / `render_history`).
   *
   * Во время хода ничего не делает: перерисовка стёрла бы идущий ответ (Python перечитывает
   * историю только у простаивающей панели). Ход, начавшийся пока история грузилась, тоже
   * побеждает: ответ сервера отбрасывается.
   */
  async loadHistory(): Promise<void> {
    if (this.disposed || this.turnActive()) return;
    const version = ++this.historyVersion;
    const stale = () => this.disposed || this.turnActive() || version !== this.historyVersion;
    let messages: Record<string, unknown>[];
    try {
      messages = await this.client.history(this.sessionId, this.workdir, true);
    } catch (err) {
      if (stale()) return;
      this.resetFeed();
      this.restoreQuestionTools();
      this.push({ kind: "system", id: this.id(), text: `⚠ ${errorText(err)}` });
      return;
    }
    if (stale()) return;
    this.resetFeed();
    for (const m of messages) this.items.push(this.historyItem(m));
    this.restoreQuestionTools();
    this.changed();
  }

  /**
   * Добавить запись клиента в ленту (эхо slash-команды, её ответ, уведомление). После
   * `dispose` ничего не делает.
   */
  append(entry: FeedEntry): void {
    if (this.disposed) return;
    this.push({ ...entry, id: this.id() });
  }

  /** Очистить ленту (`/clear`). Во время хода ничего не делает: стёрся бы живой ответ. */
  clear(): void {
    if (this.disposed || this.turnActive()) return;
    this.historyVersion += 1;
    this.resetFeed();
    this.changed();
  }

  /** Отправить сообщение и стримить ход в ленту. Для D2 вернуть итог сверки с сервером. */
  send(
    text: string,
    opts: SendTurnOptions & { clientMessageId: string },
  ): Promise<SubmissionResult>;
  send(
    text: string,
    opts?: SendTurnOptions & {
      returnBusy?: false;
      expectedProfile?: undefined;
      clientMessageId?: undefined;
      materialIds?: undefined;
      materialReadings?: undefined;
      ocrIds?: undefined;
    },
  ): Promise<void>;
  send(text: string, opts?: SendTurnOptions): Promise<SubmissionResult | undefined>;
  // biome-ignore lint/suspicious/noConfusingVoidType: реализация покрывает прежний Promise<void>.
  async send(text: string, opts: SendTurnOptions = {}): Promise<SubmissionResult | void> {
    const { clientMessageId } = opts;
    const d2 =
      clientMessageId !== undefined ||
      opts.materialIds !== undefined ||
      opts.ocrIds !== undefined ||
      opts.materialReadings !== undefined;
    const rejected = d2 ? { status: "rejected" as const } : undefined;
    if (this.disposed) return rejected;
    if (this.turnActive()) {
      if (opts.returnBusy)
        return {
          status: "rejected",
          error: new ServerError("session_busy", { status: 409, code: "session_busy" }),
        };
      this.push({
        kind: "notice",
        id: this.id(),
        level: "warn",
        text: "Дождитесь окончания ответа.",
      });
      return rejected;
    }
    if (d2 && clientMessageId === undefined) return rejected;

    // Один поток на сессию. Ответ от начатой ранее загрузки истории мог устареть.
    this.stopWatching();
    this.historyVersion += 1;
    const materialIds = Object.freeze([...(opts.materialIds ?? [])]);
    const byId = new Map(opts.materials?.map((material) => [material.id, material]));
    const materials = Object.freeze(
      materialIds.flatMap((id) => {
        const material = byId.get(id);
        return material?.sessionId === this.sessionId ? [{ ...material }] : [];
      }),
    );

    this.busy = true;
    this.error = null;
    this.turnAuthor = undefined;
    this.turnUsage = emptyUsage();
    const abort = new AbortController();
    this.turnAbort = abort;

    let echoId: string | undefined;
    if (opts.echo !== false) {
      echoId = this.id();
      this.push({ kind: "user", id: echoId, text, ...(materials.length ? { materials } : {}) });
    } else {
      this.changed();
    }

    let result: SubmissionResult | undefined;
    let onAccepted = opts.onAccepted;
    let replay = false;
    let started = false;
    try {
      const stream = this.client.send(this.sessionId, text, {
        workdir: this.workdir,
        signal: abort.signal,
        ...(opts.images ? { images: opts.images } : {}),
        ...(opts.reloadAfter ? { reloadAfter: true } : {}),
        ...(opts.automationSuggestions === undefined
          ? {}
          : { automationSuggestions: opts.automationSuggestions }),
        ...(opts.literalSummary === undefined ? {} : { literalSummary: opts.literalSummary }),
        ...(opts.expectedProfile === undefined ? {} : { expectedProfile: opts.expectedProfile }),
        ...(opts.materialIds === undefined ? {} : { materialIds }),
        ...(opts.ocrIds === undefined ? {} : { ocrIds: [...opts.ocrIds] }),
        ...(opts.materialReadings === undefined ? {} : { materialReadings: opts.materialReadings }),
        ...(clientMessageId === undefined ? {} : { clientMessageId }),
      });
      for await (const event of stream) {
        if (this.disposed) break;
        started = true;
        // turn_started предшествует appendSubmission. До первого действия модели
        // принятие подтверждает только сверка по clientMessageId в finally.
        if (
          onAccepted &&
          [
            "text_delta",
            "thinking_delta",
            "tool_started",
            "approval_needed",
            "usage_delta",
          ].includes(event.event)
        ) {
          onAccepted();
          onAccepted = undefined;
        }
        if (event.event === "turn_started") this.directRunId = event.run_id;
        if (echoId && event.event === "turn_started") {
          const at = this.items.findLastIndex((item) => item.id === echoId);
          const user = this.items[at];
          if (user?.kind === "user") this.items[at] = { ...user, turnId: event.turn_id };
        }
        this.track(event);
        this.origin = "turn";
        this.apply(event);
      }
    } catch (err) {
      replay =
        d2 && err instanceof ServerError && err.status === 409 && err.code === "submission_exists";
      const busyConflict =
        opts.returnBusy &&
        err instanceof ServerError &&
        err.status === 409 &&
        err.code === "session_busy";
      if (!started && busyConflict) {
        result = { status: "rejected", error: err };
      } else if (
        this.approvals.some((a) => a.name === "ask_user" && !this.watchApprovals.has(a.call_id))
      ) {
        // Ход уже принят. Предлагать повторную отправку сообщения опасно.
        this.notice("warn", "Связь прервалась. Вопрос сохранён, повторять запрос не нужно.");
      } else if (!replay) {
        this.fail(errorText(err));
        if (
          !busyConflict &&
          (d2 ||
            (err instanceof ServerError &&
              (err.code === "profile_conflict" || err.code === "profile_blocked"))) &&
          err instanceof ServerError &&
          err.status !== undefined &&
          err.status >= 400 &&
          err.status < 500
        ) {
          result = { status: "rejected", error: err };
        }
      }
    } finally {
      if (clientMessageId !== undefined && result === undefined) {
        result = await this.reconcileSubmission(clientMessageId, materialIds);
      }
      this.finishTurn(
        replay || (result !== undefined && result.status !== "accepted") ? echoId : undefined,
      );
    }
    if (replay && result?.status === "accepted") await this.loadHistory();
    // Python снова включает наблюдателя опросом; здесь — само хранилище
    this.startWatching();
    return result;
  }

  /** Сверить отправку по прежнему ключу, даже после обрыва. Выполняет только GET. */
  async reconcileSubmission(
    clientMessageId: string,
    materialIds: readonly string[],
  ): Promise<SubmissionResult> {
    if (this.disposed) return { status: "unknown" };
    const sent = Object.freeze([...materialIds]);
    try {
      const submission = await this.client.getSubmission?.(this.sessionId, clientMessageId);
      if (submission?.status === "accepted") {
        const { turnId } = submission;
        return {
          status: "accepted",
          materialIds: sent,
          ...(turnId === undefined ? {} : { turnId }),
        };
      }
      if (submission?.status === "interrupted") return { status: "rejected" };
    } catch (err) {
      if (!(err instanceof ServerError)) this.onError(err);
    }
    return { status: "unknown" };
  }

  /**
   * Отменить идущий ход. Без хода ничего не делает. Ошибка отмены — только уведомление:
   * поток хода ещё идёт, поэтому `busy` и `error` не трогаются (Python `action_cancel_turn`).
   * После `dispose` ничего не делает.
   */
  async cancel(): Promise<void> {
    if (this.disposed || !this.turnActive()) return;
    try {
      await this.client.cancel(this.sessionId);
    } catch (err) {
      this.push({ kind: "notice", id: this.id(), level: "error", text: errorText(err) });
    }
  }

  /** Ответить на подтверждение; решённый запрос уходит из `approvals`. После `dispose` — no-op. */
  async decide(callId: string, decision: WireDecision): Promise<void> {
    if (this.disposed) return;
    const request = this.approvals.find((a) => a.call_id === callId);
    const question = request?.name === "ask_user";
    const at = question ? this.running.get(callId) : undefined;
    const id = at === undefined ? undefined : this.items[at]?.id;
    if (question && (decision.type === "approve" || (decision.type === "edit" && decision.always)))
      return;
    try {
      await this.client.decide(this.sessionId, callId, decision);
    } catch (err) {
      if (this.disposed) return;
      if (err instanceof ServerError && err.status === 404 && request) {
        // Ответ мог прийти после смены хода. Не удаляем новую карточку с тем же ID.
        if (this.approvals.includes(request)) this.expireApproval(request);
        return;
      }
      // не доставлено: запрос остаётся, его можно решить снова
      this.push({
        kind: "notice",
        id: this.id(),
        level: "warn",
        text: question
          ? `Не удалось отправить ответ. ${errorText(err)}`
          : `Решение не принято: ${errorText(err)}`,
      });
      return;
    }
    if (this.disposed) return;
    // tool_finished может обогнать HTTP-ответ, а следующий ход повторно использовать call_id.
    if (at !== undefined) {
      const item = this.items[at];
      const answers =
        decision.type === "reject"
          ? []
          : decision.type === "edit"
            ? questionAnswers(decision.args)
            : undefined;
      if (answers && item?.kind === "tool" && item.id === id && item.name === "ask_user") {
        this.items[at] = { ...item, answers };
        this.changed();
      }
    }
    if (request && this.approvals.includes(request)) this.dropApproval(callId);
  }

  /**
   * Наблюдать за сессией вне хода (Python `watch_out_of_turn`): продлевает желание на
   * {@link WATCH_GRACE_MS} и, если цикл ещё не идёт и хода нет, запускает один цикл
   * (Python `_watch_loop`): подключение → пауза (сброс до нижней границы после событий,
   * иначе удвоение до верхней) → снова, пока желание не истекло и не начался ход. Повторный
   * вызов второго цикла не запускает. `send` останавливает цикл и запускает его после хода.
   */
  startWatching(): void {
    if (this.disposed) return;
    this.watchUntil = this.timers.now() + WATCH_GRACE_MS;
    if (this.turnActive() || this.loopAbort !== null) return;
    const loop = new AbortController();
    this.loopAbort = loop;
    void this.watchLoop(loop.signal).finally(() => {
      if (this.loopAbort === loop) this.loopAbort = null;
    });
  }

  /** Остановить цикл наблюдателя и закрыть его поток (Python `stop_watching`). */
  stopWatching(): void {
    this.loopAbort?.abort();
    this.loopAbort = null;
    this.watchAbort?.abort();
    this.watchAbort = null;
  }

  /**
   * Один проход наблюдателя (Python `_watch`): следить за событиями сессии вне хода
   * (`attach`) — подтверждения фоновых субагентов и запусков, конец фоновых задач. Текст и
   * инструменты чужого запуска в ленту не идут. Заканчивается с концом потока, по `signal`,
   * при `send` и при `dispose`. Одновременно идёт один поток: новый вызов закрывает прежний.
   * Возвращает, пришло ли хоть одно событие; ошибка потока (`ServerError`) глотается, как в
   * Python: следующий проход попробует снова.
   */
  async watchOutOfTurn(signal: AbortSignal): Promise<boolean> {
    if (this.disposed || this.turnActive() || signal.aborted) return false;
    let received = false;
    this.watchAbort?.abort();
    const watch = new AbortController();
    this.watchAbort = watch;
    const stop = () => watch.abort();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const stream = this.client.attach(this.sessionId, {
        after: this.lastIndex,
        signal: watch.signal,
      });
      for await (const event of stream) {
        if (this.disposed || watch.signal.aborted) break;
        received = true;
        this.track(event);
        this.applyOutOfTurn(event);
      }
    } catch (err) {
      // Python тоже глотает ServerError наблюдателя: следующий attach попробует снова. Прочее
      // (сбой редьюсера) не теряется молча (R6)
      if (!(err instanceof ServerError)) this.onError(err);
    } finally {
      signal.removeEventListener("abort", stop);
      if (this.watchAbort === watch) this.watchAbort = null;
    }
    return received;
  }

  /** Применить одно событие хода к состоянию (редьюсер). */
  apply(event: TurnEvent): void {
    switch (event.event) {
      case "turn_started":
        this.reconcileRun(event.run_id);
        this.closeAssistant();
        this.turnStart = this.items.length;
        this.turnAuthor = event.author;
        this.turnUsage = emptyUsage();
        break;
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
      case "tool_started": {
        const suggestion =
          event.name === "suggest_automation"
            ? AutomationSuggestion.safeParse(event.args).data
            : undefined;
        const path = outputDocumentPath(event.name, event.args);
        this.dropThought();
        this.closeAssistant();
        this.dropApproval(event.call_id);
        this.running.set(event.call_id, this.items.length);
        this.items.push({
          kind: "tool",
          id: this.id(),
          callId: event.call_id,
          ...(this.turnAuthor ? { author: this.turnAuthor } : {}),
          ...(event.run_id ? { runId: event.run_id } : {}),
          name: event.name,
          ...(suggestion ? { suggestion } : {}),
          ...(path ? { documentPath: path } : {}),
          preview:
            event.name === "ask_user"
              ? (UserQuestion.safeParse(event.args).data?.question ?? event.args_preview)
              : event.args_preview,
          status: "running",
          detail: "",
          startedAt: this.now(),
        });
        break;
      }
      case "tool_finished":
        this.dropApproval(event.call_id);
        this.finishTool(event.call_id, event.ok, event.detail);
        break;
      case "approval_needed":
        if (typeof event.run_id === "string") this.reconcileRun(event.run_id);
        this.addApprovals(event);
        break;
      case "todos":
        this.todos = event.todos;
        this.notice("dim", todosText(event.todos));
        break;
      case "notice":
        this.notice(event.level, event.text);
        break;
      case "usage_delta":
        this.closeAssistant(event.citations);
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
        if (event.sources?.length) {
          const groups = new Map(event.sources.map(({ index, ...group }) => [index, group]));
          let index = 0;
          for (let i = this.turnStart; i < this.items.length; i++) {
            const item = this.items[i];
            if (item?.kind !== "assistant" || !item.text) continue;
            const group = groups.get(index++);
            if (
              group &&
              !group.citations?.some((c) => item.text.slice(c.start, c.end) !== `[${c.marker}]`)
            )
              this.items[i] = { ...item, ...group };
          }
        }
        this.clearApprovals("turn");
        this.usage = event.usage;
        this.cost = event.cost;
        this.endBusy();
        break;
      case "error":
        this.clearApprovals("turn");
        this.closeAssistant();
        this.error = event.message;
        this.notice("error", event.message);
        this.endBusy();
        break;
      case "cancelled":
        this.clearApprovals("turn");
        this.notice("dim", INTERRUPTED);
        this.endBusy();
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
    this.framePending = false;
    this.turnAbort?.abort();
    this.stopWatching();
  }

  // --- внутреннее -----------------------------------------------------------------

  /** Цикл наблюдателя (Python `_watch_loop`); `signal` — его остановка. */
  private async watchLoop(signal: AbortSignal): Promise<void> {
    const [low, high] = WATCH_BACKOFF_MS;
    let delay: number = low;
    while (!signal.aborted && !this.disposed) {
      const gotEvents = await this.watchOutOfTurn(signal);
      delay = gotEvents ? low : Math.min(delay * 2, high);
      await this.timers.sleep(delay, signal);
      if (signal.aborted || this.disposed) return;
      if (this.timers.now() >= this.watchUntil || this.turnActive()) return;
    }
  }

  /** Событие вне хода: только подтверждения и фоновые задачи (Python `_watch`). */
  private applyOutOfTurn(event: TurnEvent): void {
    switch (event.event) {
      case "turn_started":
        this.reconcileRun(event.run_id);
        return;
      case "approval_needed":
      case "background_done":
        this.origin = "watch";
        try {
          this.apply(event);
        } finally {
          this.origin = "turn";
        }
        return;
      case "tool_started":
      case "tool_finished":
        if (event.event === "tool_finished" && event.name === "ask_user") {
          this.apply(event);
          return;
        }
        // уже решённое подтверждение в повторе не спрашивается
        if (this.dropApproval(event.call_id)) this.changed();
        return;
      case "turn_done":
      case "error":
      case "cancelled": {
        // конец чужого запуска снимает только его подтверждения, не подтверждения нашего хода
        const cleared = this.clearApprovals("watch");
        if (this.finishWithoutResult("questions") || cleared) this.changed();
        return;
      }
      default:
        return;
    }
  }

  private turnActive(): boolean {
    return this.turnAbort !== null;
  }

  /**
   * Финальное событие снимает `busy`, только если его не держит поток `send`: тот снимает
   * `busy` сам, когда поток закончится, иначе второй `send` успел бы проскочить в зазор.
   */
  private endBusy(): void {
    if (!this.turnActive()) this.busy = false;
  }

  /** Снять подтверждения одного происхождения; true, если что-то снято. */
  private clearApprovals(origin: "turn" | "watch"): boolean {
    const next = this.approvals.filter(
      (a) => this.watchApprovals.has(a.call_id) !== (origin === "watch"),
    );
    if (origin === "watch") this.watchApprovals.clear();
    if (next.length === this.approvals.length) return false;
    this.approvals = next;
    return true;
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
      case "user": {
        const parsed = UserHistoryMessage.safeParse(m);
        const materials = parsed.success ? parsed.data.materials : undefined;
        return {
          kind: "user",
          id,
          text: str(m.content),
          ...(parsed.data?.turnId ? { turnId: parsed.data.turnId } : {}),
          ...(materials === undefined ? {} : { materials: Object.freeze(materials) }),
        };
      }
      case "tool": {
        const answers = m.name === "ask_user" && m.ok ? historyAnswers(m) : undefined;
        const suggestion =
          m.ok === true && m.name === "suggest_automation"
            ? AutomationSuggestion.safeParse(m.suggestion).data
            : undefined;
        const author = m.author ? TurnAuthor.safeParse(m.author).data : undefined;
        return {
          kind: "tool",
          ...(m.scheduledStart === true ? { scheduledStart: true } : {}),
          ...(author ? { author } : {}),
          id,
          callId: str(m.call_id),
          ...(typeof m.run_id === "string" ? { runId: m.run_id } : {}),
          name: str(m.name),
          ...(suggestion ? { suggestion } : {}),
          ...(typeof m.document_path === "string" ? { documentPath: m.document_path } : {}),
          preview: (m.name === "ask_user" && str(m.question)) || str(m.args_preview),
          ...(answers ? { answers } : {}),
          status: m.ok === true ? "ok" : "failed",
          detail: str(m.detail),
        };
      }
      case "notice":
        return {
          kind: "notice",
          id,
          level: isNoticeLevel(m.level) ? m.level : "info",
          text: str(m.text),
        };
      default: {
        const author = m.author ? TurnAuthor.safeParse(m.author).data : undefined;
        return {
          kind: "assistant",
          ...(m.scheduledStart === true ? { scheduledStart: true } : {}),
          id,
          text: str(m.content),
          done: true,
          ...AnswerSources.safeParse(m).data,
          ...(author ? { author } : {}),
        };
      }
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
    this.items.push({
      kind: "assistant",
      id: this.id(),
      text,
      done: false,
      ...(this.turnAuthor ? { author: this.turnAuthor } : {}),
    });
  }

  private closeAssistant(citations?: AnswerSources["citations"]): void {
    const at = this.openAssistant;
    if (at === null) return;
    this.openAssistant = null;
    const item = this.items[at];
    if (item?.kind !== "assistant") return;
    const valid =
      citations?.length &&
      citations.every((c) => item.text.slice(c.start, c.end) === `[${c.marker}]`);
    this.items[at] = { ...item, done: true, ...(valid ? { citations } : {}) };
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
    if (item?.kind === "tool") {
      this.items[at] = { ...item, status: ok ? "ok" : "failed", detail, finishedAt: this.now() };
    }
  }

  /** При потере tool_finished успешный decide уже подтверждает ответ или явный пропуск. */
  private finishWithoutResult(scope: "questions" | "all"): boolean {
    let changed = false;
    for (const [callId, at] of this.running) {
      const item = this.items[at];
      if (item?.kind !== "tool") continue;
      const question = item.name === "ask_user";
      if (scope === "questions" && !question) continue;
      if (question && this.approvals.some((a) => a.call_id === callId)) continue;
      if (question && item.answers !== undefined) {
        this.finishTool(callId, true, item.answers.length ? "Ответ получен" : "Вопрос пропущен");
      } else {
        this.finishTool(callId, false, INTERRUPTED);
      }
      changed = true;
    }
    return changed;
  }

  private notice(level: NoticeLevel, text: string): void {
    this.closeAssistant();
    this.items.push({ kind: "notice", id: this.id(), level, text });
  }

  /** При смене буфера /events предыдущий запуск уже не пришлёт tool_finished. */
  private reconcileRun(runId: string | undefined): void {
    const previous = this.currentRunId;
    this.currentRunId = runId;
    if (!runId) return;
    for (const request of this.approvals) {
      const owner = this.approvalRuns.get(request);
      if (owner && owner !== runId) this.expireApproval(request);
    }
    if (previous && previous !== runId && this.finishWithoutResult("questions")) this.changed();
  }

  private expireApproval(request: ApprovalRequest): void {
    if (request.name === "ask_user") this.finishTool(request.call_id, false, INTERRUPTED);
    this.dropApproval(request.call_id);
  }

  private addApprovals(event: Extract<TurnEvent, { event: "approval_needed" }>): void {
    const requests = event.value.action_requests;
    const inRun = typeof event.index === "number" || typeof event.run_id === "string";
    const known = new Set(this.approvals.map((a) => a.call_id));
    const fresh = requests.filter((r) => !known.has(r.call_id));
    for (const request of fresh) {
      if (this.origin === "watch") this.watchApprovals.add(request.call_id);
      if (this.currentRunId && (inRun || request.name === "ask_user"))
        this.approvalRuns.set(request, this.currentRunId);
    }
    if (fresh.length > 0) {
      this.approvals = [...this.approvals, ...fresh];
      this.restoreQuestionTools();
    }
  }

  /** В истории ещё нет результата, а наблюдатель не повторяет tool_started в ленту. */
  private restoreQuestionTools(): void {
    for (const request of this.approvals) {
      if (request.name !== "ask_user" || this.running.has(request.call_id)) continue;
      this.running.set(request.call_id, this.items.length);
      this.items.push({
        kind: "tool",
        id: this.id(),
        callId: request.call_id,
        name: request.name,
        preview: UserQuestion.safeParse(request.args).data?.question ?? request.description,
        status: "running",
        detail: "",
      });
    }
  }

  /** Убрать подтверждение по `call_id`; true, если оно было. */
  private dropApproval(callId: string): boolean {
    const next = this.approvals.filter((a) => a.call_id !== callId);
    if (next.length === this.approvals.length) return false;
    this.approvals = next;
    this.watchApprovals.delete(callId);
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

  /** Ошибка потока хода: `error` и уведомление уровня `error` (`busy` снимет `finishTurn`). */
  private fail(message: string): void {
    this.error = message;
    this.notice("error", message);
    this.changed();
  }

  /**
   * Конец потока хода (Python `_LiveReply.stop`): мысли и открытый блок закрываются, а
   * незавершённые инструменты закрываются с учётом принятого ответа. Открытый ask_user
   * остаётся у наблюдателя: сервер ждёт, а attach начнёт уже после approval_needed.
   */
  private finishTurn(rejectedEchoId?: string): void {
    this.dropThought();
    this.closeAssistant();
    for (const request of this.approvals) {
      if (request.name === "ask_user") this.watchApprovals.add(request.call_id);
    }
    this.clearApprovals("turn");
    this.finishWithoutResult("all");
    if (rejectedEchoId !== undefined) {
      const removed = this.items.findIndex((item) => item.id === rejectedEchoId);
      if (removed >= 0) {
        this.items.splice(removed, 1);
        for (const [callId, at] of this.running) {
          if (at > removed) this.running.set(callId, at - 1);
        }
      }
    }
    this.turnAbort = null;
    this.busy = false;
    this.changed();
  }

  /** Отметить изменение и запланировать одно уведомление на «кадр». */
  private changed(): void {
    this.dirty = true;
    if (this.disposed || this.framePending) return;
    this.framePending = true;
    const cancel = this.scheduler.schedule(() => {
      this.framePending = false;
      this.cancelFrame = null;
      for (const fn of [...this.listeners]) fn();
    });
    // синхронный планировщик уже вызвал `fn`: отмена не нужна
    if (this.framePending) this.cancelFrame = cancel;
  }

  private build(): SessionView {
    return Object.freeze({
      items: Object.freeze([...this.items]),
      busy: this.busy,
      ...(this.busy && this.turnAuthor ? { activeAuthor: this.turnAuthor } : {}),
      thought: this.thought,
      approvals: Object.freeze([...this.approvals]),
      usage: this.usage,
      cost: this.cost,
      todos: Object.freeze(this.todos.map((t) => Object.freeze({ ...t }))),
      error: this.error,
    });
  }
}
