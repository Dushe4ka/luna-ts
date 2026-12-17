import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient, ServerError } from "@luna/client";

// Тестовые серверы живут на 127.0.0.1: `fetch` Bun иначе отправил бы их через `HTTP_PROXY`.
const savedNoProxy = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
beforeAll(() => {
  const value = [process.env.NO_PROXY, "127.0.0.1"].filter(Boolean).join(",");
  process.env.NO_PROXY = value;
  process.env.no_proxy = value;
});
afterAll(() => {
  for (const [name, value] of Object.entries(savedNoProxy)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

interface Call {
  method: string;
  path: string;
  params: Record<string, string>;
  body: unknown;
  auth: string | null;
}

type Handler = (request: Request, body: unknown) => Response | Promise<Response>;

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const clients: LunaClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.stop(true);
});

function serve(handler: Handler, calls: Call[] = []): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const raw = await request.text();
      const body: unknown = raw ? JSON.parse(raw) : null;
      calls.push({
        method: request.method,
        path: url.pathname,
        params: Object.fromEntries(url.searchParams),
        body,
        auth: request.headers.get("authorization"),
      });
      return handler(request, body);
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

function client(baseUrl: string, fetchImpl?: typeof fetch): LunaClient {
  const made = new LunaClient(
    fetchImpl ? { baseUrl, token: "tok", fetch: fetchImpl } : { baseUrl, token: "tok" },
  );
  clients.push(made);
  return made;
}

const sse = (...events: unknown[]): string =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const eventStream = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { "content-type": "text/event-stream" } });

/** Обработчик `Server` из test_client.py. */
const pythonServer: Handler = (request, body) => {
  const path = new URL(request.url).pathname;
  if (path === "/sessions" && request.method === "POST") return Response.json({ id: "s1" });
  if (path === "/sessions") return Response.json({ sessions: [{ id: "s1", title: "t" }] });
  if (path === "/sessions/s1/messages" && request.method === "POST") {
    return eventStream(
      sse(
        { event: "text_delta", text: "hi" },
        { event: "turn_done", usage: {}, cost: null, stop_reason: "end" },
      ),
    );
  }
  if (path === "/sessions/s1/approve") return Response.json({ ok: true });
  if (path === "/sessions/s1/cancel") return Response.json({ cancelled: true });
  if (path === "/sessions/s9/messages") {
    return Response.json({ error: "no session s9" }, { status: 404 });
  }
  if (path === "/credentials") {
    const provider = (body as { provider: string }).provider;
    if (provider === "nope") return Response.json({ error: "unknown_provider" }, { status: 400 });
    return Response.json({ ok: true, provider });
  }
  if (path === "/agents") {
    return Response.json({ runs: [{ session_id: "s1", status: "running" }], tasks: [] });
  }
  return Response.json({ error: "unexpected" }, { status: 500 });
};

function pair(): { calls: Call[]; luna: LunaClient } {
  const calls: Call[] = [];
  return { calls, luna: client(serve(pythonServer, calls)) };
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of it) out.push(item);
  return out;
}

async function caught(promise: Promise<unknown>): Promise<ServerError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ServerError);
  return err as ServerError;
}

