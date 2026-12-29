import { describe, expect, test } from "bun:test";
import type { IndexedTurnEvent, Submission, WireDecision } from "@luna/client";
import { ServerError } from "@luna/client";
import { emptyUsage, type TurnEvent, type Usage } from "@luna/protocol";
import {
  type Item,
  type Scheduler,
  type SessionClient,
  SessionStore,
  type WatchTimers,
} from "../src/index.ts";

/** Ручной планировщик: «кадр» наступает, только когда тест вызывает `flush`. */
class ManualScheduler implements Scheduler {
  private queue: (() => void)[] = [];
  scheduled = 0;

  schedule(fn: () => void): () => void {
    this.scheduled += 1;
    this.queue.push(fn);
    return () => {
      this.queue = this.queue.filter((f) => f !== fn);
    };
  }

  flush(): void {
    const queue = this.queue;
    this.queue = [];
    for (const fn of queue) fn();
  }
}

/** Ворота: поток ждёт, пока тест не откроет их. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

interface FakeOptions {
  events?: TurnEvent[];
  /** Ждать этих ворот перед концом потока хода. */
  hold?: Promise<void>;
  throwAfter?: Error;
  history?: Record<string, unknown>[];
  submission?: Submission;
  attach?: IndexedTurnEvent[];
  holdAttach?: Promise<void>;
}

/** Клиент без HTTP: те же методы, что у `LunaClient`, записывают вызовы. */
function fakeClient(opts: FakeOptions = {}) {
  const calls = {
    send: [] as { sessionId: string; text: string; options: unknown }[],
    submission: [] as { sessionId: string; key: string }[],
    decide: [] as { sessionId: string; callId: string; decision: WireDecision }[],
    cancel: [] as string[],
    attach: [] as { sessionId: string; after: number | undefined }[],
  };
  const client: SessionClient = {
    async *send(sessionId, text, options) {
      calls.send.push({ sessionId, text, options });
      for (const event of opts.events ?? []) yield event;
      if (opts.hold) await opts.hold;
      if (opts.throwAfter) throw opts.throwAfter;
    },
    async getSubmission(sessionId: string, key: string) {
      calls.submission.push({ sessionId, key });
      if (opts.submission === undefined) throw new ServerError("not found", { status: 404 });
      return opts.submission;
    },
    async decide(sessionId, callId, decision) {
      calls.decide.push({ sessionId, callId, decision });
    },
    async cancel(sessionId) {
      calls.cancel.push(sessionId);
      return true;
    },
    async history() {
      return (opts.history ?? []) as never;
    },
    async *attach(sessionId, options) {
      calls.attach.push({ sessionId, after: options?.after });
      for (const event of opts.attach ?? []) yield event;
      if (opts.holdAttach) await opts.holdAttach;
    },
    async runCommand() {
      return { text: "", notices: [] } as never;
    },
  };
  return { client, calls };
}

function makeStore(opts: FakeOptions = {}) {
  const { client, calls } = fakeClient(opts);
  const scheduler = new ManualScheduler();
  const store = new SessionStore({ client, sessionId: "s1", workdir: "/w", scheduler });
  return { store, calls, scheduler };
}

const usage = (input: number, output: number): Usage => ({ ...emptyUsage(), input, output });

/** Элементы без id и времени инструментов: они генерируются и в сравнении не важны. */
const shape = (items: readonly Item[]) =>
  items.map((item) => {
    const { id: _id, ...rest } = item;
    if (rest.kind !== "tool") return rest;
    const { startedAt: _s, finishedAt: _f, ...tool } = rest;
    return tool;
  });

/** Хранилище с ручными часами для длительности инструментов. */
function timedStore(opts: FakeOptions = {}) {
  const { client } = fakeClient(opts);
  const clock = { ms: 1_000 };
  const store = new SessionStore({
    client,
    sessionId: "s1",
    workdir: "/w",
    scheduler: new ManualScheduler(),
    now: () => clock.ms,
  });
  return { store, clock };
}

/** Элемент-инструмент снимка по `callId`. */
function toolOf(items: readonly Item[], callId: string) {
  const item = items.find((i) => i.kind === "tool" && i.callId === callId);
  if (item?.kind !== "tool") throw new Error(`нет инструмента ${callId}`);
  return item;
}

test("автор ответа сохраняется в потоке и истории без переноса на следующий ход", async () => {
  const author = {
    ref: { scope: "user" as const, id: "research" },
    name: "Исследователь",
    avatar: 3,
  };
  const { store } = timedStore({
    history: [
      { role: "assistant", content: "Один", author },
      { role: "assistant", content: "Два" },
    ],
  });
  store.apply({ event: "turn_started", turn_id: "a", author });
  store.apply({ event: "text_delta", text: "Один" });
  expect(store.getSnapshot().items[0]).toMatchObject({ author });
  store.apply({ event: "turn_started", turn_id: "b" });
  store.apply({ event: "text_delta", text: "Два" });
  expect(store.getSnapshot().items[1]).toMatchObject({ text: "Два" });
  expect(store.getSnapshot().items[1]).not.toHaveProperty("author");
  await store.loadHistory();
  expect(store.getSnapshot().items[0]).toMatchObject({ author });
  expect(store.getSnapshot().items[1]).not.toHaveProperty("author");
  store.dispose();
});

test("точный путь документа доступен в ленте и после чтения истории", async () => {
  const path = "Готовые отчёты/План  ремонта с уточнениями заказчика.xlsx";
  const item = { name: "write_file", args_preview: "обрезано…", call_id: "doc" };
  const { store } = timedStore({
    history: [{ role: "tool", ...item, ok: true, document_path: path }],
  });
  store.apply({ event: "tool_started", ...item, args: { content: "текст", file_path: path } });
  expect(toolOf(store.getSnapshot().items, "doc").documentPath).toBe(path);
  await store.loadHistory();
  expect(store.getSnapshot().items[0]).toMatchObject({ documentPath: path, status: "ok" });
  store.dispose();
});

describe("SessionStore: время инструментов", () => {
  test("tool_started и tool_finished ставят startedAt/finishedAt по часам хранилища", () => {
    const { store, clock } = timedStore();
    store.apply({
      event: "tool_started",
      call_id: "c1",
      name: "bash",
      args: {},
      args_preview: "ls",
    });
    expect(toolOf(store.getSnapshot().items, "c1")).toMatchObject({ startedAt: 1_000 });
    expect(toolOf(store.getSnapshot().items, "c1").finishedAt).toBeUndefined();
    clock.ms = 2_234;
    store.apply({
      event: "tool_finished",
      call_id: "c1",
      name: "bash",
      ok: true,
      detail: "",
      duration: 9,
    });
    expect(toolOf(store.getSnapshot().items, "c1")).toMatchObject({
      status: "ok",
      startedAt: 1_000,
      finishedAt: 2_234,
    });
  });

  test("быстрый инструмент (старт и финиш в одном кадре) получает оба момента", () => {
    const { store } = timedStore();
    store.apply({ event: "tool_started", call_id: "c1", name: "bash", args: {}, args_preview: "" });
    store.apply({
      event: "tool_finished",
      call_id: "c1",
      name: "bash",
      ok: false,
      detail: "x",
      duration: 0,
    });
    expect(toolOf(store.getSnapshot().items, "c1")).toMatchObject({
      startedAt: 1_000,
      finishedAt: 1_000,
    });
  });

  test("обрыв хода: незавершённый инструмент получает finishedAt", async () => {
    const { store, clock } = timedStore({
      events: [
        { event: "tool_started", call_id: "c1", name: "execute", args: {}, args_preview: "make" },
      ],
    });
    clock.ms = 1_500;
    await store.send("собери");
    const tool = toolOf(store.getSnapshot().items, "c1");
    expect(tool).toMatchObject({ status: "failed", detail: "прервано", startedAt: 1_500 });
    expect(tool.finishedAt).toBe(1_500);
  });

  test("у истории времени нет", async () => {
    const { store } = timedStore({
      history: [{ role: "tool", name: "read_file", args_preview: "a.py", ok: true, detail: "ok" }],
    });
    await store.loadHistory();
    const item = store.getSnapshot().items[0];
    expect(item?.kind).toBe("tool");
    if (item?.kind !== "tool") return;
    expect(item.startedAt).toBeUndefined();
    expect(item.finishedAt).toBeUndefined();
  });
});

