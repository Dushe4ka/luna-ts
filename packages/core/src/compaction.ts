/**
 * Сводка старой истории, когда окно контекста заполняется.
 * Перенос `PY/packages/luna-core/src/luna_core/compaction.py`.
 */
import {
  type Message,
  messageText,
  resultText,
  type ToolResultBlock,
  type TurnEvent,
  toolCalls,
  userMessage,
} from "@luna/protocol";
import type { Hooks } from "./hooks.ts";
import { type CatalogEntries, lookup } from "./models/catalog.ts";
import { pyJsonDumps, pyJsonDumpsAscii, pyLen, pySlice, strip } from "./policy/pystr.ts";
import { StreamAccumulator } from "./providers/accumulator.ts";
import { contextSizes } from "./providers/retry.ts";
import type { ModelRequest, Provider } from "./providers/types.ts";
import type { Session } from "./session.ts";
import { type ContextEntry, patchDangling, summaryMessage } from "./store/context.ts";

export const SUMMARY_PROMPT = `You compress a coding session so the work can continue without the full transcript.
Write a dense summary in the language of the conversation with these sections:
Goal; Decisions and constraints; Files touched (paths and what changed); Commands run
and their results; Open problems and next steps. Keep exact names, paths, error
messages and numbers. Do not invent anything.`;

const IMAGE_TOKENS = 1500;
/** Неудачная или пустая автоматическая попытка ждёт столько новых записей до следующей. */
const BACKOFF_ENTRIES = 4;
/** После блокировки хуком `pre_compact` хук не спрашивается столько новых записей. */
const BLOCKED_BACKOFF_ENTRIES = 30;
/** Близко к окну backoff блокировки игнорируется: переполнение хуже уведомления. */
const FORCE_RATIO = 0.95;
/** Доля окна для входа суммаризатора и уменьшенного повторного запроса. */
const TRIM_RATIO = 0.7;
const OMITTED_MARKER = "[earlier part omitted]\n\n";

/** Что компакции нужно от агента; `Agent` это реализует. */
export interface CompactionHost {
  readonly provider: Provider;
  readonly model: string;
  readonly modelOverrides?: CatalogEntries | undefined;
  readonly hooks: Hooks;
  request(session: Session, opts?: { model?: string }): ModelRequest;
}

/** Грубый размер запроса: символы ÷ 4 плюс фиксированная цена картинки. */
export function estimateTokens(request: ModelRequest): number {
  let chars = pyLen(request.system);
  let images = 0;
  for (const message of request.messages) {
    for (const block of message.content) {
      if (block.type === "text") chars += pyLen(block.text);
      else if (block.type === "image") images++;
      else if (block.type === "tool_call") {
        chars += pyLen(pyJsonDumpsAscii(block.args)) + pyLen(block.name);
      } else if (block.type === "tool_result") {
        chars += pyLen(resultText(block));
        images += block.content.filter((p) => p.type === "image").length;
      }
    }
  }
  for (const t of request.tools) {
    chars += pyLen(pyJsonDumpsAscii(t.parameters)) + pyLen(t.description);
  }
  return Math.floor(chars / 4) + images * IMAGE_TOKENS;
}

function render(
  messages: readonly Message[],
  previous: string | null,
  maxTokens: number,
): string | undefined {
  const lines = previous ? [`<previous summary>\n${previous}\n</previous summary>`] : [];
  let firstAnswer: number | undefined;
  for (const m of messages) {
    if (m.role === "user") lines.push(`USER: ${messageText(m)}`);
    else if (m.role === "assistant") {
      const text = messageText(m);
      if (text) lines.push(`ASSISTANT: ${text}`);
      for (const c of toolCalls(m)) {
        lines.push(`TOOL CALL ${c.name}: ${pySlice(pyJsonDumps(c.args), 0, 500)}`);
      }
    } else {
      for (const r of m.content) {
        if (r.type !== "tool_result") continue;
        const flag = r.is_error ? " (error)" : "";
        const body = resultText(r);
        const answer = r.name === "ask_user";
        if (answer) firstAnswer ??= lines.length;
        lines.push(`TOOL RESULT ${r.name}${flag}: ${answer ? body : pySlice(body, 0, 2000)}`);
      }
    }
  }
  const transcript = lines.join("\n\n");
  const limitChars = maxTokens * 4;
  const length = pyLen(transcript);
  if (length <= limitChars) return transcript;
  const budget = Math.max(limitChars - pyLen(OMITTED_MARKER), 0);
  // Не фиксируем сводку, если из её входа исчезнет хотя бы часть ответа.
  if (firstAnswer !== undefined && pyLen(lines.slice(firstAnswer).join("\n\n")) > budget) return;
  if (budget === 0) return pySlice(OMITTED_MARKER, 0, limitChars);
  return OMITTED_MARKER + pySlice(transcript, -budget);
}

