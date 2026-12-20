import { describe, expect, test } from "bun:test";
import {
  AnthropicMessages,
  type FetchLike,
  GigaChat,
  GoogleGenAI,
  OpenAIChat,
  OpenAIResponses,
  type Provider,
  ProviderError,
  type RetryPolicy,
  StreamAccumulator,
} from "@luna/core";
import { assistantMessage, type Message, toolResultsMessage, userMessage } from "@luna/protocol";
import { collect, jsonResponse, LS_TOOL, req, scriptedFetch, sseResponse } from "./support/sse.ts";

type Adapter = Provider & { buildPayload(r: ReturnType<typeof req>): Record<string, unknown> };
const ONE_TRY: RetryPolicy = { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true };
const TWO_TRIES: RetryPolicy = { attempts: 2, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true };

interface Case {
  name: string;
  /** Ответы, которые уходят перед потоком (OAuth GigaChat). */
  preamble: Array<() => Response>;
  make(fetch: FetchLike, retry: RetryPolicy): Adapter;
  toolScript(): () => Response;
  textScript(text: string): () => Response;
  /** Поток, оборванный после одного текстового фрагмента. */
  cutScript(text: string): () => Response;
  /** Ответы на запрос, который закончился HTTP-ошибкой (GigaChat на 401 один раз обновляет токен). */
  errorScript?(status: number, body: unknown): Array<() => Response>;
}

const GIGA_TOKEN = jsonResponse(200, { access_token: "t", expires_at: 10 ** 13 });

const CASES: Case[] = [
  {
    name: "openai_chat",
    preamble: [],
    make: (fetch, retry) => new OpenAIChat({ apiKey: "k", fetch, retry, sleep: async () => {} }),
    toolScript: () =>
      sseResponse(
        [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "c1", function: { name: "ls", arguments: '{"path": "."}' } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ],
        { done: true },
      ),
    textScript: (t) =>
      sseResponse([{ choices: [{ delta: { content: t }, finish_reason: "stop" }] }], {
        done: true,
      }),
    cutScript: (t) => sseResponse([{ choices: [{ delta: { content: t } }] }]),
  },
  {
    name: "anthropic",
    preamble: [],
    make: (fetch, retry) =>
      new AnthropicMessages({ apiKey: "k", fetch, retry, sleep: async () => {} }),
    toolScript: () =>
      sseResponse([
        [
          "content_block_start",
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "c1", name: "ls" },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"path": "."}' },
          },
        ],
        [
          "message_delta",
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 1 },
          },
        ],
      ]),
    textScript: (t) =>
      sseResponse([
        [
          "content_block_delta",
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } },
        ],
        [
          "message_delta",
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 },
          },
        ],
      ]),
    cutScript: (t) =>
      sseResponse([
        [
          "content_block_delta",
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } },
        ],
      ]),
  },
  {
    name: "openai_responses",
    preamble: [],
    make: (fetch, retry) =>
      new OpenAIResponses({ apiKey: "k", fetch, retry, sleep: async () => {} }),
    toolScript: () =>
      sseResponse([
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", call_id: "c1", name: "ls" },
        },
        { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path": "."}' },
        { type: "response.completed", response: { status: "completed", usage: {} } },
      ]),
    textScript: (t) =>
      sseResponse([
        { type: "response.output_text.delta", delta: t },
        { type: "response.completed", response: { status: "completed", usage: {} } },
      ]),
    cutScript: (t) => sseResponse([{ type: "response.output_text.delta", delta: t }]),
  },
  {
    name: "google",
    preamble: [],
    make: (fetch, retry) => new GoogleGenAI({ apiKey: "k", fetch, retry, sleep: async () => {} }),
    toolScript: () =>
      sseResponse([
        {
          candidates: [
            {
              content: { parts: [{ functionCall: { id: "c1", name: "ls", args: { path: "." } } }] },
              finishReason: "STOP",
            },
          ],
        },
      ]),
    textScript: (t) =>
      sseResponse([{ candidates: [{ content: { parts: [{ text: t }] }, finishReason: "STOP" }] }]),
    cutScript: (t) => sseResponse([{ candidates: [{ content: { parts: [{ text: t }] } }] }]),
  },
  {
    name: "gigachat",
    preamble: [GIGA_TOKEN],
    // на 401 GigaChat один раз обновляет токен и повторяет запрос (как в Python)
    errorScript: (status, body) =>
      status === 401
        ? [GIGA_TOKEN, jsonResponse(401, body), GIGA_TOKEN, jsonResponse(401, body)]
        : [GIGA_TOKEN, jsonResponse(status, body)],
    make: (fetch, retry) =>
      new GigaChat({ credentials: "k", fetch, retry, sleep: async () => {}, clock: () => 0 }),
    toolScript: () =>
      sseResponse(
        [
          {
            choices: [
              {
                delta: { function_call: { name: "ls", arguments: { path: "." } } },
                finish_reason: "function_call",
              },
            ],
          },
        ],
        { done: true },
      ),
    textScript: (t) =>
      sseResponse([{ choices: [{ delta: { content: t }, finish_reason: "stop" }] }], {
        done: true,
      }),
    cutScript: (t) => sseResponse([{ choices: [{ delta: { content: t } }] }]),
  },
];