describe("SessionStore: лента хода", () => {
  test("текст до и после инструмента — два блока, инструмент между ними", async () => {
    const { store } = makeStore({
      events: [
        { event: "turn_started", turn_id: "t1" },
        { event: "text_delta", text: "Смотрю " },
        { event: "text_delta", text: "файл." },
        { event: "tool_started", call_id: "c1", name: "read_file", args: {}, args_preview: "a.py" },
        {
          event: "tool_finished",
          call_id: "c1",
          name: "read_file",
          ok: true,
          detail: "10 строк",
          duration: 0.1,
        },
        { event: "text_delta", text: "Готово." },
        { event: "turn_done", usage: usage(3, 4), cost: 0.5, stop_reason: "end_turn" },
      ],
    });
    await store.send("привет");
    const view = store.getSnapshot();
    expect(shape(view.items)).toEqual([
      { kind: "user", text: "привет", turnId: "t1" },
      { kind: "assistant", text: "Смотрю файл.", done: true },
      {
        kind: "tool",
        callId: "c1",
        name: "read_file",
        preview: "a.py",
        status: "ok",
        detail: "10 строк",
      },
      { kind: "assistant", text: "Готово.", done: true },
    ]);
    expect(view.busy).toBe(false);
    expect(view.usage).toEqual(usage(3, 4));
    expect(view.cost).toBe(0.5);
    expect(view.error).toBeNull();
  });

  test("send передаёт клиенту workdir и картинки", async () => {
    const { store, calls } = makeStore();
    await store.send("смотри", { images: [{ media_type: "image/png", data: "AAA" }] });
    expect(calls.send).toHaveLength(1);
    expect(calls.send[0]?.sessionId).toBe("s1");
    expect(calls.send[0]?.options).toMatchObject({
      workdir: "/w",
      images: [{ media_type: "image/png", data: "AAA" }],
    });
  });

  test("мысли: последняя непустая строка; текст сбрасывает", () => {
    const { store } = makeStore();
    store.apply({ event: "thinking_delta", text: "сначала план\n" });
    store.apply({ event: "thinking_delta", text: "потом  " });
    store.apply({ event: "thinking_delta", text: "проверка\n\n" });
    expect(store.getSnapshot().thought).toBe("потом  проверка");
    store.apply({ event: "text_delta", text: "Ответ" });
    expect(store.getSnapshot().thought).toBe("");
    store.apply({ event: "thinking_delta", text: "ещё" });
    expect(store.getSnapshot().thought).toBe("ещё");
    store.apply({ event: "tool_started", call_id: "c", name: "x", args: {}, args_preview: "" });
    expect(store.getSnapshot().thought).toBe("");
  });

  test("уведомление закрывает текущий блок текста", () => {
    const { store } = makeStore();
    store.apply({ event: "text_delta", text: "до" });
    store.apply({ event: "notice", level: "warn", text: "внимание" });
    store.apply({ event: "text_delta", text: "после" });
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "assistant", text: "до", done: true },
      { kind: "notice", level: "warn", text: "внимание" },
      { kind: "assistant", text: "после", done: false },
    ]);
  });

  test("usage_delta суммируется, todos заменяют список", () => {
    const { store } = makeStore();
    store.apply({ event: "usage_delta", usage: usage(1, 2) });
    store.apply({ event: "usage_delta", usage: usage(10, 20) });
    expect(store.getSnapshot().usage).toEqual(usage(11, 22));
    store.apply({ event: "todos", todos: [{ content: "a", status: "pending" }] });
    store.apply({ event: "todos", todos: [{ content: "b", status: "completed" }] });
    expect(store.getSnapshot().todos).toEqual([{ content: "b", status: "completed" }]);
  });

  test("error и cancelled дают уведомления и снимают busy", () => {
    const { store } = makeStore();
    store.apply({ event: "error", message: "провайдер упал", kind: "provider" });
    store.apply({ event: "cancelled" });
    const view = store.getSnapshot();
    expect(shape(view.items)).toEqual([
      { kind: "notice", level: "error", text: "провайдер упал" },
      { kind: "notice", level: "dim", text: "прервано" },
    ]);
    expect(view.error).toBe("провайдер упал");
    expect(view.busy).toBe(false);
  });

  test("compacted — уведомление с правильным числом", () => {
    const { store } = makeStore();
    for (const removed of [1, 3, 5, 11, 21]) {
      store.apply({ event: "compacted", summary: "", removed });
    }
    expect(store.getSnapshot().items.map((i) => (i.kind === "notice" ? i.text : ""))).toEqual([
      "история сжата: 1 сообщение",
      "история сжата: 3 сообщения",
      "история сжата: 5 сообщений",
      "история сжата: 11 сообщений",
      "история сжата: 21 сообщение",
    ]);
  });

  test("reload_requested и turn_started ленту не меняют", () => {
    const { store } = makeStore();
    const before = store.getSnapshot();
    store.apply({ event: "reload_requested" });
    store.apply({ event: "turn_started", turn_id: "t" });
    expect(store.getSnapshot().items).toEqual(before.items);
  });

  test("ServerError хода уходит в error и notice", async () => {
    const { store } = makeStore({
      events: [{ event: "text_delta", text: "нача" }],
      throwAfter: new ServerError("connection to the Luna server dropped: TypeError"),
    });
    await store.send("x");
    const view = store.getSnapshot();
    expect(view.error).toBe("Связь с сервером Luna прервалась: TypeError");
    expect(view.items.at(-1)).toMatchObject({
      kind: "notice",
      level: "error",
      text: "Связь с сервером Luna прервалась: TypeError",
    });
    expect(view.busy).toBe(false);
  });
});

