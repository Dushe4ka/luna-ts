import { describe, expect, spyOn, test } from "bun:test";
import type {
  ContentBlock,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import { agent, client } from "@agentclientprotocol/sdk";
import { type ApprovalRequest, emptyUsage, type TurnEvent } from "@luna/protocol";
import {
  decisionFor,
  KINDS,
  permissionFor,
  promptToInput,
  STOPS,
  stopReasonFor,
  textChunk,
  updatesFor,
} from "../src/acp/bridge.ts";

const usage = (input: number, output: number) => ({ ...emptyUsage(), input, output });

const turnDone = (stop_reason: string): TurnEvent => ({
  event: "turn_done",
  usage: emptyUsage(),
  cost: null,
  stop_reason,
});

const request = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  call_id: "c2",
  name: "execute",
  args: { command: "pytest" },
  description: "pytest",
  suggested_rule: "execute:pytest *",
  ...over,
});

describe("updatesFor (test_bridge_updates)", () => {
  test("текст и размышления", () => {
    expect(updatesFor({ event: "text_delta", text: "hi" }, null)).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
    ]);
    expect(updatesFor({ event: "thinking_delta", text: "hm" }, null)[0]?.sessionUpdate).toBe(
      "agent_thought_chunk",
    );
  });

  test("начало и конец инструмента", () => {
    const start = updatesFor(
      {
        event: "tool_started",
        call_id: "c1",
        name: "edit_file",
        args: { file_path: "a.py" },
        args_preview: "a.py",
      },
      null,
    );
    expect(start).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "edit_file a.py",
        kind: "edit",
        status: "in_progress",
        rawInput: { file_path: "a.py" },
      },
    ]);
    const done = updatesFor(
      {
        event: "tool_finished",
        call_id: "c1",
        name: "edit_file",
        ok: false,
        detail: "old_string not found",
        duration: 0.1,
      },
      null,
    );
    expect(done).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "old_string not found" } }],
      },
    ]);
    const ok = updatesFor(
      { event: "tool_finished", call_id: "c1", name: "ls", ok: true, detail: "", duration: 0 },
      null,
    );
    expect(ok).toEqual([
      { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" },
    ]);
  });

  test("неизвестный инструмент — kind other", () => {
    const [u] = updatesFor(
      { event: "tool_started", call_id: "c9", name: "mystery", args: {}, args_preview: "" },
      null,
    );
    expect(u).toMatchObject({ kind: "other", title: "mystery" });
  });

  test("план из todos; неизвестный статус — pending", () => {
    expect(
      updatesFor({ event: "todos", todos: [{ content: "x", status: "in_progress" }] }, null),
    ).toEqual([
      {
        sessionUpdate: "plan",
        entries: [{ content: "x", priority: "medium", status: "in_progress" }],
      },
    ]);
    expect(
      updatesFor({ event: "todos", todos: [{ content: "y", status: "weird" }] }, null),
    ).toEqual([
      { sessionUpdate: "plan", entries: [{ content: "y", priority: "medium", status: "pending" }] },
    ]);
  });

  test("уведомления и ошибки", () => {
    expect(updatesFor({ event: "notice", level: "warn", text: "careful" }, null)).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n_careful_\n" } },
    ]);
    expect(updatesFor({ event: "notice", level: "error", text: "bad" }, null)).toHaveLength(1);
    expect(updatesFor({ event: "notice", level: "dim", text: "quiet" }, null)).toEqual([]);
    expect(updatesFor({ event: "notice", level: "info", text: "fyi" }, null)).toEqual([]);
    expect(updatesFor({ event: "error", message: "boom", kind: "provider" }, null)).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "\n**Error:** boom\n" },
      },
    ]);
  });

  test("usage_update только при известном окне", () => {
    const ev: TurnEvent = { event: "usage_delta", usage: usage(10, 5) };
    expect(updatesFor(ev, null)).toEqual([]);
    expect(updatesFor(ev, 1000)).toEqual([{ sessionUpdate: "usage_update", used: 15, size: 1000 }]);
  });

  test("прочие события не дают обновлений", () => {
    expect(updatesFor({ event: "turn_started", turn_id: "t" }, null)).toEqual([]);
    expect(updatesFor(turnDone("end"), null)).toEqual([]);
    expect(updatesFor({ event: "cancelled" }, null)).toEqual([]);
  });

  test("textChunk", () => {
    expect(textChunk("user_message_chunk", "q")).toEqual({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "q" },
    });
  });
});