describe("ported from test_client.py", () => {
  test("session calls and auth", async () => {
    const { calls, luna } = pair();
    expect(await luna.createSession("/w")).toBe("s1");
    expect((await luna.listSessions("/w"))[0]?.id).toBe("s1");
    const [first, second] = calls;
    expect([first?.path, first?.params, first?.body, first?.auth]).toEqual([
      "/sessions",
      {},
      { workdir: "/w" },
      "Bearer tok",
    ]);
    expect(second?.params).toEqual({ workdir: "/w" });
  });

  test("createSession passes the new session's provider, model and yolo", async () => {
    const { calls, luna } = pair();
    await luna.createSession("/w", { provider: "anthropic", model: "m1", yolo: true });
    await luna.createSession("/w", { model: "m2" });
    await luna.createSession("/w", {});
    expect(calls.map((c) => c.body)).toEqual([
      { workdir: "/w", provider: "anthropic", model: "m1", yolo: true },
      { workdir: "/w", model: "m2" },
      { workdir: "/w" },
    ]);
  });

  test("createSession passes access and the full-access confirmation", async () => {
    const { calls, luna } = pair();
    await luna.createSession("/w", { access: "edits" });
    await luna.createSession("/w", { access: "full", confirmFull: true });
    expect(calls.map((c) => c.body)).toEqual([
      { workdir: "/w", access: "edits" },
      { workdir: "/w", access: "full", confirm_full: true },
    ]);
  });

  test("send streams events and images", async () => {
    const { calls, luna } = pair();
    const events = await collect(
      luna.send("s1", "look", {
        workdir: "/w",
        images: [{ media_type: "image/png", data: "AAA" }],
      }),
    );
    expect(events.map((e) => e.event)).toEqual(["text_delta", "turn_done"]);
    expect(calls.at(-1)?.body).toEqual({
      content: "look",
      workdir: "/w",
      images: [{ media_type: "image/png", data: "AAA" }],
    });
  });

  test("decide, cancel, agents", async () => {
    const { calls, luna } = pair();
    await luna.decide("s1", "c1", { type: "edit", args: { command: "ls" } });
    expect(calls.at(-1)?.body).toEqual({
      call_id: "c1",
      decision: { type: "edit", args: { command: "ls" } },
    });
    expect(await luna.cancel("s1")).toBe(true);
    const agents = await luna.agents();
    expect((agents.runs as Array<{ status: string }>)[0]?.status).toBe("running");
  });

  test("errors are readable", async () => {
    const { luna } = pair();
    const err = await caught(collect(luna.send("s9", "x", { workdir: "/w" })));
    expect(err.message).toContain("no session s9");
    expect(err.status).toBe(404);
  });

  test.each(["data: not json", "data: [1, 2]"])(
    "a bad SSE data line is a server error: %s",
    async (line) => {
      const luna = client(serve(() => eventStream(`${line}\n\n`)));
      const err = await caught(collect(luna.send("s1", "hi", { workdir: "/w" })));
      expect(err.message).toContain("malformed");
    },
  );

  test("a non-JSON answer is a server error", async () => {
    const luna = client(serve(() => new Response("<html>proxy</html>")));
    const err = await caught(luna.health());
    expect(err.message).toContain("malformed");
  });

  const missing: Array<[string, (c: LunaClient) => Promise<unknown>, unknown]> = [
    ["listSessions", (c) => c.listSessions("/w"), { nope: 1 }],
    ["createSession", (c) => c.createSession("/w"), {}],
    ["history", (c) => c.history("s1", "/w"), {}],
    ["cancel", (c) => c.cancel("s1"), {}],
    ["commands", (c) => c.commands("/w"), {}],
  ];
  test.each(missing)("an answer missing its key is a server error: %s", async (_, call, body) => {
    const luna = client(serve(() => Response.json(body)));
    const err = await caught(call(luna));
    expect(err.message).toContain("malformed");
  });

  test("a command result is checked against the protocol schema", async () => {
    const good = {
      text: "",
      notices: [{ level: "info" as const, text: "plan mode: on" }],
      choice: null,
      confirm: null,
      prompt: null,
      effects: { plan: true },
    };
    const ok = client(serve(() => Response.json(good)));
    expect(await ok.runCommand("s1", "/plan on", "/w")).toEqual(good);
    const bad = client(serve(() => Response.json({ ...good, notices: [{ level: "loud" }] })));
    const err = await caught(bad.runCommand("s1", "/plan on", "/w"));
    expect(err.message).toContain("malformed command result");
  });

  test("a commands list is checked against the protocol schema", async () => {
    const listed = [{ name: "/plan", help: "toggle", kind: "mutate" }];
    const ok = client(serve(() => Response.json({ commands: listed })));
    expect(await ok.commands("/w")).toEqual(listed);
    const bad = client(serve(() => Response.json({ commands: [{ name: 1 }] })));
    expect((await caught(bad.commands("/w"))).message).toContain("malformed");
  });

  test("setKey posts the key in the body only", async () => {
    const { calls, luna } = pair();
    expect(await luna.setKey("anthropic", "sk-x", "/w")).toEqual({
      ok: true,
      provider: "anthropic",
    });
    const last = calls.at(-1);
    expect([last?.method, last?.path, last?.params, last?.auth]).toEqual([
      "POST",
      "/credentials",
      {},
      "Bearer tok",
    ]);
    expect(last?.body).toEqual({ provider: "anthropic", key: "sk-x", workdir: "/w" });
  });

  test("setKey error is a server error without the key", async () => {
    const { luna } = pair();
    const err = await caught(luna.setKey("nope", "sk-x", "/w"));
    expect(err.status).toBe(400);
    expect(err.message).toContain("unknown_provider");
    expect(err.message).not.toContain("sk-x");
  });
});