describe("SessionStore: подтверждения", () => {
  test("approval_needed копит запросы, decide зовёт клиента и убирает решённый", async () => {
    const { store, calls } = makeStore();
    const request = (id: string) => ({
      call_id: id,
      name: "write_file",
      args: { path: "a" },
      description: "",
      suggested_rule: "",
    });
    store.apply({ event: "approval_needed", value: { action_requests: [request("c1")] } });
    store.apply({
      event: "approval_needed",
      value: { action_requests: [request("c1"), request("c2")] },
    });
    expect(store.getSnapshot().approvals.map((a) => a.call_id)).toEqual(["c1", "c2"]);
    await store.decide("c1", { type: "approve" });
    expect(calls.decide).toEqual([
      { sessionId: "s1", callId: "c1", decision: { type: "approve" } },
    ]);
    expect(store.getSnapshot().approvals.map((a) => a.call_id)).toEqual(["c2"]);
  });

  test("неудачный decide оставляет запрос и сообщает", async () => {
    const { client } = fakeClient();
    client.decide = async () => {
      throw new ServerError("HTTP 409: session_busy");
    };
    const store = new SessionStore({ client, sessionId: "s1", workdir: "/w" });
    store.apply({
      event: "approval_needed",
      value: {
        action_requests: [
          { call_id: "c1", name: "x", args: {}, description: "", suggested_rule: "" },
        ],
      },
    });
    await store.decide("c1", { type: "reject" });
    const view = store.getSnapshot();
    expect(view.approvals).toHaveLength(1);
    expect(view.items.at(-1)).toMatchObject({ kind: "notice", level: "warn" });
    store.dispose();
  });
});

describe("SessionStore: история", () => {
  test("history → элементы, как render_history", async () => {
    const { store } = makeStore({
      history: [
        { role: "user", content: "привет" },
        { role: "tool", name: "read_file", args_preview: "a.py", ok: true, detail: "ok" },
        { role: "tool", name: "execute", args_preview: "ls", ok: false, detail: "exit 1" },
        { role: "assistant", content: "Готово" },
        { role: "notice", level: "ok", text: "фоновый запуск завершён" },
      ],
    });
    await store.loadHistory();
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "user", text: "привет" },
      { kind: "tool", callId: "", name: "read_file", preview: "a.py", status: "ok", detail: "ok" },
      {
        kind: "tool",
        callId: "",
        name: "execute",
        preview: "ls",
        status: "failed",
        detail: "exit 1",
      },
      { kind: "assistant", text: "Готово", done: true },
      { kind: "notice", level: "ok", text: "фоновый запуск завершён" },
    ]);
  });

  test("ошибка истории — системная строка с предупреждением", async () => {
    const { client } = fakeClient();
    client.history = async () => {
      throw new ServerError("HTTP 404: not found");
    };
    const store = new SessionStore({ client, sessionId: "s1", workdir: "/w" });
    await store.loadHistory();
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "system", text: "⚠ Сервер Luna ответил 404: not found" },
    ]);
    store.dispose();
  });
});

describe("SessionStore: пакетирование и снимки (Review Focus 3)", () => {
  test("2000 дельт за кадр — не больше 2 уведомлений и точный текст", async () => {
    const deltas = Array.from({ length: 2000 }, (_, i) => String.fromCharCode(0x430 + (i % 32)));
    const { store, scheduler } = makeStore({
      events: deltas.map((text) => ({ event: "text_delta", text }) as TurnEvent),
    });
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    await store.send("пиши");
    scheduler.flush();
    scheduler.flush();
    expect(notified).toBeLessThanOrEqual(2);
    expect(notified).toBeGreaterThanOrEqual(1);
    const assistant = store.getSnapshot().items.find((i) => i.kind === "assistant");
    expect(assistant?.kind === "assistant" ? assistant.text : null).toBe(deltas.join(""));
  });

  test("getSnapshot стабилен без изменений и новый после изменения", () => {
    const { store } = makeStore();
    const a = store.getSnapshot();
    expect(store.getSnapshot()).toBe(a);
    store.apply({ event: "text_delta", text: "x" });
    const b = store.getSnapshot();
    expect(b).not.toBe(a);
    expect(store.getSnapshot()).toBe(b);
    expect(a.items).toHaveLength(0);
    expect(Object.isFrozen(b)).toBe(true);
  });

  test("отписка и dispose прекращают уведомления", () => {
    const { store, scheduler } = makeStore();
    let notified = 0;
    const off = store.subscribe(() => {
      notified += 1;
    });
    store.apply({ event: "text_delta", text: "a" });
    scheduler.flush();
    off();
    store.apply({ event: "text_delta", text: "b" });
    scheduler.flush();
    expect(notified).toBe(1);
    store.subscribe(() => {
      notified += 1;
    });
    store.apply({ event: "text_delta", text: "c" });
    store.dispose();
    scheduler.flush();
    expect(notified).toBe(1);
  });

  test("планировщик по умолчанию уведомляет таймером", async () => {
    const { client } = fakeClient();
    const store = new SessionStore({ client, sessionId: "s1", workdir: "/w" });
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.apply({ event: "text_delta", text: "a" });
    store.apply({ event: "text_delta", text: "b" });
    expect(notified).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(notified).toBe(1);
    store.dispose();
  });
});

describe("SessionStore: оборванный ход (Review Focus 4)", () => {
  test("поток без финального события: running → failed «прервано», busy снят", async () => {
    const { store } = makeStore({
      events: [
        { event: "text_delta", text: "запускаю" },
        { event: "tool_started", call_id: "c1", name: "execute", args: {}, args_preview: "make" },
      ],
    });
    await store.send("собери");
    const view = store.getSnapshot();
    expect(shape(view.items)).toEqual([
      { kind: "user", text: "собери" },
      { kind: "assistant", text: "запускаю", done: true },
      {
        kind: "tool",
        callId: "c1",
        name: "execute",
        preview: "make",
        status: "failed",
        detail: "прервано",
      },
    ]);
    expect(view.busy).toBe(false);
    expect(view.thought).toBe("");
  });
});

describe("SessionStore: отмена", () => {
  test("busy во время хода; cancel зовёт клиента", async () => {
    const hold = gate();
    const { store, calls } = makeStore({
      events: [{ event: "text_delta", text: "..." }],
      hold: hold.wait,
    });
    const turn = store.send("долго");
    expect(store.getSnapshot().busy).toBe(true);
    await store.cancel();
    expect(calls.cancel).toEqual(["s1"]);
    hold.open();
    await turn;
    expect(store.getSnapshot().busy).toBe(false);
  });

  test("второй send во время хода не уходит клиенту", async () => {
    const hold = gate();
    const { store, calls } = makeStore({ hold: hold.wait });
    const turn = store.send("раз");
    await store.send("два");
    expect(calls.send).toHaveLength(1);
    expect(store.getSnapshot().items.at(-1)).toMatchObject({ kind: "notice", level: "warn" });
    hold.open();
    await turn;
  });

  test("cancel без хода клиента не зовёт", async () => {
    const { store, calls } = makeStore();
    await store.cancel();
    expect(calls.cancel).toEqual([]);
  });
});

