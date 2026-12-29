import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  type AgentOptions,
  askUser,
  buildContext,
  type CatalogEntries,
  Compactor,
  contextEntries,
  contextSizes,
  defineTool,
  EventLog,
  errorFromResponse,
  estimateTokens,
  FakeProvider,
  type HookResult,
  Hooks,
  type ModelEvent,
  type ModelRequest,
  ModelRoles,
  OpenAIChat,
  ok,
  Policy,
  type Provider,
  ProviderError,
  Session,
  SUMMARY_PROMPT,
  Workspace,
} from "@luna/core";
import {
  assistantMessage,
  emptyUsage,
  type Message,
  messageText,
  type TurnEvent,
  TurnEvent as TurnEventSchema,
  toolResultsMessage,
  userMessage,
} from "@luna/protocol";
import { z } from "zod";
import { pyJsonDumpsAscii } from "../src/policy/pystr.ts";

let dir: string;
let ws: Workspace;
let log: EventLog;
let sid: string;
let session: Session;

const user = (text: string) => userMessage(text);
const answer = (text: string) => assistantMessage([{ type: "text", text }]);

function appendTurns(session: string, from: number, to: number): void {
  for (let i = from; i < to; i++) {
    log.append(session, "turn_started", { turn_id: `t${i}` });
    log.append(session, "user", { message: user(`question ${i} ${"x".repeat(400)}`) });
    log.append(session, "assistant", {
      message: answer(`answer ${i} ${"y".repeat(400)}`),
      usage: emptyUsage(),
    });
  }
}

const appendMore = () => log.append(sid, "user", { message: user("more") });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "компакция-"));
  ws = new Workspace(dir);
  log = new EventLog(":memory:");
  sid = log.create(ws.root);
  session = Session.open(log, sid);
  appendTurns(sid, 0, 6);
});
afterEach(() => {
  log.close();
  rmSync(dir, { recursive: true, force: true });
});

function makeAgent(
  provider: Provider,
  opts: { window?: number; hooks?: Hooks; overrides?: CatalogEntries } = {},
  extra: Partial<AgentOptions> = {},
): Agent {
  return new Agent({
    provider,
    model: "tiny-model",
    system: "",
    tools: [],
    workspace: ws,
    policy: new Policy({ workspace: ws }),
    hooks: opts.hooks,
    modelOverrides: { "tiny-model": { window: opts.window ?? 100_000 }, ...opts.overrides },
    ...extra,
  });
}

async function all(gen: AsyncIterable<TurnEvent>): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const event of gen) {
    TurnEventSchema.parse(event);
    out.push(event);
  }
  return out;
}

const messages = (session = sid): Message[] => buildContext(log.records(session));
const texts = (session = sid): string[] => messages(session).map(messageText);
const sentText = (p: FakeProvider, i = 0): string =>
  messageText((p.requests[i] as ModelRequest).messages[0] as Message);
const isNotice = (e: TurnEvent | undefined): e is Extract<TurnEvent, { event: "notice" }> =>
  e?.event === "notice";
const noticeText = (e: TurnEvent | undefined): string => (isNotice(e) ? e.text : "");

describe("estimateTokens", () => {
  // test_estimate_tokens_counts_text_and_images
  test("counts text and images", () => {
    const req: ModelRequest = {
      model: "m",
      system: "s".repeat(400),
      messages: [user("u".repeat(400))],
      tools: [],
      cache: true,
      signal: new AbortController().signal,
    };
    const n = estimateTokens(req);
    expect(n).toBeGreaterThanOrEqual(190);
    expect(n).toBeLessThanOrEqual(260);
    const withImage: ModelRequest = {
      ...req,
      messages: [userMessage("", [{ type: "image", media_type: "image/png", data: "AA==" }])],
    };
    expect(estimateTokens(withImage)).toBe(100 + 1500);
  });

  test("tool calls count as ASCII JSON like Python json.dumps", () => {
    const req: ModelRequest = {
      model: "m",
      system: "",
      messages: [
        assistantMessage([{ type: "tool_call", id: "c", name: "ab", args: { k: "я" }, extra: {} }]),
      ],
      tools: [],
      cache: true,
      signal: new AbortController().signal,
    };
    // json.dumps({"k": "я"}) == '{"k": "\\u044f"}' — 15 символов, плюс имя "ab"
    expect(estimateTokens(req)).toBe(Math.floor(17 / 4));
  });

  test("DEL and astral characters escape like Python json.dumps", () => {
    expect(pyJsonDumpsAscii({ k: "\u007f" })).toBe('{"k": "\\u007f"}');
    expect(pyJsonDumpsAscii({ k: "~я😀" })).toBe('{"k": "~\\u044f\\ud83d\\ude00"}');
  });
});

