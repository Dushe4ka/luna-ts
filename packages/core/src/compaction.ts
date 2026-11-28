/**
 * Сводка старой истории, когда окно контекста заполняется.
 * Перенос `PY/packages/luna-core/src/luna_core/compaction.py`.
 */
import {
  type Message,
  messageText,
  resultText,
  type TurnEvent,
  toolCalls,
  userMessage,
} from "@luna/protocol";
import type { Hooks } from "./hooks.ts";
import { type CatalogEntries, lookup } from "./models/catalog.ts";
import { pyJsonDumps, pyJsonDumpsAscii, pyLen, pySlice, strip } from "./policy/pystr.ts";
import { StreamAccumulator } from "./providers/accumulator.ts";
import type { ModelRequest, Provider } from "./providers/types.ts";
import { type ContextEntry, contextEntries } from "./store/context.ts";
import type { EventLog } from "./store/eventlog.ts";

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
/** Вход суммаризатора обрезается до этой доли окна модели сводки. */
const TRIM_RATIO = 0.7;
const OMITTED_MARKER = "[earlier part omitted]\n\n";

/** Что компакции нужно от агента; `Agent` это реализует. */
export interface CompactionHost {
  readonly provider: Provider;
  readonly model: string;
  readonly modelOverrides?: CatalogEntries | undefined;
  readonly hooks: Hooks;
  readonly log: EventLog;
  request(sessionId: string, opts?: { model?: string }): ModelRequest;
  /** Состояние сессии в памяти процесса (Python `session.state`). */
  sessionState(sessionId: string): Map<string, unknown>;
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

function render(messages: readonly Message[], previous: string | null): string {
  const lines = previous ? [`<previous summary>\n${previous}\n</previous summary>`] : [];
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
        lines.push(`TOOL RESULT ${r.name}${flag}: ${pySlice(resultText(r), 0, 2000)}`);
      }
    }
  }
  return lines.join("\n\n");
}

/** Последняя часть `transcript` в пределах `maxTokens` (символы ÷ 4). */
function trimTranscript(transcript: string, maxTokens: number): string {
  const limitChars = maxTokens * 4;
  if (pyLen(transcript) <= limitChars) return transcript;
  const budget = Math.max(limitChars - pyLen(OMITTED_MARKER), 0);
  // Python `transcript[-0:]` — вся строка; `pySlice(s, -0)` ведёт себя так же
  return OMITTED_MARKER + pySlice(transcript, -budget);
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
   */
  async *maybeCompact(
    agent: CompactionHost,
    sessionId: string,
    opts: { window?: number; signal?: AbortSignal } = {},
  ): AsyncGenerator<TurnEvent> {
    const window = opts.window ?? lookup(agent.model, agent.modelOverrides).contextWindow;
    const estimated = estimateTokens(agent.request(sessionId));
    if (estimated < this.threshold * window) return;
    const state = agent.sessionState(sessionId);
    const size = contextEntries(agent.log.records(sessionId)).length;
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
    yield* this.run(agent, sessionId, "", true, opts.signal);
  }

  /** Сводка всего до последних `keepTurns` ходов (вручную; backoff не действует). */
  async *compact(
    agent: CompactionHost,
    sessionId: string,
    opts: { instructions?: string; signal?: AbortSignal } = {},
  ): AsyncGenerator<TurnEvent> {
    yield* this.run(agent, sessionId, opts.instructions ?? "", false, opts.signal);
  }

  private async *run(
    agent: CompactionHost,
    sessionId: string,
    instructions: string,
    automatic: boolean,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<TurnEvent> {
    const { log } = agent;
    const state = agent.sessionState(sessionId);
    const entryCount = () => contextEntries(log.records(sessionId)).length;
    const entries = contextEntries(log.records(sessionId));
    const { keys, order } = distinctTurnKeys(entries);
    let old: ContextEntry[] = [];
    if (order.length > this.keepTurns) {
      const firstKept =
        this.keepTurns > 0 ? keys.indexOf(order[order.length - this.keepTurns]) : entries.length;
      old = entries.slice(0, firstKept);
    }
    if (old.length === 0) {
      if (automatic) state.set("compaction_backoff", entries.length);
      else yield notice("info", "nothing to compact yet");
      return;
    }
    const outcome = await agent.hooks.run(
      "pre_compact",
      { session_id: sessionId, messages: old.length },
      { signal },
    );
    for (const note of outcome.notices) yield notice("info", note);
    if (signal?.aborted) return; // отмену записывает цикл
    if (outcome.block) {
      if (automatic) state.set("compaction_blocked", entryCount());
      yield notice("info", `compaction skipped: ${outcome.message || "blocked by a hook"}`);
      return;
    }
    let previous: string | null = null;
    for (const r of log.records(sessionId)) {
      if (r.type === "compacted") previous = r.payload.summary as string;
    }
    const summarizeModel = this.model || agent.model;
    const window = lookup(summarizeModel, agent.modelOverrides).contextWindow;
    let transcript = trimTranscript(
      render(
        old.map((e) => e.message),
        previous,
      ),
      Math.trunc(window * TRIM_RATIO),
    );
    if (instructions) transcript += `\n\nFocus of the summary: ${instructions}`;
    const provider = this.provider ?? agent.provider;
    const request: ModelRequest = {
      model: summarizeModel,
      system: SUMMARY_PROMPT,
      messages: [userMessage(transcript)],
      tools: [],
      maxTokens: this.maxSummaryTokens,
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
    state.delete("compaction_backoff");
    state.delete("compaction_blocked");
    const removed = old.length;
    log.append(sessionId, "compacted", {
      summary,
      upto_seq: (old[removed - 1] as ContextEntry).seq,
      removed,
    });
    yield { event: "compacted", summary, removed };
  }
}