describe("SessionStore: события вне хода", () => {
  test("отмена убирает только подтверждение остановленного субагента", async () => {
    const requests = ["a:c1", "b:c1"].map((call_id) => ({
      call_id,
      name: "execute",
      args: {},
      description: "",
      suggested_rule: "",
    }));
    const { store } = makeStore({
      attach: [
        { event: "approval_needed", value: { action_requests: requests } },
        {
          event: "tool_finished",
          call_id: "a:c1",
          name: "execute",
          ok: false,
          detail: "cancelled",
          duration: 0,
        },
        { event: "background_done", handle: "bg1", ok: false, summary: "" },
      ],
    });
    await store.watchOutOfTurn(new AbortController().signal);
    expect(store.getSnapshot().approvals.map((a) => a.call_id)).toEqual(["b:c1"]);
  });

  test("approval_needed вне хода попадает в approvals, background_done — уведомление", async () => {
    const request = {
      call_id: "c9",
      name: "execute",
      args: {},
      description: "",
      suggested_rule: "",
    };
    const { store, calls } = makeStore({
      attach: [
        { event: "text_delta", text: "не в ленту", index: 0 },
        { event: "approval_needed", value: { action_requests: [request] }, index: 1 },
        { event: "background_done", handle: "bg1", ok: true, summary: "", index: 2 },
        { event: "background_done", handle: "bg1", ok: true, summary: "" },
      ],
    });
    await store.watchOutOfTurn(new AbortController().signal);
    const view = store.getSnapshot();
    expect(calls.attach).toEqual([{ sessionId: "s1", after: -1 }]);
    expect(view.approvals.map((a) => a.call_id)).toEqual(["c9"]);
    expect(shape(view.items)).toEqual([
      { kind: "notice", level: "info", text: "Фоновая задача «bg1» завершена" },
    ]);
    // следующий attach продолжает после последнего увиденного index
    await store.watchOutOfTurn(new AbortController().signal);
    expect(calls.attach.at(-1)).toEqual({ sessionId: "s1", after: 2 });
  });

  test("уже решённое в повторе подтверждение не остаётся в approvals", async () => {
    const request = {
      call_id: "c1",
      name: "execute",
      args: {},
      description: "",
      suggested_rule: "",
    };
    const { store } = makeStore({
      attach: [
        { event: "approval_needed", value: { action_requests: [request] }, index: 0 },
        {
          event: "tool_started",
          call_id: "c1",
          name: "execute",
          args: {},
          args_preview: "",
          index: 1,
        },
      ],
    });
    await store.watchOutOfTurn(new AbortController().signal);
    expect(store.getSnapshot().approvals).toEqual([]);
  });

  test("неудачный background_done — уведомление уровня error", async () => {
    const { store } = makeStore({
      attach: [{ event: "background_done", handle: "bg2", ok: false, summary: "" }],
    });
    await store.watchOutOfTurn(new AbortController().signal);
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "notice", level: "error", text: "Фоновая задача «bg2» ошибка" },
    ]);
  });
});

describe("SessionStore: правки ревью", () => {
  const approval = (id: string) => ({
    call_id: id,
    name: "execute",
    args: {},
    description: "",
    suggested_rule: "",
  });

  test("неудачный cancel — только уведомление: busy и error не трогаются, второй send не проходит", async () => {
    const hold = gate();
    const { client, calls } = fakeClient({ hold: hold.wait });
    client.cancel = async () => {
      throw new ServerError("HTTP 500: boom");
    };
    const store = new SessionStore({
      client,
      sessionId: "s1",
      workdir: "/w",
      scheduler: new ManualScheduler(),
    });
    const turn = store.send("раз");
    await store.cancel();
    const view = store.getSnapshot();
    expect(view.busy).toBe(true);
    expect(view.error).toBeNull();
    expect(view.items.at(-1)).toMatchObject({
      kind: "notice",
      level: "error",
      text: "Сервер Luna ответил 500: boom",
    });
    await store.send("два");
    expect(calls.send).toHaveLength(1);
    hold.open();
    await turn;
    expect(store.getSnapshot().busy).toBe(false);
  });

  test("финальное событие внутри send не снимает busy раньше конца потока", async () => {
    const hold = gate();
    const { store, calls } = makeStore({
      events: [{ event: "turn_done", usage: usage(1, 1), cost: null, stop_reason: "end_turn" }],
      hold: hold.wait,
    });
    const turn = store.send("раз");
    for (let i = 0; i < 20 && store.getSnapshot().usage === null; i++) await Promise.resolve();
    expect(store.getSnapshot().usage).toEqual(usage(1, 1));
    expect(store.getSnapshot().busy).toBe(true);
    await store.send("два");
    expect(calls.send).toHaveLength(1);
    hold.open();
    await turn;
    expect(store.getSnapshot().busy).toBe(false);
  });

  test("send закрывает наблюдателя: его поздние события не трогают ход", async () => {
    const late = gate();
    const { client } = fakeClient({
      events: [{ event: "approval_needed", value: { action_requests: [approval("t1")] } }],
    });
    let watchSignal: AbortSignal | undefined;
    client.attach = async function* (_sessionId, options) {
      watchSignal = options?.signal;
      yield { event: "approval_needed", value: { action_requests: [approval("w1")] } };
      await late.wait;
      // чужой запуск закончился, пока шёл наш ход
      yield { event: "turn_done", usage: usage(0, 0), cost: null, stop_reason: "end_turn" };
    };
    const hold = gate();
    const send = client.send;
    client.send = async function* (...args) {
      yield* send(...args);
      await hold.wait;
    };
    const store = new SessionStore({
      client,
      sessionId: "s1",
      workdir: "/w",
      scheduler: new ManualScheduler(),
    });
    const outer = new AbortController();
    const watching = store.watchOutOfTurn(outer.signal);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot().approvals.map((a) => a.call_id)).toEqual(["w1"]);
    const turn = store.send("ход");
    expect(watchSignal?.aborted).toBe(true);
    expect(outer.signal.aborted).toBe(false);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    late.open();
    await watching;
    // подтверждение хода не снято финалом наблюдателя
    expect(store.getSnapshot().approvals.map((a) => a.call_id)).toEqual(["w1", "t1"]);
    hold.open();
    await turn;
  });

  test("финал хода снимает только подтверждения хода, не пришедшие вне хода", async () => {
    const { client } = fakeClient({
      attach: [{ event: "approval_needed", value: { action_requests: [approval("w1")] } }],
      events: [
        { event: "approval_needed", value: { action_requests: [approval("t1")] } },
        { event: "turn_done", usage: usage(1, 1), cost: null, stop_reason: "end_turn" },
      ],
    });
    const store = new SessionStore({
      client,
      sessionId: "s1",
      workdir: "/w",
      scheduler: new ManualScheduler(),
    });
    await store.watchOutOfTurn(new AbortController().signal);
    await store.send("ход");
    expect(store.getSnapshot().approvals.map((a) => a.call_id)).toEqual(["w1"]);
  });

  test("loadHistory во время хода ничего не делает", async () => {
    const hold = gate();
    const { store } = makeStore({
      hold: hold.wait,
      history: [{ role: "user", content: "старое" }],
    });
    const turn = store.send("новое");
    await store.loadHistory();
    expect(shape(store.getSnapshot().items)).toEqual([{ kind: "user", text: "новое" }]);
    hold.open();
    await turn;
  });

  test("синхронный планировщик не застревает", () => {
    const { client } = fakeClient();
    const sync: Scheduler = {
      schedule(fn) {
        fn();
        return () => {};
      },
    };
    const store = new SessionStore({ client, sessionId: "s1", workdir: "/w", scheduler: sync });
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.apply({ event: "text_delta", text: "a" });
    store.apply({ event: "text_delta", text: "b" });
    store.apply({ event: "text_delta", text: "c" });
    expect(notified).toBe(3);
  });

  test("todos: копия заморожена и есть приглушённая строка, как в Python", () => {
    const { store } = makeStore();
    const todos = [
      { content: "план", status: "completed" },
      { content: "код", status: "in_progress" },
      { content: "тесты", status: "pending" },
      { content: "?", status: "странный" },
    ];
    store.apply({ event: "todos", todos });
    const view = store.getSnapshot();
    expect(view.todos).toEqual(todos);
    expect(view.todos).not.toBe(todos);
    expect(Object.isFrozen(view.todos)).toBe(true);
    expect(Object.isFrozen(view.todos[0])).toBe(true);
    expect(shape(view.items)).toEqual([
      { kind: "notice", level: "dim", text: "✓ план\n▸ код\n· тесты\n· ?" },
    ]);
  });

  test("после dispose send и watchOutOfTurn клиента не зовут", async () => {
    const { store, calls } = makeStore();
    store.dispose();
    await store.send("x");
    await store.watchOutOfTurn(new AbortController().signal);
    await store.loadHistory();
    expect(calls.send).toEqual([]);
    expect(calls.attach).toEqual([]);
    expect(store.getSnapshot().items).toEqual([]);
  });
});