describe("Compactor", () => {
  test("SUMMARY_PROMPT is the Python text", () => {
    expect(SUMMARY_PROMPT).toBe(
      "You compress a coding session so the work can continue without the full transcript.\n" +
        "Write a dense summary in the language of the conversation with these sections:\n" +
        "Goal; Decisions and constraints; Files touched (paths and what changed); Commands run\n" +
        "and their results; Open problems and next steps. Keep exact names, paths, error\n" +
        "messages and numbers. Do not invent anything.",
    );
  });

  // test_manual_compact_keeps_last_turns
  test("manual compact keeps the last turns", async () => {
    const summarizer = new FakeProvider([FakeProvider.text("SUMMARY of turns 0-1")]);
    const a = makeAgent(new FakeProvider([]));
    const c = new Compactor({ keepTurns: 4, provider: summarizer, model: "sum-model" });
    const events = await all(c.compact(a, session));
    expect(events).toEqual([{ event: "compacted", summary: "SUMMARY of turns 0-1", removed: 4 }]);
    const msgs = texts();
    expect(msgs[0]).toBe("<summary of the earlier conversation>\nSUMMARY of turns 0-1\n</summary>");
    expect(msgs[1]?.startsWith("question 2")).toBe(true);
    const sent = summarizer.requests[0] as ModelRequest;
    expect(sent.model).toBe("sum-model");
    expect(sent.system).toBe(SUMMARY_PROMPT);
    expect(sent.tools).toEqual([]);
    expect(sent.maxTokens).toBe(4000);
    expect(sentText(summarizer)).toContain("question 0");
    expect(sentText(summarizer)).not.toContain("question 2");
    const record = log.records(sid).find((r) => r.type === "compacted");
    expect(record?.payload).toEqual({
      summary: "SUMMARY of turns 0-1",
      upto_seq: 6,
      removed: 4,
    });
  });

  // test_second_compaction_folds_in_the_previous_summary
  test("a second compaction folds in the previous summary", async () => {
    const summarizer = new FakeProvider([FakeProvider.text("S1"), FakeProvider.text("S2")]);
    const a = makeAgent(new FakeProvider([]));
    const c = new Compactor({ keepTurns: 4, provider: summarizer });
    await all(c.compact(a, session));
    c.keepTurns = 1;
    await all(c.compact(a, session));
    expect(sentText(summarizer, 1)).toContain("<previous summary>\nS1\n</previous summary>");
    expect(texts()[0]?.split("S2").length).toBe(2);
    expect(texts()[1]?.startsWith("question 5")).toBe(true);
  });

  // test_nothing_to_compact
  test("nothing to compact", async () => {
    const c = new Compactor({ keepTurns: 10, provider: new FakeProvider([]) });
    const events = await all(c.compact(makeAgent(new FakeProvider([])), session));
    expect(events).toEqual([{ event: "notice", level: "info", text: "nothing to compact yet" }]);
  });

  // test_pre_compact_hook_can_block
  test("a pre_compact hook can block", async () => {
    const hooks = new Hooks();
    const seen: Record<string, unknown>[] = [];
    hooks.add("pre_compact", async (p) => {
      seen.push(p);
      return { block: true, message: "not now" };
    });
    const c = new Compactor({ provider: new FakeProvider([]) });
    const events = await all(c.compact(makeAgent(new FakeProvider([]), { hooks }), session));
    expect(events[0]).toEqual({
      event: "notice",
      level: "info",
      text: "compaction skipped: not now",
    });
    expect(seen).toEqual([{ session_id: sid, messages: 4, event: "pre_compact" }]);
  });

  test("a cancel during pre_compact shows no hook notices and writes nothing", async () => {
    const ac = new AbortController();
    const hooks = new Hooks();
    // первый хук даёт уведомление о таймауте, второй отменяет ход
    hooks.add("pre_compact", () => new Promise(() => {}), { timeoutMs: 10 });
    hooks.add("pre_compact", async () => {
      ac.abort();
      return null;
    });
    const summarizer = new FakeProvider([FakeProvider.text("S")]);
    const c = new Compactor({ provider: summarizer });
    const events = await all(
      c.compact(makeAgent(new FakeProvider([]), { hooks }), session, { signal: ac.signal }),
    );
    expect(events).toEqual([]);
    expect(summarizer.requests.length).toBe(0);
    expect(log.records(sid).some((r) => r.type === "compacted")).toBe(false);
  });

  // test_failure_leaves_history_alone
  test("a failure leaves history alone", async () => {
    const before = texts();
    const bad = new FakeProvider([[new ProviderError("boom", "server")]]);
    const events = await all(
      new Compactor({ provider: bad }).compact(makeAgent(new FakeProvider([])), session),
    );
    expect(isNotice(events[0]) && events[0].level).toBe("warn");
    expect(noticeText(events[0])).toBe("compaction failed: boom");
    expect(texts()).toEqual(before);
  });

  test("a non-provider error is a warning, not a crash", async () => {
    const bad = new FakeProvider([[new Error("kaput")]]);
    const a = makeAgent(new FakeProvider([]), { window: 1000 });
    const c = new Compactor({ keepTurns: 2, provider: bad });
    const events = await all(c.maybeCompact(a, session));
    expect(events).toEqual([{ event: "notice", level: "warn", text: "compaction failed: kaput" }]);
    expect(session.state.get("compaction_backoff")).toBe(contextEntries(log.records(sid)).length);
  });

  // test_compact_counts_distinct_turns_not_user_role_entries
  test("counts distinct turns, not user-role entries", async () => {
    const s = log.create(ws.root);
    for (let i = 0; i < 6; i++) {
      log.append(s, "turn_started", { turn_id: `t${i}` });
      log.append(s, "user", { message: user(`question ${i} ${"x".repeat(400)}`) });
      if (i === 4 || i === 5) log.append(s, "user", { message: user(`steer ${i}`) });
      log.append(s, "assistant", {
        message: answer(`answer ${i} ${"y".repeat(400)}`),
        usage: emptyUsage(),
      });
    }
    const summarizer = new FakeProvider([FakeProvider.text("SUMMARY of turns 0-1")]);
    const events = await all(
      new Compactor({ keepTurns: 4, provider: summarizer }).compact(
        makeAgent(new FakeProvider([])),
        Session.open(log, s),
      ),
    );
    expect(events).toEqual([{ event: "compacted", summary: "SUMMARY of turns 0-1", removed: 4 }]);
    const msgs = texts(s);
    expect(msgs[0]).toContain("SUMMARY of turns 0-1");
    expect(msgs[1]?.startsWith("question 2")).toBe(true);
    expect(msgs).toContain("steer 4");
    expect(msgs).toContain("steer 5");
  });

  // test_automatic_compaction_backs_off_after_failure
  test("automatic compaction backs off after a failure", async () => {
    const bad = new FakeProvider([
      [new ProviderError("boom", "server")],
      [new ProviderError("boom again", "server")],
    ]);
    const a = makeAgent(new FakeProvider([]), { window: 1000 });
    const c = new Compactor({ threshold: 0.8, keepTurns: 2, provider: bad });
    const warned = (events: TurnEvent[]) => events.some((e) => isNotice(e) && e.level === "warn");

    expect(warned(await all(c.maybeCompact(a, session)))).toBe(true);
    expect(bad.requests.length).toBe(1);
    expect(await all(c.maybeCompact(a, session))).toEqual([]);
    expect(await all(c.maybeCompact(a, session))).toEqual([]);
    expect(bad.requests.length).toBe(1);

    appendTurns(sid, 6, 8);
    const events = await all(c.maybeCompact(a, session));
    expect(warned(events)).toBe(true);
    expect(noticeText(events.at(-1))).toBe("compaction failed: boom again");
    expect(bad.requests.length).toBe(2);
  });

  // test_automatic_nothing_to_compact_is_silent
  test("automatic nothing-to-compact is silent", async () => {
    const a = makeAgent(new FakeProvider([]), { window: 1000 });
    const c = new Compactor({ threshold: 0.8, keepTurns: 10, provider: new FakeProvider([]) });
    for (let i = 0; i < 3; i++) expect(await all(c.maybeCompact(a, session))).toEqual([]);
  });

  test("сводка получает ответ ask_user целиком или сохраняет исходную историю", async () => {
    const s = Session.create(log, ws.root);
    const body = JSON.stringify({ answers: [`${"а".repeat(3000)} СТОП`] });
    s.append("turn_started", { turn_id: "t" });
    s.append("assistant", { message: FakeProvider.call("ask_user", { question: "Что?" }, "q") });
    s.append("tool_results", {
      message: toolResultsMessage([
        {
          type: "tool_result",
          name: "ask_user",
          call_id: "q",
          content: [{ type: "text", text: body }],
          is_error: false,
        },
      ]),
    });
    const provider = new FakeProvider([FakeProvider.text("summary")]);
    const compactor = new Compactor({ keepTurns: 0 });
    const events = await all(compactor.compact(makeAgent(provider, { window: 1024 }), s));
    expect(events.at(-1)).toMatchObject({ event: "notice", level: "warn" });
    expect(provider.requests).toHaveLength(0);
    expect(s.entries()).toHaveLength(2);
    await all(compactor.compact(makeAgent(provider), s));
    expect(sentText(provider)).toContain(body);
  });

  // test_oversized_transcript_is_trimmed
  test("an oversized transcript is trimmed", async () => {
    const summarizer = new FakeProvider([FakeProvider.text("SUMMARY")]);
    const a = makeAgent(new FakeProvider([]), { overrides: { "tiny-sum": { window: 200 } } });
    const events = await all(
      new Compactor({ keepTurns: 0, provider: summarizer, model: "tiny-sum" }).compact(a, session),
    );
    expect(events[0]?.event).toBe("compacted");
    const sent = sentText(summarizer);
    expect(sent.startsWith("[earlier part omitted]")).toBe(true);
    expect(sent.length).toBeLessThanOrEqual(560);
  });

  const auto = (c: Compactor, a: Agent) => all(c.maybeCompact(a, session, { window: 1500 }));

  // test_always_blocking_pre_compact_hook_backs_off
  test("an always-blocking pre_compact hook backs off", async () => {
    const calls: unknown[] = [];
    const hooks = new Hooks();
    hooks.add("pre_compact", async (p): Promise<HookResult> => {
      calls.push(p);
      return { block: true, message: "not now" };
    });
    const a = makeAgent(new FakeProvider([]), { hooks });
    const c = new Compactor({ provider: new FakeProvider([]) });
    const first = await auto(c, a);
    expect(first.length).toBe(1);
    expect(noticeText(first[0])).toContain("not now");
    for (let i = 0; i < 5; i++) {
      appendMore();
      expect(await auto(c, a)).toEqual([]);
    }
    expect(calls.length).toBe(1);
    // ручной /compact не подавляется
    const manual = await all(c.compact(a, session));
    expect(noticeText(manual[0])).toContain("not now");
    expect(calls.length).toBe(2);
    for (let i = 0; i < 30; i++) appendMore();
    const again = await auto(c, a);
    expect(again.length).toBe(1);
    expect(calls.length).toBe(3);
  });

  // test_blocked_marker_is_cleared_by_a_successful_compaction
  test("the blocked marker is cleared by a successful compaction", async () => {
    const state = { block: true };
    const hooks = new Hooks();
    hooks.add("pre_compact", async () => ({ block: state.block, message: "not now" }));
    const a = makeAgent(new FakeProvider([]), { hooks });
    const c = new Compactor({ provider: new FakeProvider([FakeProvider.text("SUMMARY")]) });
    for (let i = 0; i < 40; i++) appendMore();
    expect((await auto(c, a)).length).toBe(1);
    expect(session.state.has("compaction_blocked")).toBe(true);
    state.block = false;
    const manual = await all(c.compact(a, session));
    expect(manual.some((e) => e.event === "compacted")).toBe(true);
    expect(session.state.has("compaction_blocked")).toBe(false);
  });

  // test_blocked_marker_with_shrunk_history_counts_as_expired
  test("a blocked marker with shrunk history counts as expired", async () => {
    const a = makeAgent(new FakeProvider([]));
    const c = new Compactor({ provider: new FakeProvider([FakeProvider.text("S")]) });
    session.state.set("compaction_blocked", contextEntries(log.records(sid)).length + 80);
    const events = await auto(c, a);
    expect(events.some((e) => e.event === "compacted")).toBe(true);
  });

  // test_blocked_backoff_is_overridden_near_the_window
  test("the blocked backoff is overridden near the window", async () => {
    let calls = 0;
    const hooks = new Hooks();
    hooks.add("pre_compact", async () => {
      calls++;
      return { block: true, message: "no" };
    });
    const a = makeAgent(new FakeProvider([]), { hooks });
    const c = new Compactor({ provider: new FakeProvider([]) });
    expect((await auto(c, a)).length).toBe(1);
    expect(await auto(c, a)).toEqual([]);
    const tight = await all(c.maybeCompact(a, session, { window: 1100 }));
    expect(calls).toBe(2);
    expect(tight.length).toBeGreaterThan(0);
  });
});