describe("errors", () => {
  test("Python wording: HTTP status and the server's message; a code-like message is the code", async () => {
    const luna = client(serve(() => Response.json({ error: "bad_request" }, { status: 400 })));
    const err = await caught(luna.health());
    expect(err.message).toBe("HTTP 400: bad_request");
    expect([err.status, err.code]).toEqual([400, "bad_request"]);
    const prose = await caught(client(serve(pythonServer)).history("s9", "/w"));
    expect(prose.code).toBeUndefined();
  });

  test("a non-JSON error body is shown as text", async () => {
    const luna = client(serve(() => new Response("bad gateway", { status: 502 })));
    const err = await caught(luna.health());
    expect(err.message).toBe("HTTP 502: bad gateway");
    expect(err.status).toBe(502);
  });

  test("malformed answers quote the body like Python repr", async () => {
    const luna = client(serve(() => new Response("it's <html>")));
    const err = await caught(luna.health());
    expect(err.message).toBe(`malformed answer from the Luna server: "it's <html>"`);
    const json = await caught(client(serve(() => Response.json({}))).createSession("/w"));
    expect(json.message).toBe("malformed answer from the Luna server: no 'id'");
  });

  test("an unreachable server is a ServerError without a status", async () => {
    const base = serve(() => Response.json({}));
    await servers.pop()?.stop(true);
    const luna = client(base);
    const err = await caught(luna.health());
    expect(err.message).toStartWith("cannot reach the Luna server: ");
    expect(err.status).toBeUndefined();
    const stream = await caught(collect(luna.send("s1", "x", { workdir: "/w" })));
    expect(stream.message).toStartWith("connection to the Luna server dropped: ");
    expect(stream.status).toBeUndefined();
  });

  test("a known event with a broken shape is a malformed event", async () => {
    const luna = client(serve(() => eventStream(sse({ event: "text_delta", text: 5 }))));
    const err = await caught(collect(luna.send("s1", "x", { workdir: "/w" })));
    expect(err.message).toStartWith("malformed event from the Luna server: ");
  });

  test("a closed client refuses new calls", async () => {
    const luna = client(serve(pythonServer));
    await luna.close();
    const err = await caught(luna.health());
    expect(err.message).toBe("the Luna client is closed");
  });
});