describe("SessionStore: восстановление ask_user", () => {
  const request = {
    name: "ask_user",
    call_id: "question:one",
    args: { question: "Куда?" },
    description: "",
    suggested_rule: "",
  };
  const events: IndexedTurnEvent[] = [
    { event: "tool_started", ...request, args_preview: "Куда?", index: 11 },
    { event: "approval_needed", value: { action_requests: [request] }, index: 12 },
  ];
  const finished = {
    event: "tool_finished" as const,
    name: request.name,
    call_id: request.call_id,
    ok: true,
    detail: "Ответ получен",
    duration: 1,
    index: 13,
  };

  for (const broken of [true, false]) {
    test(`${broken ? "ошибка SSE" : "EOF"} после approval_needed: можно ответить без повтора события`, async () => {
      const { store, calls } = makeStore({
        events,
        ...(broken ? { throwAfter: new ServerError("connection dropped") } : {}),
      });
      try {
        await store.send("Уточни");
        expect(calls.attach).toEqual([{ sessionId: "s1", after: 12 }]);
        expect(store.getSnapshot().approvals).toEqual([request]);
        expect(store.getSnapshot().items[1]).toMatchObject({ status: "running" });
        const decision = { type: "edit" as const, args: { answers: ["В чат"] } };
        await store.decide(request.call_id, decision);
        expect(calls.decide).toEqual([{ sessionId: "s1", callId: request.call_id, decision }]);
        expect(store.getSnapshot().approvals).toEqual([]);
        expect(store.getSnapshot().items[1]).toMatchObject({ answers: ["В чат"] });
        expect(calls.send).toHaveLength(1);
      } finally {
        store.dispose();
      }
    });
  }

  test("неизвестный статус отправки D2: удаление эха не смещает ответ на вопрос", async () => {
    const { store } = makeStore({ events });
    try {
      const result = await store.send("Уточни", { clientMessageId: "test" });
      expect(result.status).toBe("unknown");
      await store.decide(request.call_id, { type: "edit", args: { answers: ["В чат"] } });
      expect(store.getSnapshot().items[0]).toMatchObject({
        callId: request.call_id,
        answers: ["В чат"],
      });
    } finally {
      store.dispose();
    }
  });

  test("после обрыва ответ другого клиента закрывает вопрос по ID", async () => {
    const attach: IndexedTurnEvent[] = [];
    const { store } = makeStore({ events, attach });
    try {
      await store.send("Уточни");
      store.stopWatching();
      expect(store.getSnapshot().approvals).toEqual([request]);
      const next = { ...request, call_id: "question:two" };
      attach.push(finished, { event: "approval_needed", value: { action_requests: [next] } });
      await store.watchOutOfTurn(new AbortController().signal);
      expect(store.getSnapshot().approvals).toEqual([next]);
      expect(store.getSnapshot().items[1]).toMatchObject({ status: "ok" });
      await store.decide(next.call_id, { type: "edit", args: { answers: ["На почту"] } });
      expect(store.getSnapshot().items.at(-1)).toMatchObject({
        callId: next.call_id,
        answers: ["На почту"],
      });
    } finally {
      store.dispose();
    }
  });

  for (const source of ["send", "attach"] as const) {
    test(`${source}: после принятого ответа A обрыв до tool_finished и финал B не теряют ответ`, async () => {
      const disconnect = gate();
      const runA: IndexedTurnEvent[] = [
        { event: "turn_started", turn_id: "a", run_id: "A", index: 10 },
        ...events,
      ];
      const attach = source === "attach" ? [...runA] : [];
      const { store } = makeStore({
        events: runA,
        hold: disconnect.wait,
        attach,
        holdAttach: disconnect.wait,
      });
      try {
        const reconnect = () => store.watchOutOfTurn(new AbortController().signal);
        const sending = source === "send" ? store.send("Уточни") : reconnect();
        await settle();
        expect(store.getSnapshot().approvals).toEqual([request]);
        await store.decide(request.call_id, { type: "edit", args: { answers: ["В чат"] } });
        expect(store.getSnapshot().approvals).toEqual([]);
        disconnect.open();
        await sending;
        store.stopWatching();
        attach.length = 0;
        attach.push({ event: "turn_started", turn_id: "b", run_id: "B", index: 20 });
        await reconnect();
        const answered = () => store.getSnapshot().items.find((item) => item.kind === "tool");
        const expected = { status: "ok", detail: "Ответ получен", answers: ["В чат"] };
        expect(answered()).toMatchObject(expected);
        attach.length = 0;
        attach.push({
          event: "turn_done",
          usage: usage(1, 1),
          cost: null,
          stop_reason: "end_turn",
          index: 21,
        });
        await reconnect();
        expect(answered()).toMatchObject(expected);
      } finally {
        disconnect.open();
        store.dispose();
      }
    });
  }

  test("явная ошибка tool_finished имеет приоритет над успешной доставкой ответа", async () => {
    const attach: IndexedTurnEvent[] = [...events];
    const { store } = makeStore({ attach });
    try {
      await store.watchOutOfTurn(new AbortController().signal);
      await store.decide(request.call_id, { type: "edit", args: { answers: ["В чат"] } });
      attach.length = 0;
      attach.push({ ...finished, ok: false, detail: "Ошибка обработки" }, { event: "cancelled" });
      await store.watchOutOfTurn(new AbortController().signal);
      expect(store.getSnapshot().items[0]).toMatchObject({
        status: "failed",
        detail: "Ошибка обработки",
      });
    } finally {
      store.dispose();
    }
  });

  test("принятый пропуск остаётся пропуском при потере tool_finished", async () => {
    const attach: IndexedTurnEvent[] = [...events];
    const { store } = makeStore({ attach });
    try {
      await store.watchOutOfTurn(new AbortController().signal);
      await store.decide(request.call_id, { type: "reject" });
      attach.length = 0;
      attach.push({ event: "cancelled", index: 13 });
      await store.watchOutOfTurn(new AbortController().signal);
      expect(store.getSnapshot().items[0]).toMatchObject({
        status: "ok",
        detail: "Вопрос пропущен",
        answers: [],
      });
    } finally {
      store.dispose();
    }
  });

  test("смена буфера A → B удаляет старый вопрос до показа нового, сохраняя фон", async () => {
    const next = { ...request, call_id: "question:two" };
    const outside = { ...request, name: "execute", call_id: "child:x" };
    const attach: IndexedTurnEvent[] = [];
    const { store, calls } = makeStore({
      events: [{ event: "turn_started", turn_id: "a", run_id: "A" }, ...events],
      attach,
    });
    try {
      await store.send("Уточни");
      store.stopWatching();
      const reconnect = () => store.watchOutOfTurn(new AbortController().signal);
      attach.push({ event: "turn_started", turn_id: "a", run_id: "A" });
      await reconnect();
      expect(store.getSnapshot().approvals).toEqual([request]);
      attach.length = 0;
      attach.push(
        { event: "approval_needed", value: { action_requests: [outside] } },
        { event: "turn_started", turn_id: "b", run_id: "B", index: 21 },
        { event: "approval_needed", value: { action_requests: [next] }, index: 23 },
      );
      await reconnect();
      expect(calls.attach.at(-1)?.after).toBe(12);
      expect(store.getSnapshot().approvals).toEqual([outside, next]);
      expect(store.getSnapshot().items[1]).not.toMatchObject({ status: "running" });
    } finally {
      store.dispose();
    }
  });

  test("при вытесненном turn_started run_id запроса тоже сверяется", async () => {
    const next = { ...request, call_id: "question:two" };
    const { store } = makeStore({
      events: [{ event: "turn_started", turn_id: "a", run_id: "A" }, ...events],
      attach: [
        { event: "approval_needed", run_id: "B", value: { action_requests: [next] }, index: 55 },
      ],
    });
    try {
      await store.send("Уточни");
      await settle();
      expect(store.getSnapshot().approvals).toEqual([next]);
    } finally {
      store.dispose();
    }
  });

  test("404 снимает устаревший вопрос, временная ошибка оставляет его доступным", async () => {
    const { client } = fakeClient({ events });
    const store = new SessionStore({ client, sessionId: "s", workdir: "/fake" });
    try {
      await store.send("Уточни");
      for (const status of [503, 404]) {
        client.decide = async () => {
          throw new ServerError("expired", { status });
        };
        await store.decide(request.call_id, { type: "reject" });
        expect(store.getSnapshot().approvals).toEqual(status === 404 ? [] : [request]);
      }
      expect(store.getSnapshot().items[1]).not.toMatchObject({ status: "running" });
    } finally {
      store.dispose();
    }
  });

  test("поздний 404 старого решения не снимает новую карточку с тем же call_id", async () => {
    const { client } = fakeClient();
    const store = new SessionStore({ client, sessionId: "s", workdir: "/fake" });
    const previous = { ...request, name: "write_file", call_id: "same" };
    const next = { ...previous, description: "Другая запись" };
    const reply = gate();
    client.decide = async () => {
      await reply.wait;
      throw new ServerError("expired", { status: 404 });
    };
    try {
      store.apply({ event: "turn_started", turn_id: "a", run_id: "A" });
      store.apply({ event: "approval_needed", index: 1, value: { action_requests: [previous] } });
      const pending = store.decide(previous.call_id, { type: "reject" });
      store.apply({ event: "turn_started", turn_id: "b", run_id: "B" });
      store.apply({ event: "approval_needed", index: 3, value: { action_requests: [next] } });
      reply.open();
      await pending;
      expect(store.getSnapshot().approvals).toEqual([next]);
    } finally {
      store.dispose();
    }
  });

  test("финал без tool_finished снимает восстановленный вопрос", async () => {
    const { store } = makeStore({ events, attach: [{ event: "cancelled", index: 13 }] });
    try {
      await store.send("Уточни");
      await settle();
      expect(store.getSnapshot().approvals).toEqual([]);
      expect(store.getSnapshot().items[1]).toMatchObject({ status: "failed" });
    } finally {
      store.dispose();
    }
  });
});

