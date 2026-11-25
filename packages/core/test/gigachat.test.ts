import { describe, expect, test } from "bun:test";
import { GigaChat, GigaChatAuth, type ProviderError, StreamAccumulator } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";
import { collect, jsonResponse, LS_TOOL, req, scriptedFetch, sseResponse } from "./support/sse.ts";

const token = (t: string, expiresAt = 10 ** 13) =>
  jsonResponse(200, { access_token: t, expires_at: expiresAt });
const callChunk = {
  choices: [
    {
      delta: { function_call: { name: "ls", arguments: { path: "." } }, functions_state_id: "fs1" },
      finish_reason: "function_call",
    },
  ],
};

describe("GigaChat", () => {
  test("OAuth exchange, then a function call", async () => {
    const { fetch, requests } = scriptedFetch([
      token("T1"),
      sseResponse([callChunk], { done: true }),
    ]);
    const p = new GigaChat({ credentials: "CRED", fetch, clock: () => 0, newId: () => "id1" });
    const acc = new StreamAccumulator(p.name);
    for (const e of await collect(p.stream(req({ tools: [LS_TOOL] })))) acc.feed(e);
    expect(acc.message().content).toEqual([
      {
        type: "tool_call",
        id: "call_id1",
        name: "ls",
        args: { path: "." },
        extra: { functions_state_id: "fs1" },
      },
    ]);
    expect(acc.stopReason).toBe("tool_use");
    expect(requests[0]?.url).toBe("https://ngw.devices.sberbank.ru:9443/api/v2/oauth");
    expect(requests[0]?.headers.Authorization).toBe("Basic CRED");
    expect(requests[0]?.body).toBe("scope=GIGACHAT_API_PERS");
    expect(requests[1]?.headers.Authorization).toBe("Bearer T1");
    const chat = requests[1]?.body as { functions: unknown[] } | undefined;
    expect(chat?.functions).toHaveLength(1);
  });

  test("the token is cached and refreshed 60 s before expiry", async () => {
    let now = 1000;
    const { fetch, requests } = scriptedFetch([token("A", 1000 + 3600), token("B", 1000 + 7200)]);
    const auth = new GigaChatAuth({ credentials: "C", fetch, clock: () => now });
    expect(await auth.token()).toBe("A");
    now = 1000 + 3000;
    expect(await auth.token()).toBe("A");
    now = 1000 + 3550;
    expect(await auth.token()).toBe("B");
    expect(requests).toHaveLength(2);
  });

  test("expires_at in milliseconds is understood", async () => {
    const { fetch } = scriptedFetch([token("A", 5_000_000_000_000)]);
    const auth = new GigaChatAuth({ credentials: "C", fetch, clock: () => 4_000_000_000 });
    expect(await auth.token()).toBe("A");
  });

  test("a 401 refreshes the token once and retries", async () => {
    const { fetch, requests } = scriptedFetch([
      token("OLD"),
      jsonResponse(401, { message: "expired" }),
      token("NEW"),
      sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }], {
        done: true,
      }),
    ]);
    const p = new GigaChat({ credentials: "C", fetch, clock: () => 0 });
    const events = await collect(p.stream(req()));
    expect(events).toContainEqual({ type: "text_delta", text: "ok" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual([
      "Basic C",
      "Bearer OLD",
      "Basic C",
      "Bearer NEW",
    ]);
  });

  test("bad credentials are an auth error; missing credentials too", async () => {
    const { fetch } = scriptedFetch([jsonResponse(401, { message: "bad" })]);
    const p = new GigaChat({ credentials: "C", fetch, clock: () => 0 });
    const err = (await collect(p.stream(req())).catch((e: unknown) => e)) as ProviderError;
    expect(err.kind).toBe("auth");
    const none = new GigaChat({ credentials: null, fetch, clock: () => 0 });
    expect(
      ((await collect(none.stream(req())).catch((e: unknown) => e)) as ProviderError).kind,
    ).toBe("auth");
  });

  test("history: function messages, images omitted, several calls split", () => {
    const p = new GigaChat({ credentials: "C" });
    const body = p.buildPayload(
      req({
        messages: [
          userMessage("look", [{ type: "image", media_type: "image/png", data: "AAA" }]),
          assistantMessage([
            { type: "text", text: "two calls" },
            {
              type: "tool_call",
              id: "a",
              name: "ls",
              args: { path: "." },
              extra: { functions_state_id: "s1" },
            },
            { type: "tool_call", id: "b", name: "read_file", args: { file_path: "x" }, extra: {} },
          ]),
          toolResultsMessage([
            {
              type: "tool_result",
              call_id: "a",
              name: "ls",
              is_error: false,
              content: [{ type: "text", text: "x" }],
            },
            {
              type: "tool_result",
              call_id: "b",
              name: "",
              is_error: false,
              content: [{ type: "text", text: "body" }],
            },
          ]),
        ],
      }),
    ) as { messages: unknown[] };
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "look\n[image omitted]" },
      {
        role: "assistant",
        content: "two calls",
        function_call: { name: "ls", arguments: { path: "." } },
        functions_state_id: "s1",
      },
      { role: "function", name: "ls", content: '{"result":"x"}' },
      {
        role: "assistant",
        content: "",
        function_call: { name: "read_file", arguments: { file_path: "x" } },
      },
      { role: "function", name: "read_file", content: '{"result":"body"}' },
    ]);
  });

  test("withRetry shares the token cache", async () => {
    const { fetch, requests } = scriptedFetch([
      token("T"),
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }], { done: true }),
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }], { done: true }),
    ]);
    const p = new GigaChat({ credentials: "C", fetch, clock: () => 0 });
    await collect(p.stream(req()));
    await collect(
      p.withRetry({ attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: false }).stream(req()),
    );
    expect(requests.filter((r) => r.url.includes("oauth"))).toHaveLength(1);
  });
});