describe("context", () => {
  test("entries after the compaction cut keep their turn ids; dangling calls are patched", () => {
    const s = log.create(ws.root);
    log.append(s, "turn_started", { turn_id: "a" });
    log.append(s, "user", { message: user("old") });
    const cut = log.append(s, "assistant", { message: answer("old answer"), usage: emptyUsage() });
    log.append(s, "compacted", { summary: "SUM", upto_seq: cut, removed: 2 });
    log.append(s, "turn_started", { turn_id: "b" });
    log.append(s, "user", { message: user("new") });
    log.append(s, "assistant", {
      message: assistantMessage([{ type: "tool_call", id: "c1", name: "x", args: {}, extra: {} }]),
      usage: emptyUsage(),
    });
    expect(contextEntries(log.records(s)).map((e) => [e.turnId, messageText(e.message)])).toEqual([
      ["b", "new"],
      ["b", ""],
    ]);
    const msgs = buildContext(log.records(s));
    expect(msgs.map((m) => m.role)).toEqual(["user", "user", "assistant", "tool"]);
    expect(messageText(msgs[0] as Message)).toBe(
      "<summary of the earlier conversation>\nSUM\n</summary>",
    );
  });
});

/** Провайдер, чей поток ничего не отдаёт, пока ход не отменят. */
class BlockingProvider implements Provider {
  readonly name = "blocking";
  readonly requests: ModelRequest[] = [];
  started = Promise.withResolvers<void>();

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    this.requests.push(request);
    this.started.resolve();
    await new Promise<void>((_, reject) => {
      const fail = () => reject(request.signal.reason);
      if (request.signal.aborted) fail();
      else request.signal.addEventListener("abort", fail, { once: true });
    });
  }
}