test("OAuth GigaChat не принимает токен из ответа 307", async () => {
  let calls = 0;
  const provider = new GigaChat({
    credentials: "fake",
    fetch: async () => {
      calls++;
      return Response.json({ access_token: "private-marker" }, { status: 307 });
    },
  });
  await expect(provider.auth.token()).rejects.toMatchObject({ status: 307, retryable: false });
  expect(calls).toBe(1);
});

for (const c of CASES) {
  describe(`contract: ${c.name}`, () => {
    test("запросы модели и авторизации не следуют перенаправлениям", async () => {
      const redirects: Array<RequestInit["redirect"]> = [];
      const { fetch } = scriptedFetch([...c.preamble, c.textScript("ok")]);
      const provider = c.make(async (url, init) => {
        redirects.push(init.redirect);
        return fetch(url, init);
      }, ONE_TRY);
      await collect(provider.stream(req()));
      expect(redirects).toEqual(Array(c.preamble.length + 1).fill("manual"));
    });

    test("a tool call normalises identically and its history converts back", async () => {
      const { fetch } = scriptedFetch([...c.preamble, c.toolScript()]);
      const p = c.make(fetch, ONE_TRY);
      const acc = new StreamAccumulator(p.name);
      const history: Message[] = [userMessage("list files")];
      for (const e of await collect(p.stream(req({ messages: history, tools: [LS_TOOL] }))))
        acc.feed(e);
      const msg = acc.message();
      const calls = msg.content.filter((b) => b.type === "tool_call");
      expect(calls.map((b) => (b.type === "tool_call" ? [b.name, b.args] : null))).toEqual([
        ["ls", { path: "." }],
      ]);
      expect(acc.stopReason).toBe("tool_use");
      const call = calls[0];
      if (call?.type !== "tool_call") throw new Error("no call");
      const follow = [
        ...history,
        msg,
        toolResultsMessage([
          {
            type: "tool_result",
            call_id: call.id,
            name: "ls",
            is_error: false,
            content: [{ type: "text", text: "a.py" }],
          },
        ]),
      ];
      expect(JSON.stringify(p.buildPayload(req({ messages: follow, tools: [LS_TOOL] })))).toContain(
        "a.py",
      );
    });

    test("plain text answer ends with stop end", async () => {
      const { fetch } = scriptedFetch([...c.preamble, c.textScript("Привет")]);
      const p = c.make(fetch, ONE_TRY);
      const acc = new StreamAccumulator(p.name);
      for (const e of await collect(p.stream(req()))) acc.feed(e);
      expect(acc.message().content).toEqual([{ type: "text", text: "Привет" }]);
      expect(acc.stopReason).toBe("end");
    });

    test("a foreign provider's reasoning is never sent", () => {
      const p = c.make(scriptedFetch([]).fetch, ONE_TRY);
      const body = p.buildPayload(
        req({
          messages: [
            userMessage("q"),
            assistantMessage([
              {
                type: "thinking",
                text: "SECRET-REASONING",
                signature: "SIG-FOREIGN",
                provider: "someone_else",
              },
              { type: "text", text: "answer" },
              { type: "tool_call", id: "call_pair_1", name: "ls", args: { path: "." }, extra: {} },
            ]),
            toolResultsMessage([
              {
                type: "tool_result",
                call_id: "call_pair_1",
                name: "ls",
                is_error: false,
                content: [{ type: "text", text: "TOOL-RESULT-TEXT" }],
              },
            ]),
            userMessage("again"),
          ],
          tools: [LS_TOOL],
        }),
      );
      const json = JSON.stringify(body);
      expect(json).not.toContain("SECRET-REASONING");
      expect(json).not.toContain("SIG-FOREIGN");
      expect(json).toContain("answer");
      // вызов не пропал вместе с чужим reasoning: пара вызов/результат сохранена
      expect(json).toContain("TOOL-RESULT-TEXT");
      expect(json).toContain('"ls"');
      // Google и GigaChat связывают вызов и результат по имени и порядку, id в проводе нет
      if (c.name === "google") {
        expect(json).toContain('"functionCall":{"name":"ls"');
        expect(json).toContain('"functionResponse":{"name":"ls"');
      } else if (c.name === "gigachat") expect(json).toContain('"function_call":{"name":"ls"');
      else expect(json).toContain("call_pair_1");
    });

    test("a truncated stream is retried before output", async () => {
      const { fetch } = scriptedFetch([...c.preamble, c.cutScript(""), c.textScript("ok")]);
      // пустой фрагмент текста не считается выводом у адаптеров, пропускающих пустые дельты;
      // для остальных первая попытка уже дала событие — тогда ожидаем ошибку ниже
      const p = c.make(fetch, TWO_TRIES);
      const result = await collect(p.stream(req())).catch((e: unknown) => e);
      if (result instanceof ProviderError) expect(result.message).toContain("stream ended");
      else expect(result).toContainEqual({ type: "text_delta", text: "ok" });
    });

    test("a stream cut before any event is retried", async () => {
      const { fetch, requests } = scriptedFetch([
        ...c.preamble,
        sseResponse([]),
        c.textScript("ok"),
      ]);
      const p = c.make(fetch, TWO_TRIES);
      const events = await collect(p.stream(req()));
      expect(events).toContainEqual({ type: "text_delta", text: "ok" });
      expect(requests.length).toBeGreaterThanOrEqual(2);
    });

    test("a truncated stream after text is a server error, not a silent end", async () => {
      const { fetch } = scriptedFetch([...c.preamble, c.cutScript("half")]);
      const p = c.make(fetch, TWO_TRIES);
      const err = await collect(p.stream(req())).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).kind).toBe("server");
    });

    test("HTTP errors are classified", async () => {
      for (const [status, kind] of [
        [401, "auth"],
        [429, "rate_limit"],
        [400, "bad_request"],
        [500, "server"],
      ] as const) {
        const body = { error: { message: "x" } };
        const script = c.errorScript?.(status, body) ?? [...c.preamble, jsonResponse(status, body)];
        const { fetch } = scriptedFetch(script);
        const p = c.make(fetch, ONE_TRY);
        const err = (await collect(p.stream(req())).catch((e: unknown) => e)) as ProviderError;
        expect(err.kind).toBe(kind);
      }
    });

    test("context overflow is context_length", async () => {
      const { fetch } = scriptedFetch([
        ...c.preamble,
        jsonResponse(400, { error: { message: "prompt is too long: 300000 tokens" } }),
      ]);
      const p = c.make(fetch, ONE_TRY);
      expect(
        ((await collect(p.stream(req())).catch((e: unknown) => e)) as ProviderError).kind,
      ).toBe("context_length");
    });

    test("non-JSON data in the stream is a server ProviderError", async () => {
      const { fetch } = scriptedFetch([...c.preamble, sseResponse(["{not json"])]);
      const p = c.make(fetch, ONE_TRY);
      const err = await collect(p.stream(req())).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).message).toContain("malformed stream event");
    });

    test("an aborted turn stops without a ProviderError", async () => {
      const ctl = new AbortController();
      ctl.abort();
      const fetch: FetchLike = async (_url, init) => {
        init.signal?.throwIfAborted();
        return new Response("");
      };
      const p = c.make(fetch, ONE_TRY);
      const err = await collect(p.stream(req({ signal: ctl.signal }))).catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(ProviderError);
    });
  });
}