describe("SessionStore: правки ревью задачи 3", () => {
  const approval = (id: string) => ({
    call_id: id,
    name: "execute",
    args: {},
    description: "",
    suggested_rule: "",
  });

  test("после dispose decide и cancel клиента не зовут и ленту не трогают", async () => {
    const hold = gate();
    const { store, calls } = makeStore({
      hold: hold.wait,
      events: [{ event: "approval_needed", value: { action_requests: [approval("c1")] } }],
    });
    const turn = store.send("x");
    await Promise.resolve();
    await Promise.resolve();
    const before = store.getSnapshot().items.length;
    store.dispose();
    await store.decide("c1", { type: "approve" });
    await store.cancel();
    expect(calls.decide).toEqual([]);
    expect(calls.cancel).toEqual([]);
    expect(store.getSnapshot().items.length).toBe(before);
    hold.open();
    await turn;
  });

  test("ход оборвался без финала: подтверждения хода сняты, пришедшие вне хода остаются", async () => {
    const { client } = fakeClient({
      attach: [{ event: "approval_needed", value: { action_requests: [approval("w1")] } }],
      events: [{ event: "approval_needed", value: { action_requests: [approval("t1")] } }],
      throwAfter: new ServerError("connection to the Luna server dropped: TypeError"),
    });
    const store = new SessionStore({
      client,
      sessionId: "s1",
      workdir: "/w",
      scheduler: new ManualScheduler(),
    });
    await store.watchOutOfTurn(new AbortController().signal);
    await store.send("ход");
    expect(store.getSnapshot().approvals.map((a) => a.call_id)).toEqual(["w1"]);
  });

  test("поток хода кончился без финала и без ошибки — подтверждения хода сняты", async () => {
    const { store } = makeStore({
      events: [{ event: "approval_needed", value: { action_requests: [approval("t1")] } }],
    });
    await store.send("ход");
    const view = store.getSnapshot();
    expect(view.approvals).toEqual([]);
    expect(view.busy).toBe(false);
  });
});

/** Поддельные часы и сон: сон сразу продвигает часы и записывает паузу. */
class FakeTimers implements WatchTimers {
  t = 0;
  sleeps: number[] = [];
  /** Вызывается в начале каждого сна (до продвижения часов). */
  onSleep: (n: number) => void = () => {};

  now(): number {
    return this.t;
  }

  async sleep(ms: number, _signal: AbortSignal): Promise<void> {
    this.sleeps.push(ms);
    this.onSleep(this.sleeps.length);
    this.t += ms;
  }
}