describe("подтверждения", () => {
  test("test_permission_round_trip", () => {
    const req = request();
    const { toolCall, options } = permissionFor(req);
    expect(toolCall).toEqual({
      toolCallId: "c2",
      title: "execute pytest",
      kind: "execute",
      status: "pending",
      rawInput: { command: "pytest" },
    });
    expect(options).toEqual([
      { optionId: "allow_once", name: "Allow", kind: "allow_once" },
      { optionId: "allow_always", name: "Always allow (execute:pytest *)", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ]);
    expect(decisionFor({ outcome: "selected", optionId: "allow_once" }, req)).toEqual({
      type: "approve",
    });
    expect(decisionFor({ outcome: "selected", optionId: "allow_always" }, req)).toEqual({
      type: "approve",
      always: "execute:pytest *",
    });
    expect(decisionFor({ outcome: "selected", optionId: "reject_once" }, req)).toEqual({
      type: "reject",
      message: "rejected in the editor",
    });
    expect(decisionFor({ outcome: "cancelled" }, req)).toEqual({
      type: "reject",
      message: "cancelled in the editor",
    });
    expect(decisionFor(null, req)).toEqual({ type: "reject", message: "cancelled in the editor" });
  });

  test("test_permission_always_label_names_every_rule", () => {
    const req = request({
      call_id: "c3",
      args: { command: "cd x && ls" },
      description: "",
      suggested_rule: "execute:cd *",
      suggested_rules: ["execute:cd *", "execute:ls *"],
    });
    const { toolCall, options } = permissionFor(req);
    expect(toolCall.title).toBe("execute");
    expect(options[1]?.name).toBe("Always allow (execute:cd *, execute:ls *)");
  });
});

describe("test_stop_reasons_and_prompt_input", () => {
  test("причины остановки", () => {
    expect(stopReasonFor([turnDone("end")])).toBe("end_turn");
    expect(stopReasonFor([turnDone("max_tokens")])).toBe("max_tokens");
    expect(stopReasonFor([turnDone("max_steps")])).toBe("max_turn_requests");
    expect(stopReasonFor([turnDone("something_new")])).toBe("end_turn");
    expect(stopReasonFor([{ event: "cancelled" }])).toBe("cancelled");
    expect(stopReasonFor([turnDone("refusal"), { event: "cancelled" }])).toBe("cancelled");
    expect(stopReasonFor([])).toBe("end_turn");
    expect(STOPS.tool_use).toBe("end_turn");
    expect(KINDS.task).toBe("think");
  });

  test("ввод из блоков промпта", () => {
    const { text, images } = promptToInput([
      { type: "text", text: "fix" },
      { type: "image", mimeType: "image/png", data: "AAA" },
      { type: "resource", resource: { uri: "file:///a.py", text: "x = 1" } },
      { type: "resource_link", uri: "file:///b.py", name: "b.py" },
      { type: "audio", mimeType: "audio/wav", data: "BBB" },
    ]);
    expect(text).toBe("fix\n<attached: file:///a.py>\nx = 1\n</attached>\n(see file:///b.py)");
    expect(images).toEqual([{ type: "image", media_type: "image/png", data: "AAA" }]);
  });

  test("изображение без mimeType — image/png (как Python .get)", () => {
    const blocks = [
      { type: "image", data: "CCC" },
      { type: "image", mimeType: "", data: "DDD" },
    ] as unknown as ContentBlock[];
    // Пустой mimeType сохраняется: Python `.get` подставляет умолчание только при отсутствии.
    expect(promptToInput(blocks).images).toEqual([
      { type: "image", media_type: "image/png", data: "CCC" },
      { type: "image", media_type: "", data: "DDD" },
    ]);
  });

  test("ресурс-blob без текста", () => {
    const { text } = promptToInput([
      { type: "resource", resource: { uri: "file:///x.bin", blob: "AA==" } },
    ]);
    expect(text).toBe("\n<attached: file:///x.bin>\n\n</attached>");
  });
});

/** Все обновления моста, отправленные настоящим SDK, проходят его zod-схему на стороне клиента. */
test("обновления проходят схему SDK", async () => {
  const req = request({ suggested_rules: ["execute:pytest *"] });
  const events: TurnEvent[] = [
    { event: "text_delta", text: "hi" },
    { event: "thinking_delta", text: "hm" },
    {
      event: "tool_started",
      call_id: "c1",
      name: "grep",
      args: { pattern: "x" },
      args_preview: "x",
    },
    {
      event: "tool_finished",
      call_id: "c1",
      name: "grep",
      ok: true,
      detail: "1 match",
      duration: 1,
    },
    { event: "todos", todos: [{ content: "a", status: "completed" }, { status: "??" }] },
    { event: "notice", level: "warn", text: "w" },
    { event: "error", message: "e", kind: "x" },
    { event: "usage_delta", usage: usage(3, 4) },
  ];
  const sent: SessionUpdate[] = [
    ...events.flatMap((e) => updatesFor(e, 200_000)),
    textChunk("user_message_chunk", "q"),
  ];
  // Контроль: без обязательного `toolCallId` схема отбрасывает обновление целиком
  // (битые пункты плана она лишь молча выкидывает, поэтому ниже сравнение на равенство).
  const broken = { sessionUpdate: "tool_call", title: "no id" };

  const received: SessionNotification[] = [];
  let permission: unknown = null;
  const clientApp = client()
    .onNotification("session/update", (ctx) => {
      received.push(ctx.params);
    })
    .onRequest("session/request_permission", (ctx) => {
      permission = ctx.params;
      return { outcome: { outcome: "selected", optionId: "allow_always" } };
    });
  // SDK сообщает об отказе схемы через console.error: глушим и берём код ошибки.
  const { promise: rejected, resolve: onRejected } = Promise.withResolvers<unknown[]>();
  const errors = spyOn(console, "error").mockImplementation((...args) => onRejected(args));
  let response: RequestPermissionResponse;
  try {
    response = await agent().connectWith(clientApp, async (ctx) => {
      for (const update of sent) await ctx.notify("session/update", { sessionId: "s1", update });
      await ctx
        .notify("session/update", { sessionId: "s1", update: broken as unknown as SessionUpdate })
        .catch(() => undefined);
      const { toolCall, options } = permissionFor(req);
      return ctx.request("session/request_permission", { sessionId: "s1", toolCall, options });
    });
    const timeout = Bun.sleep(2000).then(() => {
      throw new Error("the SDK did not reject the broken update");
    });
    const logged = await Promise.race([rejected, timeout]);
    expect(logged).toContainEqual(expect.objectContaining({ code: -32602 }));
  } finally {
    errors.mockRestore();
  }
  expect(received.map((n) => n.update)).toEqual(sent);
  expect(permission).toMatchObject({ sessionId: "s1", toolCall: { toolCallId: "c2" } });
  expect(decisionFor(response.outcome, req)).toEqual({
    type: "approve",
    always: "execute:pytest *",
  });
});

test("имена из прототипа объекта не попадают в KINDS и STOPS", () => {
  for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    const [u] = updatesFor(
      { event: "tool_started", call_id: "c", name, args: {}, args_preview: "" },
      null,
    );
    expect(u).toMatchObject({ kind: "other" });
    expect(permissionFor(request({ name })).toolCall.kind).toBe("other");
    expect(stopReasonFor([turnDone(name)])).toBe("end_turn");
  }
});