const windowKey = (provider: Provider, model: string) =>
  `context_window:${JSON.stringify([provider.name, model])}`;

export function knownWindow(
  session: Session,
  provider: Provider,
  model: string,
  catalog: number,
): number {
  const reported = session.state.get(windowKey(provider, model));
  return typeof reported === "number" ? Math.min(catalog, reported) : catalog;
}

/** Ответ пользователя неделим, в том числе при повторе после отказа провайдера. */
function canShorten(block: Message["content"][number]): block is ToolResultBlock {
  return block.type === "tool_result" && block.name !== "ask_user";
}

/** Сокращаем только текст результатов в копии запроса. Пары вызов–результат остаются целыми. */
export function fitToolResults(request: ModelRequest, budget: number): ModelRequest {
  const excess = estimateTokens(request) - budget;
  if (excess <= 0) return request;
  const marker = "\n[… tool output shortened for context …]\n";
  // Не заменяем короткие ответы маркерами, оставляем начало и конец каждого результата.
  const edge = 64;
  const minimum = marker.length + 2 * edge;
  let removable = 0;
  for (const message of request.messages) {
    for (const block of message.content) {
      if (!canShorten(block)) continue;
      for (const part of block.content) {
        if (part.type === "text") removable += Math.max(0, pyLen(part.text) - minimum);
      }
    }
  }
  // Small windows can run out of space even with just the two edges per result.
  // Keep tool pairing intact and give the newest page precedence over older excerpts.
  if (removable < excess * 4 && request.messages.some((m) => m.role === "tool")) {
    const latest = request.messages.findLast((m) => m.role === "tool");
    let changed = false;
    const messages = request.messages.map((message) => {
      if (message.role !== "tool" || message === latest) return message;
      const content = message.content.map((block) => {
        if (
          block.type !== "tool_result" ||
          !["search_documents", "read_attachment", "grep", "read_file"].includes(block.name ?? "")
        )
          return block;
        const content = block.content.map((part) => {
          if (part.type !== "text" || part.text.length <= 1) return part;
          changed = true;
          return { ...part, text: "…" };
        });
        return { ...block, content };
      });
      return { ...message, content };
    });
    if (changed || (request.maxTokens ?? 0) > 256) {
      const lean = { ...request, messages };
      const newest =
        latest?.content.reduce((n, b) => (canShorten(b) ? n + pyLen(resultText(b)) : n), 0) ?? 0;
      const needed = Math.max(
        0,
        estimateTokens(lean) - Math.floor(Math.max(0, newest - 720) / 4) - budget,
      );
      const release = Math.min(needed, Math.max(0, (request.maxTokens ?? 0) - 256));
      if (changed || release > 0)
        return fitToolResults(
          release ? { ...lean, maxTokens: (request.maxTokens ?? 0) - release } : lean,
          budget + release,
        );
    }
  }
  if (!removable) return request;
  const fraction = Math.min(1, (excess * 4) / removable);
  const messages = request.messages.map((message) => ({
    ...message,
    content: message.content.map((block) => {
      if (!canShorten(block)) return block;
      const content = block.content.map((part) => {
        if (part.type !== "text") return part;
        const available = pyLen(part.text) - minimum;
        if (available <= 0) return part;
        const half = edge + Math.floor((available * (1 - fraction)) / 2);
        // An abbreviated passage cannot certify a citation, even if its prefix survived.
        const prefix = pySlice(part.text, 0, half);
        const last = Array.from(prefix.matchAll(/\[S[1-9]\d*\] /g)).at(-1)?.index ?? -1;
        const head =
          last < 0 ? prefix : prefix.slice(0, last) + prefix.slice(last).replace(/^\[S\d+\]/, "…");
        const text = head + marker + pySlice(part.text, -half);
        return { ...part, text };
      });
      return { ...block, content };
    }),
  }));
  return { ...request, messages };
}

/**
 * Ход каждой записи и различные ходы, от старых к новым. Записи с одним `turnId` — один ход;
 * запись без хода — отдельный ход.
 */