describe("streams", () => {
  test("events are parsed across chunk boundaries, even inside a UTF-8 character", async () => {
    const bytes = new TextEncoder().encode(
      sse({ event: "text_delta", text: "привет" }, { event: "text_delta", text: "мир" }),
    );
    const luna = client(
      serve(() => {
        let at = 0;
        return eventStream(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (at >= bytes.length) return controller.close();
              controller.enqueue(bytes.slice(at, at + 3));
              at += 3;
              await Bun.sleep(1);
            },
          }),
        );
      }),
    );
    const events = await collect(luna.send("s1", "x", { workdir: "/w" }));
    expect(events).toEqual([
      { event: "text_delta", text: "привет" },
      { event: "text_delta", text: "мир" },
    ]);
  });

  test("a body cut mid-frame is a malformed event, not a clean end", async () => {
    const luna = client(
      serve(() =>
        eventStream(`${sse({ event: "text_delta", text: "a" })}data: {"event":"turn_done","us`),
      ),
    );
    const seen: string[] = [];
    const err = await caught(
      (async () => {
        for await (const event of luna.send("s1", "x", { workdir: "/w" })) seen.push(event.event);
      })(),
    );
    expect(err.message).toStartWith("malformed event from the Luna server: ");
    expect(seen).toEqual(["text_delta"]);
  });

  test("a complete final event without a trailing newline is yielded", async () => {
    const luna = client(serve(() => eventStream('data: {"event":"cancelled"}')));
    expect(await collect(luna.send("s1", "x", { workdir: "/w" }))).toEqual([
      { event: "cancelled" },
    ]);
  });

  test("unknown events are skipped", async () => {
    const luna = client(
      serve(() =>
        eventStream(`${sse({ event: "from_the_future", x: 1 }, { event: "cancelled" })}: ping\n\n`),
      ),
    );
    expect(await collect(luna.send("s1", "x", { workdir: "/w" }))).toEqual([
      { event: "cancelled" },
    ]);
  });

  test("send passes reload_after only when asked", async () => {
    const calls: Call[] = [];
    const luna = client(serve(() => eventStream(sse({ event: "cancelled" })), calls));
    await collect(luna.send("s1", "x", { workdir: "/w", reloadAfter: true }));
    await collect(luna.send("s1", "x", { workdir: "/w", images: [] }));
    expect(calls.map((c) => c.body)).toEqual([
      { content: "x", workdir: "/w", reload_after: true },
      { content: "x", workdir: "/w" },
    ]);
  });

  test("attach asks for events after an index and keeps each event's index", async () => {
    const calls: Call[] = [];
    const luna = client(
      serve(
        () =>
          eventStream(
            sse(
              { event: "text_delta", text: "a", index: 3 },
              { event: "notice", level: "info", text: "out of turn" },
            ),
          ),
        calls,
      ),
    );
    const events = await collect(luna.attach("s1", { after: 2 }));
    expect(events).toEqual([
      { event: "text_delta", text: "a", index: 3 },
      { event: "notice", level: "info", text: "out of turn" },
    ]);
    await collect(luna.attach("s1"));
    expect(calls.map((c) => [c.method, c.path, c.params])).toEqual([
      ["GET", "/sessions/s1/events", { after: "2" }],
      ["GET", "/sessions/s1/events", { after: "-1" }],
    ]);
  });

  /** Поток, который отдаёт одно событие и дальше молчит; `cancelled` — когда клиент его закрыл. */
  function hangingStream(): { handler: Handler; cancelled: Promise<void> } {
    let resolve = () => {};
    const cancelled = new Promise<void>((r) => {
      resolve = r;
    });
    const handler: Handler = () =>
      eventStream(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse({ event: "text_delta", text: "a" })));
          },
          cancel() {
            resolve();
          },
        }),
      );
    return { handler, cancelled };
  }

  const within = (promise: Promise<void>, ms = 2000) =>
    Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

  test("breaking out early closes the response body", async () => {
    const { handler, cancelled } = hangingStream();
    const luna = client(serve(handler));
    for await (const event of luna.send("s1", "x", { workdir: "/w" })) {
      expect(event.event).toBe("text_delta");
      break;
    }
    expect(await within(cancelled)).toBe(true);
  });

  test("abort ends the stream quietly and closes the body", async () => {
    const { handler, cancelled } = hangingStream();
    const luna = client(serve(handler));
    const controller = new AbortController();
    const seen: string[] = [];
    for await (const event of luna.attach("s1", { signal: controller.signal })) {
      seen.push(event.event);
      setTimeout(() => controller.abort(), 10);
    }
    expect(seen).toEqual(["text_delta"]);
    expect(await within(cancelled)).toBe(true);
  });

  test("an already aborted signal yields nothing", async () => {
    const calls: Call[] = [];
    const luna = client(serve(pythonServer, calls));
    const signal = AbortSignal.abort();
    expect(await collect(luna.send("s1", "x", { workdir: "/w", signal }))).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("send and attach have no header or idle timeout: a slow turn start never aborts", async () => {
    // таймаут до заголовков бросил бы поток, пока сервер готовит ход, а ход шёл бы дальше
    // без клиента (Python `connect=10` ограничивает только TCP-соединение)
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      delays.push(ms ?? 0);
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    const signals: AbortSignal[] = [];
    const fake = async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return eventStream(sse({ event: "text_delta", text: "a" }));
    };
    try {
      const luna = client("http://127.0.0.1:9", fake as typeof fetch);
      expect(await collect(luna.send("s1", "x", { workdir: "/w" }))).toHaveLength(1);
      expect(await collect(luna.attach("s1"))).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    expect(delays).toEqual([]);
    expect(signals.length).toBe(2);
    expect(signals.every((s) => !s.aborted)).toBe(true);
  });

  test("close ends an open stream", async () => {
    const { handler, cancelled } = hangingStream();
    const luna = client(serve(handler));
    const seen: string[] = [];
    for await (const event of luna.send("s1", "x", { workdir: "/w" })) {
      seen.push(event.event);
      setTimeout(() => void luna.close(), 10);
    }
    expect(seen).toEqual(["text_delta"]);
    expect(await within(cancelled)).toBe(true);
  });
});