/** Дождаться, пока цикл наблюдателя с мгновенным сном дойдёт до конца. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("SessionStore: цикл наблюдателя", () => {
  /** Клиент, чей `attach` на проходе `n` (с 1) отдаёт события, если `withEvents(n)`. */
  function watchStore(withEvents: (n: number) => boolean | "error") {
    const { client, calls } = fakeClient();
    let pass = 0;
    client.attach = async function* (sessionId, options) {
      pass += 1;
      calls.attach.push({ sessionId, after: options?.after });
      const mode = withEvents(pass);
      if (mode === "error") throw new ServerError("HTTP 500: boom");
      if (mode) yield { event: "background_done", handle: `bg${pass}`, ok: true, summary: "" };
    };
    const timers = new FakeTimers();
    const store = new SessionStore({
      client,
      sessionId: "s1",
      workdir: "/w",
      scheduler: new ManualScheduler(),
      timers,
    });
    return { store, calls, timers };
  }

  test("пауза растёт 1→2→4→5→5 с, пока желание продлевается", async () => {
    const { store, timers } = watchStore((n) => n === 1);
    // опрос продлевает желание на первых четырёх паузах, на пятой — нет
    timers.onSleep = (n) => {
      if (n < 5) store.startWatching();
    };
    store.startWatching();
    await settle();
    expect(timers.sleeps).toEqual([1000, 2000, 4000, 5000, 5000]);
  });

  test("после событий пауза снова 1 с; ServerError — как проход без событий", async () => {
    const { store, timers } = watchStore((n) => (n === 2 ? "error" : n === 1 || n === 3));
    store.startWatching();
    await settle();
    // 1 + 2 + 1 = 4 с < 8 с, ещё проход; после 2 с — 6 с, ещё; после 4 с — 10 с, конец
    expect(timers.sleeps).toEqual([1000, 2000, 1000, 2000, 4000]);
  });

  test("без продления цикл заканчивается, когда желание истекло", async () => {
    const { store, timers, calls } = watchStore(() => false);
    store.startWatching();
    await settle();
    // 2 + 4 = 6 с < 8 с, ещё проход; после 5 с — 11 с ≥ 8 с, конец
    expect(timers.sleeps).toEqual([2000, 4000, 5000]);
    expect(calls.attach).toHaveLength(3);
  });

  test("повторный startWatching второго цикла не запускает", async () => {
    const { store, calls } = watchStore(() => false);
    store.startWatching();
    store.startWatching();
    store.startWatching();
    await Promise.resolve();
    expect(calls.attach).toHaveLength(1);
    await settle();
    expect(calls.attach).toHaveLength(3);
  });

  test("stopWatching и dispose останавливают цикл", async () => {
    const { store, calls, timers } = watchStore(() => false);
    timers.onSleep = () => store.stopWatching();
    store.startWatching();
    await settle();
    expect(calls.attach).toHaveLength(1);
    const other = watchStore(() => false);
    other.timers.onSleep = () => other.store.dispose();
    other.store.startWatching();
    await settle();
    expect(other.calls.attach).toHaveLength(1);
  });

  test("send останавливает цикл на время хода и запускает его после", async () => {
    const hold = gate();
    const { client, calls } = fakeClient({ hold: hold.wait });
    const timers = new FakeTimers();
    let sleepRelease = gate();
    timers.sleep = async (ms, signal) => {
      timers.sleeps.push(ms);
      await Promise.race([
        sleepRelease.wait,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
      ]);
      timers.t += ms;
    };
    const store = new SessionStore({
      client,
      sessionId: "s1",
      workdir: "/w",
      scheduler: new ManualScheduler(),
      timers,
    });
    store.startWatching();
    await settle();
    expect(calls.attach).toHaveLength(1);
    const turn = store.send("ход");
    sleepRelease.open();
    await settle();
    // цикл остановлен ходом: новых подключений нет
    expect(calls.attach).toHaveLength(1);
    sleepRelease = gate();
    hold.open();
    await turn;
    await settle();
    expect(calls.attach).toHaveLength(2);
    store.dispose();
  });
});

describe("SessionStore: команды TUI (задача 5b-5)", () => {
  test("append: эхо строки, ответ команды и уведомление идут в ленту по порядку", () => {
    const { store, scheduler } = makeStore();
    store.append({ kind: "user", text: "/usage" });
    store.append({ kind: "system", text: "turns: 1" });
    store.append({ kind: "notice", level: "warn", text: "осторожно" });
    scheduler.flush();
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "user", text: "/usage" },
      { kind: "system", text: "turns: 1" },
      { kind: "notice", level: "warn", text: "осторожно" },
    ]);
  });

  test("clear очищает ленту; во время хода ничего не делает", async () => {
    const hold = gate();
    const { store, scheduler } = makeStore({ hold: hold.wait });
    store.append({ kind: "system", text: "старое" });
    store.clear();
    scheduler.flush();
    expect(store.getSnapshot().items).toEqual([]);
    const turn = store.send("ход");
    store.clear();
    scheduler.flush();
    expect(shape(store.getSnapshot().items)).toEqual([{ kind: "user", text: "ход" }]);
    hold.open();
    await turn;
  });

  test("send с echo: false не добавляет сообщение пользователя; reloadAfter уходит клиенту", async () => {
    const { store, calls, scheduler } = makeStore({
      events: [{ event: "text_delta", text: "ок" }],
    });
    await store.send("промпт /init", { echo: false, reloadAfter: true });
    scheduler.flush();
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "assistant", text: "ок", done: true },
    ]);
    expect(calls.send[0]?.options).toMatchObject({ workdir: "/w", reloadAfter: true });
  });

  test("сводка сохраняет текст, профиль и ключ сверки при передаче клиенту", async () => {
    const { store, calls } = makeStore({ submission: { status: "accepted" } });
    const text = "/reload и @private.md — это текст\n";
    const clientMessageId = crypto.randomUUID();
    const result = await store.send(text, {
      clientMessageId,
      literalSummary: true,
      expectedProfile: "review-2",
    });
    expect(calls.send[0]).toMatchObject({
      text,
      options: { clientMessageId, literalSummary: true, expectedProfile: "review-2" },
    });
    expect(result).toEqual({ status: "accepted", materialIds: [] });
    store.dispose();
  });

  test("явное отсутствие профиля передаётся клиенту и не меняет следующий обычный ход", async () => {
    const { store, calls } = makeStore();
    await store.send("первый", { expectedProfile: null, literalSummary: false });
    await store.send("обычный");
    expect(calls.send[0]?.options).toMatchObject({ expectedProfile: null, literalSummary: false });
    expect(calls.send[1]?.options).not.toHaveProperty("expectedProfile");
    expect(calls.send[1]?.options).not.toHaveProperty("literalSummary");
    store.dispose();
  });

  test("send без reloadAfter не передаёт флаг", async () => {
    const { store, calls } = makeStore();
    await store.send("привет");
    expect(calls.send[0]?.options).not.toHaveProperty("reloadAfter");
  });
});

describe("SessionStore: ошибки наблюдателя (R6)", () => {
  test("не транспортная ошибка уходит в onError, ServerError — нет", async () => {
    const { client } = fakeClient();
    let pass = 0;
    client.attach = async function* () {
      pass += 1;
      yield* [];
      if (pass === 1) throw new ServerError("connection to the Luna server dropped: x");
      throw new TypeError("сломался редьюсер");
    };
    const errors: unknown[] = [];
    const store = new SessionStore({
      client,
      sessionId: "s1",
      workdir: "/w",
      scheduler: new ManualScheduler(),
      onError: (err) => errors.push(err),
    });
    const signal = new AbortController().signal;
    expect(await store.watchOutOfTurn(signal)).toBe(false);
    expect(errors).toEqual([]);
    expect(await store.watchOutOfTurn(signal)).toBe(false);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("сломался редьюсер");
    store.dispose();
  });

  test("по умолчанию — console.error", async () => {
    const { client } = fakeClient();
    client.attach = async function* () {
      yield* [];
      throw new Error("бум");
    };
    const store = new SessionStore({
      client,
      sessionId: "s1",
      workdir: "/w",
      scheduler: new ManualScheduler(),
    });
    const original = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      await store.watchOutOfTurn(new AbortController().signal);
    } finally {
      console.error = original;
    }
    expect(logged).toHaveLength(1);
    store.dispose();
  });
});