describe("compaction in the loop", () => {
  // test_loop_compacts_automatically_at_the_threshold
  test("the loop compacts automatically at the threshold", async () => {
    const main = new FakeProvider([FakeProvider.text("SUMMARY"), FakeProvider.text("fine")]);
    const a = makeAgent(
      main,
      { window: 1000 },
      { compactor: new Compactor({ threshold: 0.8, keepTurns: 2 }) },
    );
    const events = await all(a.run(session, { text: "next" }));
    expect(events.some((e) => e.event === "compacted")).toBe(true);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(sentText(main, 1)).toContain("SUMMARY");
  });

  test("the system prompt is built once per turn and the context once per step", async () => {
    let built = 0;
    const main = new FakeProvider([
      FakeProvider.call("no_such_tool", {}),
      FakeProvider.text("done"),
      FakeProvider.text("second turn"),
    ]);
    const a = makeAgent(
      main,
      {},
      {
        system: () => `sys ${++built}`,
        compactor: new Compactor({ threshold: 0.8, keepTurns: 2 }),
      },
    );
    const contexts = spyOn(session, "messages");
    await all(a.run(session, { text: "go" }));
    expect(built).toBe(1);
    expect(contexts).toHaveBeenCalledTimes(2); // два шага, а не компакция + запрос на каждом
    expect(main.requests.map((r) => r.system)).toEqual(["sys 1", "sys 1"]);
    await all(a.run(session, { text: "again" }));
    expect(built).toBe(2); // следующий ход видит изменения
    expect(main.requests[2]?.system).toBe("sys 2");
    contexts.mockRestore();
  });

  // test_cancel_during_compaction_is_observed
  test("a cancel during compaction is observed", async () => {
    const blocking = new BlockingProvider();
    const a = makeAgent(
      new FakeProvider([FakeProvider.text("hi")]),
      {},
      { compactor: new Compactor({ threshold: 0, keepTurns: 0, provider: blocking }) },
    );
    const ac = new AbortController();
    const done = all(a.run(session, { text: "go" }, ac.signal));
    await blocking.started.promise;
    ac.abort();
    const events = await done;
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(blocking.requests.length).toBe(1);
    const records = log.records(sid);
    expect(records.some((r) => r.type === "compacted")).toBe(false);
    expect(records.filter((r) => r.type === "cancelled").length).toBe(1);
  });

  // test_compaction_uses_the_turns_resolved_model_window
  test("compaction uses the turn's resolved model window", async () => {
    const main = new FakeProvider([FakeProvider.text("ok")]);
    const summarizer = new FakeProvider([FakeProvider.text("SUMMARY")]);
    const a = new Agent({
      provider: main,
      model: "big",
      system: "",
      tools: [],
      workspace: ws,
      roles: new ModelRoles({ plan: "thinker" }),
      policy: new Policy({ workspace: ws, planMode: true }),
      modelOverrides: { big: { window: 100_000 }, thinker: { window: 1000 } },
      compactor: new Compactor({ threshold: 0.8, keepTurns: 1, provider: summarizer }),
    });
    const events = await all(a.run(session, { text: "next" }));
    expect(events.some((e) => e.event === "compacted")).toBe(true);
  });
});