test("an injected fetch carries every request", async () => {
  const seen: Array<[string, string]> = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push([String(input), new Headers(init?.headers).get("authorization") ?? ""]);
    return Response.json({ ok: true, version: "x", protocol: 1 });
  }) as typeof fetch;
  const luna = client("http://luna.test/", fake);
  expect(await luna.health()).toEqual({ ok: true, version: "x", protocol: 1 });
  expect(seen).toEqual([["http://luna.test/health", "Bearer tok"]]);
});

describe("portability guard", () => {
  const repo = join(import.meta.dir, "../../..");
  // Клиент и то, что он тянет из `@luna/protocol`, должны работать в браузере и React Native.
  const FORBIDDEN =
    /(?:from|import\s*\(|require\s*\()\s*["'](?:node:[^"']*|bun(?::[^"']*)?|@luna\/core[^"']*|fs|path|os|child_process|http|https|net|crypto|stream|url|util)["']|\bBun\s*[.[]|\bprocess\s*\.\s*(?:env|argv|cwd|platform)\b|\bBuffer\s*\./;

  test("client and protocol sources use only web-standard APIs", () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const file of new Bun.Glob("packages/{client,protocol}/src/**/*.{ts,tsx}").scanSync({
      cwd: repo,
    })) {
      scanned++;
      if (FORBIDDEN.test(readFileSync(join(repo, file), "utf8"))) offenders.push(file);
    }
    expect(scanned).toBeGreaterThan(3);
    expect(offenders).toEqual([]);
  });

  test("the guard regex catches server-only imports and ignores web code", () => {
    const bad = [
      'import { readFileSync } from "node:fs";',
      'import { join } from "path";',
      'import { Agent } from "@luna/core";',
      'const m = await import("bun");',
      'import { test } from "bun:test";',
      "const s = Bun.file('x');",
      "const home = process.env.HOME;",
      "Buffer.from('x');",
    ];
    for (const code of bad) expect(FORBIDDEN.test(code)).toBe(true);
    const good = [
      'import { parseEvent } from "@luna/protocol";',
      'import { z } from "zod";',
      "const reader = body.getReader();",
      "const text = new TextDecoder().decode(bytes);",
      "await fetch(url, { signal });",
    ];
    for (const code of good) expect(FORBIDDEN.test(code)).toBe(false);
  });
});

test("extensions: id сессии, проверка команд и фильтрация лишних полей ответа", async () => {
  const calls: Call[] = [];
  const item = {
    name: "docs",
    kind: "mcp",
    scope: "project",
    enabled: true,
    shadowed: false,
  } as const;
  const api = client(
    serve(
      () => Response.json({ items: [{ ...item, env: { KEY: "private" } }], offline: false }),
      calls,
    ),
  );
  expect(await api.extensions("a/b")).toEqual({ items: [item], offline: false });
  const change = {
    action: "connect",
    scope: "user",
    mode: "command",
    name: "local",
    value: "local-server",
  } as const;
  await api.changeExtension("a/b", change);
  await expect(api.changeExtension("a/b", { ...change, value: "  " })).rejects.toThrow();
  expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
    ["GET", "/sessions/a%2Fb/extensions", null],
    ["POST", "/sessions/a%2Fb/extensions", change],
  ]);
});

test("agentActivity, stopAgent: адресная отмена и валидация снимка", async () => {
  const calls: Call[] = [];
  const data = { runs: [], maxParallel: 4 };
  const api = client(serve(() => Response.json(data), calls));
  expect(await api.agentActivity("a/b")).toEqual(data);
  expect(await api.stopAgent("a/b", "c/d")).toEqual(data);
  expect(calls.map((c) => [c.method, c.path])).toEqual([
    ["GET", "/sessions/a%2Fb/agents"],
    ["POST", "/sessions/a%2Fb/agents/c%2Fd/stop"],
  ]);
  await expect(
    client(serve(() => Response.json({ runs: [{}] }))).agentActivity("a"),
  ).rejects.toThrow();
});

