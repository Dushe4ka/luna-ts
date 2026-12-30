/**
 * Ход по SSE, история и подтверждения (порт `PY/tests/test_server_turns.py` и
 * `PY/tests/test_server_approvals.py`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventLog, FakeProvider, Rules, Session, toAbsPath } from "@luna/core";
import { assistantMessage, type Message, toolResultsMessage, userMessage } from "@luna/protocol";
import { historyEntries } from "../src/server/turns.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  type Served,
  send,
  serve,
  stripIndex,
} from "./support/server.ts";

let tmp: string;
let env: Env;
let project: string;
let served: Served | null = null;
let logs: EventLog[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("ход-"));
  project = join(tmp, "проект");
  mkdirSync(project);
});
afterEach(async () => {
  await served?.close();
  served = null;
  for (const log of logs) log.close();
  logs = [];
  cleanup(tmp);
});

const start = (opts: MakeAppOptions = {}) => {
  const app = makeApp(env, opts);
  served = serve(app);
  return { app, s: served };
};

const session = (): Session => {
  const log = new EventLog(join(tmp, "log.db"));
  logs.push(log);
  return Session.create(log, toAbsPath(project));
};

const add = (s: Session, message: Message) => {
  s.append(message.role === "tool" ? "tool_results" : message.role, { message });
};

const editAPy = () => {
  writeFileSync(join(project, "a.py"), "original\n");
  const args = { file_path: "a.py", old_string: "original", new_string: "changed" };
  return [FakeProvider.call("edit_file", args, "e1"), FakeProvider.text("done")];
};

const edit = (oldText: string, newText: string, callId = "e1") =>
  FakeProvider.call(
    "edit_file",
    { file_path: "a.py", old_string: oldText, new_string: newText },
    callId,
  );

const readA = () => readFileSync(join(project, "a.py"), "utf8");

describe("turns (PY tests/test_server_turns.py)", () => {
  test("get history includes tool calls in order", async () => {
    writeFileSync(join(project, "README.md"), "# Luna\n");
    const { s } = start({
      default: [
        FakeProvider.call("read_file", { file_path: "README.md" }, "c1"),
        FakeProvider.text("it parses the config file"),
      ],
    });
    await send(s, "t1", project, "what does this repo do");
    const resp = await s.fetch(`/sessions/t1/messages?workdir=${encodeURIComponent(project)}`);
    const { messages } = (await resp.json()) as { messages: Record<string, unknown>[] };
    expect(messages[0]).toEqual({ role: "user", content: "what does this repo do" });
    const tool = messages[1] as Record<string, unknown>;
    expect([tool.role, tool.name, tool.args_preview, tool.ok]).toEqual([
      "tool",
      "read_file",
      "README.md",
      true,
    ]);
    expect(tool.detail).toBe("прочитан файл");
    expect(messages[2]).toEqual({
      role: "assistant",
      content: "it parses the config file",
      viewed: ["README.md"],
      viewedSources: [{ displayName: "README.md", sourceId: expect.any(String) }],
      author: { ref: { scope: "builtin", id: "main" }, name: "Основной" },
    });
  });

  test("legacy provider markers are hidden only in assistant replies", () => {
    const s = session();
    const token = "\uE200cite\uE202turn0search1\uE201";
    add(s, userMessage(token));
    const start = token.length * 2 + 2;
    s.append("assistant", {
      message: assistantMessage([{ type: "text", text: `${token}😀${token}[S1]` }]),
      citations: [
        {
          marker: "S1",
          start,
          end: start + 4,
          sourceId: "saved-1",
          displayName: "log.txt",
          locator: { kind: "page", page: 1 },
        },
      ],
    });
    expect(historyEntries(s.records())).toMatchObject([
      { role: "user", content: token },
      { role: "assistant", content: "😀[S1]", citations: [{ start: 2, end: 6 }] },
    ]);
  });

  test("history preserves the author at the time of each reply", () => {
    const s = session();
    const author = {
      ref: { scope: "user" as const, id: "research" },
      name: "Исследователь",
      avatar: 3,
    };
    s.append("turn_started", { turn_id: "a", author });
    add(s, assistantMessage([{ type: "text", text: "Один" }]));
    s.append("turn_started", { turn_id: "b" });
    add(s, assistantMessage([{ type: "text", text: "Два" }]));
    expect(historyEntries(s.records())).toEqual([
      { role: "assistant", content: "Один", author },
      { role: "assistant", content: "Два" },
    ]);
  });

  test("history shows only text from block content", () => {
    const s = session();
    add(
      s,
      assistantMessage([
        { type: "text", text: "Сейчас посмотрю." },
        { type: "tool_call", id: "c1", name: "ls", args: {}, extra: {} },
      ]),
    );
    expect(historyEntries(s.records())).toEqual([
      { role: "assistant", content: "Сейчас посмотрю." },
    ]);
  });

  test("история сохраняет путь публикации целиком отдельно от краткой подписи", () => {
    const s = session();
    const path = "Готовые отчёты/План  ремонта с уточнениями заказчика.xlsx";
    add(
      s,
      assistantMessage([
        { type: "tool_call", id: "doc", name: "publish_file", args: { path }, extra: {} },
      ]),
    );
    add(
      s,
      toolResultsMessage([
        {
          type: "tool_result",
          call_id: "doc",
          name: "publish_file",
          is_error: false,
          content: [{ type: "text", text: "ok" }],
        },
      ]),
    );
    expect(historyEntries(s.records())).toMatchObject([
      { document_path: path, args_preview: expect.stringContaining("…") },
    ]);
  });

  test("history marks errored tool calls", () => {
    const s = session();
    add(
      s,
      assistantMessage([
        { type: "tool_call", id: "c1", name: "execute", args: { command: "false" }, extra: {} },
      ]),
    );
    add(
      s,
      toolResultsMessage([
        {
          type: "tool_result",
          call_id: "c1",
          content: [{ type: "text", text: "exit 1" }],
          is_error: true,
          name: "execute",
        },
      ]),
    );
    expect(historyEntries(s.records())).toEqual([
      { role: "tool", name: "execute", args_preview: "false", ok: false, detail: "exit 1" },
    ]);
  });

  test("history hides undone turns", () => {
    const s = session();
    for (const [turnId, text] of [
      ["a", "kept"],
      ["b", "undone"],
    ] as const) {
      s.append("turn_started", { turn_id: turnId });
      add(s, userMessage(text));
    }
    s.append("rewound", { turn_id: "b" });
    expect(historyEntries(s.records())).toEqual([{ role: "user", content: "kept" }]);
  });

  test("tool_started carries args_preview", async () => {
    const { s } = start({
      default: [FakeProvider.call("ls", { path: "погода Орёл" }, "c1"), FakeProvider.text("ok")],
    });
    const { events } = await send(s, "t1", project, "look");
    const started = events.find((e) => e.event === "tool_started");
    expect(started?.args_preview).toBe("погода Орёл");
  });

  test("history of a fresh session is empty", async () => {
    const { s } = start();
    const resp = await s.fetch(
      `/sessions/never-used/messages?workdir=${encodeURIComponent(project)}`,
    );
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ messages: [] });
  });

  test("a turn that raises surfaces an error event, not silence", async () => {
    const { s } = start({ default: [[new Error("insufficient balance")]] });
    const { events } = await send(s, "boom", project, "hi");
    const last = events.at(-1) as Record<string, unknown>;
    expect(last.event).toBe("error");
    expect(String(last.message)).toContain("insufficient balance");
  });

  test("a message streams text_delta and turn_done", async () => {
    const { s } = start({ default: [FakeProvider.text("hello from the agent")] });
    const { resp, events } = await send(s, "abc", project, "hi");
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toStartWith("text/event-stream");
    expect(stripIndex(events)).toContainEqual({
      event: "text_delta",
      text: "hello from the agent",
    });
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("a message records the session title from the first message", async () => {
    const { app, s } = start();
    await send(s, "abc", project, "please help me fix this bug");
    const rows = app.state.log.list(toAbsPath(project));
    expect(rows.map((r) => [r.id, r.title])).toEqual([["abc", "please help me fix this bug"]]);
  });

  test("a message that pauses on approval still bumps updated", async () => {
    const { app, s } = start({ default: [FakeProvider.text("ok"), ...editAPy()] });
    await send(s, "t3", project, "first message");
    const firstUpdated = app.state.log.info("t3")?.updated as number;
    await Bun.sleep(10);
    const beforeSecond = Date.now() / 1000;
    const { events } = await send(s, "t3", project, "edit it");
    expect(events.at(-1)?.event).toBe("approval_needed");
    const secondUpdated = app.state.log.info("t3")?.updated as number;
    expect(secondUpdated).toBeGreaterThanOrEqual(beforeSecond);
    expect(beforeSecond).toBeGreaterThan(firstUpdated);
  });

  const sendEdit = async (sid: string) => {
    const { s } = start({ default: editAPy() });
    return (await send(s, sid, project, "edit it")).events;
  };

  test("an allow rule auto-approves without prompting", async () => {
    mkdirSync(join(project, ".luna"));
    writeFileSync(join(project, ".luna", "permissions.toml"), 'allow = ["edit_file:a.py"]\n');
    const events = await sendEdit("allowed");
    expect(events.some((e) => e.event === "approval_needed")).toBe(false);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(readA()).toBe("changed\n");
  });

  test("a deny rule auto-rejects without prompting", async () => {
    mkdirSync(join(project, ".luna"));
    writeFileSync(join(project, ".luna", "permissions.toml"), 'deny = ["edit_file:a.py"]\n');
    const events = await sendEdit("denied");
    expect(events.some((e) => e.event === "approval_needed")).toBe(false);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(readA()).toBe("original\n");
  });

  test("no matching rule still asks the client", async () => {
    mkdirSync(join(project, ".luna"));
    writeFileSync(
      join(project, ".luna", "permissions.toml"),
      'allow = ["edit_file:somewhere-else.py"]\n',
    );
    const events = await sendEdit("asked");
    expect(events.at(-1)?.event).toBe("approval_needed");
    expect(events.some((e) => e.event === "turn_done")).toBe(false);
    expect(readA()).toBe("original\n");
  });

  // test_history_is_read_off_the_event_loop: в TS журнал читается синхронно (bun:sqlite),
  // потоков нет — тест неприменим.

  test("images in the body reach the model", async () => {
    const providers = new Map<string, FakeProvider>();
    const { s } = start({ providers });
    await send(s, "img", project, "look", {
      extra: { images: [{ media_type: "image/png", data: "aGk=" }] },
    });
    const sent = providers.get("img")?.requests[0]?.messages.at(-1);
    expect(sent?.content.some((b) => b.type === "image" && b.media_type === "image/png")).toBe(
      true,
    );
  });

  test("@name of a project subagent asks to delegate; the catalog is live", async () => {
    const providers = new Map<string, FakeProvider>();
    const { s } = start({
      providers,
      default: [FakeProvider.text("ok"), FakeProvider.text("ok")],
    });
    const lastText = () =>
      (providers.get("at")?.requests.at(-1)?.messages.at(-1)?.content ?? [])
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
    await send(s, "at", project, "@fresh look around");
    expect(lastText()).toStartWith("@fresh look around\n(@fresh: not found)");
    // профиль, добавленный после сборки агента, — без пересборки
    mkdirSync(join(project, ".luna"), { recursive: true });
    writeFileSync(
      join(project, ".luna", "subagents.toml"),
      '[subagent.fresh]\ndescription = "d"\n',
    );
    await send(s, "at", project, "@fresh look around");
    expect(lastText()).toBe(
      "Delegate this to the 'fresh' subagent using the task tool: look around",
    );
  });

  test("images of the wrong shape are a 400", async () => {
    const { app, s } = start();
    const resp = await s.fetch("/sessions/img/messages", {
      method: "POST",
      json: { workdir: project, content: "look", images: [{ data: 1 }] },
    });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "bad_request" });
    expect(app.state.followers.size).toBe(0);
  });

  test("history marks a cancelled turn", () => {
    const s = session();
    s.append("turn_started", { turn_id: "t1" });
    add(s, userMessage("сделай"));
    add(s, assistantMessage([{ type: "text", text: "начинаю" }]));
    s.append("cancelled", { turn_id: "t1" });
    expect(historyEntries(s.records()).at(-1)).toEqual({
      role: "notice",
      level: "dim",
      text: "прервано",
    });
  });

  test("history shows the edited command of an approved edit", () => {
    const s = session();
    add(
      s,
      assistantMessage([
        { type: "tool_call", id: "c1", name: "execute", args: { command: "rm -rf /" }, extra: {} },
      ]),
    );
    s.append("approval", { call_id: "c1", decision: { type: "edit", args: { command: "ls" } } });
    add(
      s,
      toolResultsMessage([
        {
          type: "tool_result",
          call_id: "c1",
          content: [{ type: "text", text: "ok" }],
          is_error: false,
          name: "execute",
        },
      ]),
    );
    const tool = historyEntries(s.records()).find((e) => e.role === "tool");
    expect(tool && "args_preview" in tool ? tool.args_preview : null).toBe("ls");
  });

  test("history: a run summary replaces the cancelled notice; luna notices survive undo", () => {
    const s = session();
    s.append("turn_started", { turn_id: "t1" });
    add(s, userMessage("go"));
    s.append("luna_notice", { level: "ok", text: "профиль сохранён" });
    s.append("cancelled", { turn_id: "t1" });
    s.append("run_done", { level: "dim", text: "фоновая сессия «go» прервана" });
    s.append("rewound", { turn_id: "t1" });
    expect(historyEntries(s.records())).toEqual([
      { role: "notice", level: "ok", text: "профиль сохранён" },
    ]);
    s.append("restored", { turn_id: "t1" });
    expect(historyEntries(s.records())).toEqual([
      { role: "user", content: "go" },
      { role: "notice", level: "ok", text: "профиль сохранён" },
      { role: "notice", level: "dim", text: "фоновая сессия «go» прервана" },
    ]);
  });
});

describe("approvals (PY tests/test_server_approvals.py)", () => {
  test("отзыв доверия во время подтверждения отменяет и правку, и сохранение правила", async () => {
    let trusted = true;
    env.LUNA_AUTOMATIONS_V1 = "1";
    writeFileSync(join(project, "a.py"), "original\n");
    const { app, s } = start({
      default: [edit("original", "changed"), FakeProvider.text("done")],
      trustCheck: () => trusted,
    });
    const { events } = await send(s, "t1", project, "edit it");
    const paused = events.at(-1) as Record<string, unknown>;
    expect(paused.event).toBe("approval_needed");
    const call = (paused.value as { action_requests: { call_id: string }[] }).action_requests[0];
    const runtime = await app.state.runtimes.get("t1", project);
    expect(runtime.session.turnScope?.localToolApprovals).toBe(true);
    trusted = false;
    runtime.session.decide(call?.call_id ?? "", { type: "approve", always: "edit_file:a.py" });
    await app.state.manager.wait("t1");
    expect(readA()).toBe("original\n");
    expect(Rules.load([join(project, ".luna", "permissions.toml")]).allow).toEqual([]);
  });

  test("approve with always persists a project rule", async () => {
    writeFileSync(join(project, "a.py"), "original\n");
    const { s } = start({ default: [edit("original", "changed"), FakeProvider.text("done")] });
    const { events } = await send(s, "t2", project, "edit it", {
      decide: { type: "approve", always: "edit_file:a.py" },
    });
    expect(readA()).toBe("changed\n");
    const rules = Rules.load([join(project, ".luna", "permissions.toml")]);
    expect(rules.allow).toContain("edit_file:a.py");
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  test("always-allow is honoured on the next identical action", async () => {
    writeFileSync(join(project, "a.py"), "original\n");
    const { s } = start({
      default: [
        edit("original", "changed"),
        FakeProvider.text("done"),
        edit("changed", "again", "e2"),
        FakeProvider.text("done again"),
      ],
    });
    const first = await send(s, "t9", project, "edit it", {
      decide: { type: "approve", always: "edit_file:a.py" },
    });
    expect(first.events.some((e) => e.event === "approval_needed")).toBe(true);
    expect(readA()).toBe("changed\n");
    const second = await send(s, "t9", project, "edit it again");
    expect(second.events.some((e) => e.event === "approval_needed")).toBe(false);
    expect(second.events.at(-1)?.event).toBe("turn_done");
    expect(readA()).toBe("again\n");
  });

  test("approve resumes a blocked edit (the client re-attaches with /events)", async () => {
    writeFileSync(join(project, "a.py"), "original\n");
    const { s } = start({ default: [edit("original", "changed"), FakeProvider.text("done")] });
    const { events: first } = await send(s, "t1", project, "edit it");
    const paused = first.at(-1) as Record<string, unknown>;
    expect(paused.event).toBe("approval_needed");
    expect(readA()).toBe("original\n");
    const callId = (paused.value as { action_requests: Array<{ call_id: string }> })
      .action_requests[0]?.call_id;
    const ok = await s.fetch("/sessions/t1/approve", {
      method: "POST",
      json: { call_id: callId, decision: { type: "approve" } },
    });
    expect(await ok.json()).toEqual({ ok: true });
    // клиент ушёл до решения: он снова подключается к тому же запуску
    const resp = await s.fetch(`/sessions/t1/events?after=${paused.index}`);
    const { readSse } = await import("./support/server.ts");
    const rest = await readSse(resp);
    expect(readA()).toBe("changed\n");
    expect(rest.at(-1)?.event).toBe("turn_done");
  });

  test("reject with a message reaches the model", async () => {
    writeFileSync(join(project, "a.py"), "original\n");
    const providers = new Map<string, FakeProvider>();
    const { s } = start({
      providers,
      default: [edit("original", "changed"), FakeProvider.text("ok, left it")],
    });
    const { events } = await send(s, "t1", project, "edit it", {
      decide: { type: "reject", message: "not now" },
    });
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(readA()).toBe("original\n");
    const last = providers.get("t1")?.requests.at(-1)?.messages.at(-1);
    const result = last?.content.find((b) => b.type === "tool_result");
    const text = result?.type === "tool_result" ? JSON.stringify(result.content) : "";
    expect(text).toContain("not now");
  });
});

async function uploadReady(s: Served, base: string, name: string, content: string | Buffer) {
  const query = new URLSearchParams({ name, requestId: crypto.randomUUID() });
  const uploaded = await s.fetch(`${base}/materials?${query}`, { method: "POST", body: content });
  expect(uploaded.status).toBe(202);
  const { id } = (await uploaded.json()) as { id: string };
  for (let i = 0; i < 120; i++) {
    const status = (await (await s.fetch(`${base}/materials/${id}`)).json()) as { status: string };
    if (status.status === "ready") return id;
    expect(status.status).toBe("processing");
    await Bun.sleep(25);
  }
  throw new Error("material did not become ready");
}

test("принимает сообщение с материалами один раз и восстанавливает исходную подпись", async () => {
  const providers = new Map<string, FakeProvider>();
  const { app, s } = start({ providers });
  const created = await s.fetch("/sessions", { method: "POST", json: { workdir: project } });
  const { id } = (await created.json()) as { id: string };
  const base = `/sessions/${id}`;
  const materialIds = [
    await uploadReady(s, base, "первый.txt", "один 🐈"),
    await uploadReady(s, base, "второй.txt", "два"),
  ];
  const key = crypto.randomUUID();
  const request = {
    workdir: project,
    content: "Подпись",
    material_ids: materialIds,
    client_message_id: key,
  };
  const response = await s.fetch(`${base}/messages`, { method: "POST", json: request });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("turn_done");
  const status = await s.fetch(`${base}/submissions/${key}`);
  expect(await status.json()).toMatchObject({ status: "accepted" });
  const duplicate = await s.fetch(`${base}/messages`, { method: "POST", json: request });
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toMatchObject({
    error: "submission_exists",
    submission: { status: "accepted" },
  });
  const conflict = await s.fetch(`${base}/messages`, {
    method: "POST",
    json: { ...request, material_ids: [...materialIds].reverse() },
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: "submission_conflict" });
  expect(providers.get(id)?.requests).toHaveLength(1);
  const sent = providers.get(id)?.requests[0]?.messages.at(-1);
  const stored = app.state.log.records(id).find((record) => record.type === "user");
  expect(stored?.payload.message).toEqual(userMessage("Подпись"));
  const compactable = Session.open(app.state.log, id).entries()[0]?.message;
  expect(compactable).toEqual(userMessage("Подпись"));
  expect(JSON.stringify(sent)).toMatch(/один 🐈.*два/s);
  await s.close();
  const restarted = start();
  const history = await restarted.s.fetch(
    `${base}/messages?workdir=${encodeURIComponent(project)}`,
  );
  expect(await history.json()).toMatchObject({
    messages: [
      {
        role: "user",
        content: "Подпись",
        materials: materialIds.map((materialId) => ({ id: materialId })),
      },
      { role: "assistant" },
    ],
  });
});

test("принятие сообщения только с изображением учитывает vision своего провайдера", async () => {
  const config = join(env.XDG_CONFIG_HOME as string, "luna");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, "config.toml"),
    [
      "[provider.custom.fake]",
      'base_url = "http://127.0.0.1:9/v1"',
      'default_model = "test-model"',
      "vision = true",
    ].join("\n"),
  );
  const providers = new Map<string, FakeProvider>();
  const { app, s } = start({ providers });
  const png = readFileSync(new URL("./fixtures/materials/pixel.png", import.meta.url));

  for (const provider of ["fake", "openai"]) {
    const created = await s.fetch("/sessions", {
      method: "POST",
      json: { workdir: project, provider, model: "test-model" },
    });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };
    const base = `/sessions/${id}`;
    const imageId = await uploadReady(s, base, "Кадр.png", png);
    const key = crypto.randomUUID();
    const response = await s.fetch(`${base}/background`, {
      method: "POST",
      json: { workdir: project, content: "", material_ids: [imageId], client_message_id: key },
    });
    if (provider === "openai") {
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "vision_required" });
      expect(providers.get(id)?.requests).toHaveLength(0);
      expect(await (await s.fetch(`${base}/submissions/${key}`)).status).toBe(404);
      expect(await (await s.fetch(`${base}/materials`)).json()).toMatchObject({
        draft: [{ id: imageId }],
      });
      continue;
    }
    expect(response.status).toBe(200);
    expect((await app.state.manager.wait(id)).status).toBe("done");
    expect(providers.get(id)?.requests[0]?.messages.at(-1)?.content).toContainEqual({
      type: "image",
      media_type: "image/png",
      data: png.toString("base64"),
    });
    expect(app.state.log.info(id)?.title).toBe("Кадр.png");
    const history = await s.fetch(`${base}/messages?workdir=${encodeURIComponent(project)}`);
    expect(await history.json()).toMatchObject({
      messages: [
        { role: "user", content: "", materials: [{ id: imageId }] },
        { role: "assistant" },
        { role: "notice" },
      ],
    });
  }
});

test("публикует снимок только после подтверждения и сохраняет исходные байты", async () => {
  const report = join(project, "report.txt");
  writeFileSync(report, "первая версия");
  const { s } = start({
    default: [
      FakeProvider.call("publish_file", { path: "report.txt" }, "publish"),
      FakeProvider.text("готово"),
    ],
  });
  const created = await s.fetch("/sessions", { method: "POST", json: { workdir: project } });
  const { id } = (await created.json()) as { id: string };
  const { events } = await send(s, id, project, "Приложи отчёт", {
    decide: { type: "approve" },
  });
  expect(events).toContainEqual(
    expect.objectContaining({
      event: "approval_needed",
      value: expect.objectContaining({
        action_requests: [expect.objectContaining({ name: "publish_file" })],
      }),
    }),
  );
  writeFileSync(report, "вторая версия");
  const base = `/sessions/${id}/materials`;
  const listed = (await (await s.fetch(base)).json()) as { results: Array<{ id: string }> };
  expect(listed.results).toMatchObject([{ displayName: "report.txt", kind: "result" }]);
  const download = await s.fetch(`${base}/${listed.results[0]?.id}/content`);
  expect(await download.text()).toBe("первая версия");
});

test("read_attachment читает по Unicode code points и закрывает доступ к черновику", async () => {
  const scripts: Record<string, ReturnType<typeof FakeProvider.call | typeof FakeProvider.text>[]> =
    {};
  const providers = new Map<string, FakeProvider>();
  const { s } = start({ scripts, providers });
  const created = await s.fetch("/sessions", { method: "POST", json: { workdir: project } });
  const { id } = (await created.json()) as { id: string };
  const base = `/sessions/${id}`;
  const accepted = await uploadReady(s, base, "текст.txt", "A🐈BC");
  const draft = await uploadReady(s, base, "черновик.txt", "не передавать");
  scripts[id] = [
    FakeProvider.call("read_attachment", { id: accepted, offset: 1, limit: 2 }, "read"),
    FakeProvider.call("read_attachment", { id: draft }, "draft"),
    FakeProvider.text("готово"),
  ];
  await send(s, id, project, "Прочти", {
    extra: {
      client_message_id: crypto.randomUUID(),
      material_ids: [accepted],
    },
  });
  const history = await s.fetch(`${base}/messages?workdir=${encodeURIComponent(project)}`);
  const { messages } = (await history.json()) as { messages: Record<string, unknown>[] };
  expect(messages.filter(({ role }) => role === "tool")).toEqual([
    expect.objectContaining({
      ok: true,
      detail: "прочитано вложение",
    }),
    expect.objectContaining({ ok: false, detail: "attachment not found" }),
  ]);
  const readResult = providers.get(id)?.requests[1]?.messages.find(({ role }) => role === "tool");
  expect(readResult?.content[0]).toMatchObject({
    content: [{ type: "text", text: '{"text":"🐈B","nextOffset":3,"locators":["text"]}' }],
  });
});

test("сбой до записи сообщения оставляет черновик и позволяет повтор после сверки", async () => {
  let failPreparation = true;
  const providers = new Map<string, FakeProvider>();
  const { s } = start({
    providers,
    turnDeps: {
      beforeTurn: async () => {
        if (failPreparation) throw new Error("preparation failed");
      },
    },
  });
  const created = await s.fetch("/sessions", { method: "POST", json: { workdir: project } });
  const { id } = (await created.json()) as { id: string };
  const base = `/sessions/${id}`;
  const materialId = await uploadReady(s, base, "файл.txt", "текст");
  const key = crypto.randomUUID();
  const request = {
    workdir: project,
    content: "",
    material_ids: [materialId],
    client_message_id: key,
  };
  const failed = await s.fetch(`${base}/background`, { method: "POST", json: request });
  expect(failed.status).toBe(500);
  expect(await (await s.fetch(`${base}/submissions/${key}`)).json()).toMatchObject({
    status: "interrupted",
  });
  expect(await (await s.fetch(`${base}/materials`)).json()).toMatchObject({
    draft: [{ id: materialId }],
  });
  expect(providers.get(id)?.requests).toHaveLength(0);
  failPreparation = false;
  const retry = await s.fetch(`${base}/messages`, { method: "POST", json: request });
  expect(await retry.text()).toContain("turn_done");
  expect(await (await s.fetch(`${base}/submissions/${key}`)).json()).toMatchObject({
    status: "accepted",
  });
  expect(providers.get(id)?.requests).toHaveLength(1);
});

test("publish_file соблюдает режим плана и корень даже при полном доступе", async () => {
  const inside = join(project, "report.txt");
  const outside = join(tmp, "outside.txt");
  writeFileSync(inside, "workspace");
  writeFileSync(outside, "outside workspace");
  const { app, s } = start({
    scripts: {
      planned: [FakeProvider.call("publish_file", { path: inside }), FakeProvider.text("ok")],
      outside: [FakeProvider.call("publish_file", { path: outside }), FakeProvider.text("ok")],
    },
  });
  const checks = [
    { id: "planned", plan: true, detail: "plan mode is on" },
    { id: "outside", plan: false, detail: "file is outside the allowed workspace" },
  ];
  for (const { id, plan, detail } of checks) {
    const runtime = await app.state.runtimes.get(id, project);
    runtime.state.plan = plan;
    runtime.state.access = "full";
    await send(s, id, project, "Опубликуй файл");
    const base = `/sessions/${id}`;
    const history = await s.fetch(`${base}/messages?workdir=${encodeURIComponent(project)}`);
    const { messages } = (await history.json()) as { messages: Record<string, unknown>[] };
    expect(messages).toContainEqual(
      expect.objectContaining({
        role: "tool",
        name: "publish_file",
        ok: false,
        detail: expect.stringContaining(detail),
      }),
    );
    expect(await (await s.fetch(`${base}/materials`)).json()).toMatchObject({ results: [] });
  }
});