const overflowText =
  "LiteLLM.ContextWindowExceededError:litellm.BadRequestError: Context WindowExceededError:OpenAI exception - request (102010 tokens) exceeds the lable context size (88832 tokens) try increasing it model = qwen3.8-27b context_window_fallbacks=None.Fallbacks=None";
const overflow = () => new ProviderError(overflowText, "context_length", 400);

describe("context overflow recovery", () => {
  test.each([false, true])(
    "ask_user без вложений сохраняет ответ при переполнении (отказ провайдера %s)",
    async (rejected) => {
      const s = Session.create(log, ws.root);
      const reply = `${"я".repeat(2990)} НЕ УДАЛЯТЬ`;
      const main = new FakeProvider([
        FakeProvider.call("ask_user", { question: "Что сделать?" }),
        [overflow()],
        FakeProvider.text("unexpected"),
      ]);
      const agent = makeAgent(
        main,
        { window: rejected ? 100_000 : 1024 },
        { tools: [askUser], maxTokens: 256, compactor: new Compactor({ keepTurns: 0 }) },
      );
      const events: TurnEvent[] = [];
      for await (const event of agent.run(s, { text: "go" })) {
        events.push(event);
        if (event.event === "approval_needed") {
          for (const request of event.value.action_requests)
            s.decide(request.call_id, { type: "edit", args: { answers: [reply] } });
        }
      }
      expect(events.at(-1)).toMatchObject({
        event: "error",
        kind: "context_length",
        message: expect.stringContaining("Ответ не помещается"),
      });
      expect(main.requests).toHaveLength(rejected ? 2 : 1);
      expect(JSON.stringify(s.messages())).toContain(reply);
      if (rejected) expect(JSON.stringify(main.requests[1]?.messages)).toContain(reply);
    },
  );

  test("extracts only credible token counts, including LiteLLM's misspelled label", () => {
    expect(contextSizes(overflowText)).toEqual({ requested: 102010, window: 88832 });
    expect(contextSizes(overflowText.replace("88832", "0"))).toBeNull();
    expect(contextSizes(overflowText.replace("88832", "102011"))).toBeNull();
    expect(contextSizes("model qwen3.8-27b max_tokens=4000")).toBeNull();
    for (const status of [400, 413, 422, 502]) {
      const err = errorFromResponse(status, overflowText, new Headers());
      expect(err.kind).toBe("context_length");
      expect(err.retryable).toBe(false);
    }
    expect(errorFromResponse(429, overflowText, new Headers()).kind).toBe("rate_limit");
    expect(errorFromResponse(403, overflowText, new Headers()).kind).toBe("auth");
  });

  test("an SSE overflow bypasses the adapter's ordinary server retries", async () => {
    let attempts = 0;
    const provider = new OpenAIChat({
      apiKey: null,
      sleep: async () => {},
      fetch: async () => {
        attempts++;
        return new Response(`data: ${JSON.stringify({ error: { message: overflowText } })}\n\n`);
      },
    });
    const events = await all(makeAgent(provider).run(session, { text: "next" }));
    expect(events.at(-1)).toMatchObject({ event: "error", kind: "context_length" });
    expect(attempts).toBe(1);
  });

  test("LiteLLM: shrink both the summary input and the actual chat payload, even within keepTurns", async () => {
    const s = Session.create(log, ws.root);
    const original = "фрагмент ".repeat(32_000);
    s.append("turn_started", { turn_id: "old" });
    s.append("user", { message: user(original) });
    const bodies: string[] = [];
    const provider = new OpenAIChat({
      apiKey: null,
      name: "custom",
      fetch: async (_, init) => {
        bodies.push(String(init.body));
        if (bodies.length === 1)
          return new Response(JSON.stringify({ error: { message: overflowText } }), {
            status: 400,
          });
        const content = bodies.length === 2 ? "short summary" : "done";
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
        );
      },
    });
    const agent = makeAgent(provider, {}, { compactor: new Compactor(), maxSteps: 1 });
    const events = await all(agent.run(s, { text: "continue" }));
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(events.filter((e) => e.event === "compacted")).toHaveLength(1);
    expect(bodies).toHaveLength(3);
    expect(bodies[1]).toContain(SUMMARY_PROMPT.slice(0, 30));
    const rejectedLength = (bodies[0] as string).length;
    expect(bodies[1]?.length).toBeLessThan(rejectedLength * 0.65);
    expect(bodies[2]?.length).toBeLessThan(rejectedLength * 0.1);
    expect(bodies[2]).toContain("short summary");
    expect(bodies[2]).toContain("continue");
    expect(s.records().find((r) => r.type === "user")?.payload.message).toEqual(user(original));
    expect(s.records().some((r) => r.type === "turn_error")).toBe(false);
  });

  test("the reported window lowers the next automatic threshold only for the affected model", async () => {
    const main = new FakeProvider([
      [
        new ProviderError(
          "request (1600 tokens) exceeds the context size (1400 tokens)",
          "context_length",
        ),
      ],
      FakeProvider.text("first summary"),
      FakeProvider.text("done"),
      FakeProvider.text("next summary"),
      FakeProvider.text("done"),
    ]);
    const compactor = new Compactor();
    const agent = makeAgent(main, {}, { compactor });
    await all(agent.run(session, { text: "next" }));
    appendTurns(sid, 6, 12);
    const other = makeAgent(main, {}, { model: "other", compactor });
    expect(await all(compactor.maybeCompact(other, session))).toEqual([]);
    const events = await all(agent.run(session, { text: "again" }));
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(main.requests[3]?.system).toBe(SUMMARY_PROMPT);
    const summary = main.requests[3] as ModelRequest;
    expect(estimateTokens(summary) + (summary.maxTokens ?? 0)).toBeLessThan(1400);
    expect(sentText(main, 4)).toContain("next summary");
  });

  test("one long turn: sends shorter tool results, keeps pairs and originals across steps", async () => {
    const s = Session.create(log, ws.root);
    let runs = 0;
    const output = `start${"я".repeat(28_000)}end`;
    const tool = defineTool({
      name: "once",
      description: "Produce output.",
      params: z.object({}),
      run: async () => {
        runs++;
        return ok(output);
      },
    });
    const main = new FakeProvider([
      FakeProvider.call("once", {}, "id1"),
      [overflow()],
      FakeProvider.call("missing", {}, "id2"),
      FakeProvider.text("done"),
    ]);
    const agent = makeAgent(main, {}, { compactor: new Compactor(), tools: [tool] });
    const events = await all(agent.run(s, { text: "go" }));
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(runs).toBe(1);
    expect(main.requests).toHaveLength(4);
    for (const request of main.requests.slice(2)) {
      expect(estimateTokens(request)).toBeLessThan(
        estimateTokens(main.requests[1] as ModelRequest) * 0.65,
      );
      expect(request.messages.slice(0, 3).map((m) => m.role)).toEqual([
        "user",
        "assistant",
        "tool",
      ]);
      expect(request.messages[2]?.content[0]).toMatchObject({
        type: "tool_result",
        call_id: "id1",
      });
      expect(JSON.stringify(request.messages)).toContain("start");
      expect(JSON.stringify(request.messages)).toContain("end");
    }
    expect(JSON.stringify(main.requests[1]?.messages)).toContain(output);
    expect(JSON.stringify(s.messages())).toContain(output);
    expect(s.records().filter((r) => r.type === "user")).toHaveLength(1);
  });

  test("repeated overflow is terminal, even when the retry produces a tool call first", async () => {
    const main = new FakeProvider([
      [overflow()],
      FakeProvider.text("S"),
      FakeProvider.call("missing", {}),
      [overflow()],
    ]);
    const agent = makeAgent(main, {}, { compactor: new Compactor() });
    const events = await all(agent.run(session, { text: "next" }));
    expect(events.at(-1)).toMatchObject({ event: "error", kind: "context_length" });
    expect(main.requests).toHaveLength(4);
    expect(session.records().filter((r) => r.type === "turn_error")).toHaveLength(1);
  });

  test("a failed summary leaves the original context error and history intact", async () => {
    const main = new FakeProvider([[overflow()], [new ProviderError("summary failed", "server")]]);
    const agent = makeAgent(main, {}, { compactor: new Compactor() });
    const before = messages();
    const events = await all(agent.run(session, { text: "next" }));
    expect(events.at(-1)).toMatchObject({ event: "error", kind: "context_length" });
    expect(main.requests).toHaveLength(2);
    expect(messages()).toEqual([...before, user("next")]);
  });

  test("a second overflow on the retry ends the turn once", async () => {
    const main = new FakeProvider([[overflow()], FakeProvider.text("S"), [overflow()]]);
    const agent = makeAgent(main, {}, { compactor: new Compactor() });
    const events = await all(agent.run(session, { text: "next" }));
    expect(events.at(-1)).toMatchObject({ event: "error", kind: "context_length" });
    expect(events.filter((e) => e.event === "error")).toHaveLength(1);
    expect(main.requests).toHaveLength(3);
  });

  test("an oversized summary is neither committed nor retried", async () => {
    const main = new FakeProvider([[overflow()], FakeProvider.text("S".repeat(10_000))]);
    const agent = makeAgent(main, {}, { compactor: new Compactor() });
    const before = messages();
    const events = await all(agent.run(session, { text: "next" }));
    expect(events.at(-1)).toMatchObject({ event: "error", kind: "context_length" });
    expect(main.requests).toHaveLength(2);
    expect(messages()).toEqual([...before, user("next")]);
  });

  test("emergency compaction respects pre_compact and leaves the cut untouched", async () => {
    const hooks = new Hooks();
    hooks.add("pre_compact", async () => ({ block: true, message: "no summary" }));
    const main = new FakeProvider([[overflow()]]);
    const agent = makeAgent(main, { hooks }, { compactor: new Compactor() });
    const events = await all(agent.run(session, { text: "next" }));
    expect(events.some((e) => noticeText(e).includes("no summary"))).toBe(true);
    expect(events.at(-1)).toMatchObject({ event: "error", kind: "context_length" });
    expect(main.requests).toHaveLength(1);
    expect(session.records().some((r) => r.type === "compacted")).toBe(false);
  });

  test("cancelling the summary cancels the turn without a retry", async () => {
    const ac = new AbortController();
    const blocking = new BlockingProvider();
    const main = new FakeProvider([[overflow()]]);
    const agent = makeAgent(main, {}, { compactor: new Compactor({ provider: blocking }) });
    const done = all(agent.run(session, { text: "go" }, ac.signal));
    await blocking.started.promise;
    ac.abort();
    const events = await done;
    expect(events.at(-1)?.event).toBe("cancelled");
    expect(main.requests).toHaveLength(1);
    expect(session.records().some((r) => r.type === "compacted" || r.type === "turn_error")).toBe(
      false,
    );
  });

  test("no retry after a delta, or when there is only the current user input", async () => {
    const main = new FakeProvider([
      [{ type: "text_delta", text: "partial" }, overflow()],
      [overflow()],
    ]);
    const agent = makeAgent(main, {}, { compactor: new Compactor() });
    await all(agent.run(session, { text: "next" }));
    expect(texts().at(-1)).toBe("partial");
    const fresh = Session.create(log, ws.root);
    const events = await all(agent.run(fresh, { text: "only" }));
    expect(events.at(-1)).toMatchObject({ event: "error", kind: "context_length" });
    expect(main.requests).toHaveLength(2);
  });
});