function distinctTurnKeys(entries: readonly ContextEntry[]): { keys: unknown[]; order: unknown[] } {
  const keys = entries.map((e) => (e.turnId !== null ? e.turnId : Symbol("turn")));
  const seen = new Set<unknown>();
  const order: unknown[] = [];
  for (const key of keys) {
    if (!seen.has(key)) {
      seen.add(key);
      order.push(key);
    }
  }
  return { keys, order };
}

const notice = (level: "info" | "warn", text: string): TurnEvent => ({
  event: "notice",
  level,
  text,
});

export interface CompactorOptions {
  threshold?: number;
  keepTurns?: number;
  provider?: Provider;
  model?: string;
  maxSummaryTokens?: number;
}

/** Политика компакции; подключается через `AgentOptions.compactor`. */
export class Compactor {
  threshold: number;
  keepTurns: number;
  provider: Provider | undefined;
  model: string | undefined;
  maxSummaryTokens: number;

  constructor(opts: CompactorOptions = {}) {
    this.threshold = opts.threshold ?? 0.8;
    this.keepTurns = opts.keepTurns ?? 4;
    this.provider = opts.provider;
    this.model = opts.model;
    this.maxSummaryTokens = opts.maxSummaryTokens ?? 4000;
  }

  /**
   * Компакция, когда следующий запрос превысит порог. `window` — окно модели хода (после
   * ролей); без него — окно модели агента по умолчанию. Неудачная или пустая автоматическая
   * попытка не повторяется, пока сессия не вырастет на `BACKOFF_ENTRIES` записей; хук
   * `pre_compact`, заблокировавший попытку, не спрашивается `BLOCKED_BACKOFF_ENTRIES` записей.
   * `request` — уже собранный запрос шага (цикл не строит промпт и контекст дважды); нет —
   * собирается здесь.
   */
  async *maybeCompact(
    agent: CompactionHost,
    session: Session,
    opts: {
      window?: number;
      provider?: Provider;
      signal?: AbortSignal;
      request?: ModelRequest;
    } = {},
  ): AsyncGenerator<TurnEvent> {
    const request = opts.request ?? agent.request(session);
    const window = knownWindow(
      session,
      opts.provider ?? agent.provider,
      request.model,
      opts.window ?? lookup(request.model, agent.modelOverrides).contextWindow,
    );
    const estimated = estimateTokens(request);
    if (estimated < this.threshold * window) return;
    const { state } = session;
    const size = session.entries().length;
    const backoffAt = state.get("compaction_backoff");
    // отрицательная разница (история сократилась, например /undo) — метка устарела
    if (
      typeof backoffAt === "number" &&
      size - backoffAt >= 0 &&
      size - backoffAt < BACKOFF_ENTRIES
    )
      return;
    const blockedAt = state.get("compaction_blocked");
    if (typeof blockedAt === "number") {
      const nearLimit = estimated >= FORCE_RATIO * window;
      const fresh = size - blockedAt >= 0 && size - blockedAt < BLOCKED_BACKOFF_ENTRIES;
      if (fresh && !nearLimit) return;
      state.delete("compaction_blocked");
    }
    yield* this.run(agent, session, "", true, opts.signal);
  }

  /** Сводка всего до последних `keepTurns` ходов (вручную; backoff не действует). */
  async *compact(
    agent: CompactionHost,
    session: Session,
    opts: { instructions?: string; signal?: AbortSignal } = {},
  ): AsyncGenerator<TurnEvent> {
    yield* this.run(agent, session, opts.instructions ?? "", false, opts.signal);
  }

  /** Одна попытка после отказа до начала ответа. Оценку калибруем по отклонённому запросу. */
  async *recover(
    agent: CompactionHost,
    session: Session,
    provider: Provider,
    request: ModelRequest,
    error: string,
  ): AsyncGenerator<TurnEvent, { request: ModelRequest; budget: number } | undefined> {
    const sizes = contextSizes(error);
    if (sizes) session.state.set(windowKey(provider, request.model), sizes.window);
    const window = knownWindow(
      session,
      provider,
      request.model,
      lookup(request.model, agent.modelOverrides).contextWindow,
    );
    const estimated = estimateTokens(request);
    const available = window - Math.max(0, request.maxTokens ?? 0);
    const scale = sizes ? Math.min(1, estimated / sizes.requested) : 1;
    const budget = Math.floor(TRIM_RATIO * Math.min(estimated, available * scale));
    if (budget <= 0) return;
    const retry = yield* this.run(agent, session, "", true, request.signal, { request, budget });
    if (!retry || request.signal.aborted) return;
    yield notice("info", "context window exceeded; retrying with a shorter request");
    return { request: retry, budget };
  }