test("изолированная сессия и ревью используют текущий снимок, без передачи рабочего пути в review", async () => {
  const calls: Call[] = [];
  const session = { id: "a/b", workdir: "/isolated", projectRoot: "/project" };
  const snapshot = {
    branch: "topic",
    isolated: true,
    files: [],
    revision: "hash",
    canPr: false,
    commits: 0,
    truncated: false,
  };
  const api = client(
    serve(
      (req) => Response.json(new URL(req.url).pathname === "/sessions" ? session : snapshot),
      calls,
    ),
  );
  expect(await api.createIsolatedSession("/project")).toEqual(session);
  expect(await api.review(session.id)).toEqual(snapshot);
  const input = {
    action: "commit",
    paths: ["one.ts"],
    message: "First",
    revision: "hash",
  } as const;
  await api.reviewAction(session.id, { ...input, paths: [...input.paths] });
  await expect(api.reviewAction(session.id, { ...input, paths: [] })).rejects.toThrow();
  expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
    ["POST", "/sessions", { isolated: true, workdir: "/project" }],
    ["GET", "/sessions/a%2Fb/review", null],
    ["POST", "/sessions/a%2Fb/review", input],
  ]);
});

test("review передаёт параметры режима, сохраняя нулевое смещение и метаданные", async () => {
  const calls: Call[] = [];
  const oid = "ab".repeat(32);
  const page = {
    branch: "main",
    isolated: false,
    files: [],
    revision: "rev",
    canPr: false,
    commits: 1,
    truncated: false,
    history: [{ oid, subject: "first", author: "Alice", time: 1700000000 }],
    nextOffset: 30,
    historyHead: oid,
    base: "",
    initialDirty: true,
  };
  const api = client(serve(() => Response.json(page), calls));
  await api.review("a/b");
  await api.review("a/b", { view: "task" });
  expect(await api.review("a/b", { view: "history" })).toEqual(page);
  await api.review("a/b", { view: "history", offset: page.nextOffset });
  await api.review("a/b", { view: "commit", oid });
  await expect(api.review("a/b", { view: "history", offset: -1 })).rejects.toThrow();
  await expect(api.review("a/b", { view: "commit", oid: "HEAD" })).rejects.toThrow();
  const extra = { view: "task", oid } as const;
  await expect(api.review("a/b", extra)).rejects.toThrow();
  expect(calls.map((c) => c.params)).toEqual([
    {},
    { view: "task" },
    { view: "history", offset: "0" },
    { view: "history", offset: "30" },
    { view: "commit", oid },
  ]);
  for (const call of calls)
    expect([call.method, call.path, call.body]).toEqual(["GET", "/sessions/a%2Fb/review", null]);
});

test("review сохраняет коды ошибок просмотра", async () => {
  for (const error of ["review_base_missing", "review_diverged", "invalid_commit"]) {
    const api = client(serve(() => Response.json({ error }, { status: 409 })));
    expect((await caught(api.review("s", { view: "task" }))).code).toBe(error);
  }
});

test("agentChat и sendAgentMessage адресуют запуск и проверяют публичные роли", async () => {
  const calls: Call[] = [];
  const data = { messages: [{ role: "task" as const, text: "проверка" }], canSend: true };
  const api = client(serve(() => Response.json(data), calls));
  expect(await api.agentChat("a/b", "x/y")).toEqual(data);
  expect(await api.sendAgentMessage("a/b", "x/y", "ещё")).toEqual(data);
  expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
    ["GET", "/sessions/a%2Fb/agents/x%2Fy/chat", null],
    ["POST", "/sessions/a%2Fb/agents/x%2Fy/chat", { text: "ещё" }],
  ]);
  const invalid = client(
    serve(() => Response.json({ messages: [{ role: "thinking", text: "..." }], canSend: true })),
  );
  await expect(invalid.agentChat("a", "x")).rejects.toThrow();
  await expect(invalid.sendAgentMessage("a", "x", "text")).rejects.toThrow();
});