describe("SessionStore: приём вложений D2", () => {
  const clientMessageId = crypto.randomUUID();
  const material = {
    id: crypto.randomUUID(),
    sessionId: "s1",
    kind: "input",
    displayName: "x.txt",
    mediaType: "text/plain",
    byteSize: 1,
    createdAt: 1,
    status: "ready",
  } as const;
  const materialIds = [material.id];
  const options = { clientMessageId, materialIds, materials: [material] };

  test("изменение профиля в другом окне отклоняет обычный текст до отправки", async () => {
    const error = new ServerError("changed", { status: 409, code: "profile_conflict" });
    const { store } = makeStore({ throwAfter: error });
    expect(await store.send("не пересылать", { expectedProfile: null })).toEqual({
      status: "rejected",
      error,
    });
    expect(store.getSnapshot().items.some((item) => item.kind === "user")).toBe(false);
    store.dispose();
  });
  test("HTTP 409 отклоняет отправку, даже если такой ключ уже был принят", async () => {
    const error = new ServerError("busy", { status: 409, code: "session_busy" });
    const { store, calls } = makeStore({ throwAfter: error, submission: { status: "accepted" } });
    expect(await store.send("подпись", options)).toEqual({ status: "rejected", error });
    expect(calls.submission).toEqual([]);
    expect(store.getSnapshot().items.some((item) => item.kind === "user")).toBe(false);
    store.dispose();
  });

  test("обрыв сверяется по ключу, первый текст и reserved сохраняют unknown", async () => {
    const { store, calls } = makeStore({
      events: [{ event: "text_delta", text: "токен" }],
      throwAfter: new ServerError("connection dropped"),
      submission: { status: "reserved" },
    });
    expect(await store.send("", options)).toEqual({ status: "unknown" });
    expect(calls.submission).toEqual([{ sessionId: "s1", key: clientMessageId }]);
    expect(calls.send).toHaveLength(1);
    store.dispose();
  });

  test("accepted возвращает отправленный набор, история заменяет живые карточки", async () => {
    const hold = gate();
    const { store, calls } = makeStore({
      events: [{ event: "text_delta", text: "ответ" }],
      history: [{ role: "user", content: "", materials: [material] }],
      submission: { status: "accepted", turnId: "t" },
      hold: hold.wait,
    });
    const selected = [material.id];
    const send = store.send("", { ...options, materialIds: selected });
    selected.push(crypto.randomUUID());
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "user", text: "", materials: [material] },
    ]);
    hold.open();
    expect(await send).toEqual({ status: "accepted", materialIds, turnId: "t" });
    expect(calls.send[0]?.options).toMatchObject({ clientMessageId, materialIds });
    await store.loadHistory();
    await store.loadHistory();
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "user", text: "", materials: [material] },
    ]);
    store.dispose();
  });

  test("точный повтор сверяет submission_exists и показывает запись истории один раз", async () => {
    const { store, calls } = makeStore({
      throwAfter: new ServerError("exists", { status: 409, code: "submission_exists" }),
      history: [{ role: "user", content: "", materials: [material] }],
      submission: { status: "accepted", turnId: "t" },
    });
    await store.loadHistory();
    expect(await store.send("", options)).toEqual({ status: "accepted", materialIds, turnId: "t" });
    expect(calls.send).toHaveLength(1);
    expect(calls.submission).toHaveLength(1);
    expect(shape(store.getSnapshot().items)).toEqual([
      { kind: "user", text: "", materials: [material] },
    ]);
    store.dispose();
  });

  test("после обрыва может подтвердить принятый запрос без повторной отправки", async () => {
    const { store, calls } = makeStore({
      throwAfter: new ServerError("connection dropped"),
      submission: { status: "accepted" },
    });
    expect(await store.send("", options)).toEqual({ status: "accepted", materialIds });
    expect(calls.send).toHaveLength(1);
    expect(calls.submission).toHaveLength(1);
    store.dispose();
  });
});

test("SessionStore передаёт настройки таблиц вместе с ID и требует ключ сообщения", async () => {
  const { store, calls } = makeStore({ submission: { status: "accepted" } });
  const id = crypto.randomUUID();
  const materialReadings = {
    [id]: { encoding: "windows-1251", separator: "|", header: false },
  } as const;
  expect(await store.send("таблица", { materialReadings })).toEqual({ status: "rejected" });
  expect(calls.send).toHaveLength(0);
  const options = { clientMessageId: crypto.randomUUID(), materialIds: [id], materialReadings };
  expect(await store.send("таблица", options)).toMatchObject({ status: "accepted" });
  expect(calls.send[0]?.options).toMatchObject(options);
  store.dispose();
});

test("splitMarker и twoRepliesOneTurn — версия, история и поток", async () => {
  const citations = [
    {
      marker: "S1",
      sourceId: "opaque",
      start: 4,
      end: 8,
      displayName: "a.pdf",
      locator: { kind: "page" as const, page: 2 },
    },
  ];
  const { store } = timedStore({
    history: [{ role: "assistant", content: "Два [S1]", citations }],
  });
  store.apply({ event: "turn_started", turn_id: "one" });
  store.apply({ event: "text_delta", text: "Один" });
  store.apply({
    event: "tool_started",
    call_id: "call",
    name: "read_file",
    args: {},
    args_preview: "",
  });
  store.apply({
    event: "tool_finished",
    call_id: "call",
    name: "read_file",
    detail: "",
    ok: true,
    duration: 0,
  });
  store.apply({ event: "text_delta", text: "Два [S" });
  store.apply({ event: "text_delta", text: "1]" });
  store.apply({
    event: "turn_done",
    stop_reason: "end_turn",
    usage: emptyUsage(),
    cost: null,
    sources: [{ index: 1, citations }],
  });
  expect(store.getSnapshot().items[0]).not.toHaveProperty("citations");
  expect(store.getSnapshot().items.at(-1)).toMatchObject({ citations });
  await store.loadHistory();
  expect(store.getSnapshot().items[0]).toMatchObject({ citations });
});

test("продолжение turn_end без вызова инструмента не переносит ссылку на первую реплику", () => {
  const { store } = timedStore({});
  store.apply({ event: "turn_started", turn_id: "first" });
  store.apply({ event: "text_delta", text: "Проверю" });
  store.apply({ event: "usage_delta", usage: usage(2, 1) });
  store.apply({ event: "text_delta", text: "Да [S1]" });
  const citations = [
    {
      marker: "S1",
      sourceId: "second",
      start: 3,
      end: 7,
      displayName: "x.pdf",
      locator: { kind: "page" as const, page: 2 },
    },
  ];
  store.apply({
    event: "turn_done",
    stop_reason: "end_turn",
    usage: emptyUsage(),
    cost: null,
    sources: [{ index: 1, citations }],
  });
  const { items } = store.getSnapshot();
  expect(items).toHaveLength(2);
  expect(items[0]).not.toHaveProperty("citations");
  expect(items[1]).toMatchObject({ citations });
});

test("ссылки приходят вместе с закрытием реплики до следующего инструмента и только при совпадении метки", () => {
  const { store } = timedStore({});
  const citations = [
    {
      sourceId: "opaque",
      displayName: "Акт.pdf",
      marker: "S1",
      start: 3,
      end: 7,
      locator: { kind: "page" as const, page: 1 },
    },
  ];
  store.apply({ event: "turn_started", turn_id: "progress" });
  store.apply({ event: "text_delta", text: "Да [S" });
  store.apply({ event: "text_delta", text: "1]" });
  store.apply({ event: "usage_delta", usage: emptyUsage(), citations });
  expect(store.getSnapshot().items[0]).toMatchObject({ done: true, citations });
  store.apply({ event: "text_delta", text: "Да [S2]" });
  store.apply({ event: "usage_delta", usage: emptyUsage(), citations });
  expect(store.getSnapshot().items[1]).not.toHaveProperty("citations");
  store.dispose();
});