  private async *run(
    agent: CompactionHost,
    session: Session,
    instructions: string,
    automatic: boolean,
    signal: AbortSignal | undefined,
    recovery?: { request: ModelRequest; budget: number },
  ): AsyncGenerator<TurnEvent, ModelRequest | undefined> {
    const { state } = session;
    const entryCount = () => session.entries().length;
    const entries = session.entries();
    const { keys, order } = distinctTurnKeys(entries);
    let old: ContextEntry[] = [];
    const keepTurns = recovery ? 1 : this.keepTurns;
    if (order.length > keepTurns) {
      const firstKept =
        keepTurns > 0 ? keys.indexOf(order[order.length - keepTurns]) : entries.length;
      old = entries.slice(0, firstKept);
    }
    if (recovery && old.length === 0) {
      const retry = fitToolResults(recovery.request, recovery.budget);
      return estimateTokens(retry) <= recovery.budget ? retry : undefined;
    }
    if (old.length === 0) {
      if (automatic) state.set("compaction_backoff", entries.length);
      else yield notice("info", "nothing to compact yet");
      return;
    }
    const outcome = await agent.hooks.run(
      "pre_compact",
      { session_id: session.id, messages: old.length },
      { signal },
    );
    if (signal?.aborted) return; // отмену записывает цикл
    for (const note of outcome.notices) yield notice("info", note);
    if (outcome.block) {
      if (automatic) state.set("compaction_blocked", entryCount());
      yield notice("info", `compaction skipped: ${outcome.message || "blocked by a hook"}`);
      return;
    }
    let previous: string | null = null;
    for (const r of session.records()) {
      if (r.type === "compacted") previous = r.payload.summary as string;
    }
    const summarizeModel = this.model || agent.model;
    const provider = this.provider ?? agent.provider;
    const window = knownWindow(
      session,
      provider,
      summarizeModel,
      lookup(summarizeModel, agent.modelOverrides).contextWindow,
    );
    const focus = instructions ? `\n\nFocus of the summary: ${instructions}` : "";
    const inputBudget = Math.min(Math.trunc(window * TRIM_RATIO), recovery?.budget ?? window);
    const limit = inputBudget - Math.ceil((pyLen(SUMMARY_PROMPT) + pyLen(focus)) / 4);
    if (limit <= 0) {
      if (automatic) state.set("compaction_backoff", entryCount());
      yield notice("warn", "compaction failed: no room for the transcript");
      return;
    }
    const transcript = render(
      old.map((e) => e.message),
      previous,
      limit,
    );
    if (transcript === undefined) {
      if (automatic) state.set("compaction_backoff", entryCount());
      yield notice("warn", "Ответ не помещается в контекст сводки. История сохранена целиком.");
      return;
    }
    const request: ModelRequest = {
      model: summarizeModel,
      system: SUMMARY_PROMPT,
      messages: [userMessage(transcript + focus)],
      tools: [],
      maxTokens: Math.min(this.maxSummaryTokens, Math.floor(window / 4)),
      cache: true,
      signal: signal ?? new AbortController().signal,
    };
    const acc = new StreamAccumulator(provider.name);
    try {
      for await (const event of provider.stream(request)) acc.feed(event);
    } catch (err) {
      if (signal?.aborted) return; // отмену записывает цикл
      // Python ловит только ProviderError; любой другой сбой сводки тоже не роняет ход
      if (automatic) state.set("compaction_backoff", entryCount());
      const text = err instanceof Error ? err.message : String(err);
      yield notice("warn", `compaction failed: ${text}`);
      return;
    }
    if (signal?.aborted) return;
    const summary = strip(messageText(acc.message()));
    if (!summary) {
      if (automatic) state.set("compaction_backoff", entryCount());
      yield notice("warn", "compaction failed: the model returned an empty summary");
      return;
    }
    let retry: ModelRequest | undefined;
    if (recovery) {
      // Проверяем именно будущий контекст до записи отсечки в журнал.
      const messages = patchDangling([
        summaryMessage(summary),
        ...entries.slice(old.length).map((e) => e.message),
      ]);
      retry = fitToolResults({ ...recovery.request, messages }, recovery.budget);
      if (estimateTokens(retry) > recovery.budget) return;
    }
    state.delete("compaction_backoff");
    state.delete("compaction_blocked");
    const removed = old.length;
    session.append("compacted", {
      summary,
      upto_seq: (old[removed - 1] as ContextEntry).seq,
      removed,
    });
    yield { event: "compacted", summary, removed };
    return retry;
  }
}
