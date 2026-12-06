/**
 * Тестовые MCP-серверы по HTTP на `127.0.0.1:0` (без SDK), инструменты — `mcp-tools.ts`:
 *
 * - `/mcp` — streamable HTTP (POST JSON-RPC → JSON-ответ, уведомления → 202, GET → 405);
 * - `/sse` + `/messages?sessionId=…` — старый SSE-транспорт (`endpoint`, затем `message`);
 * - `redirectTo` — `/mcp` отвечает 302 на этот адрес.
 *
 * `received` — все принятые сообщения JSON-RPC, `headers` — заголовки всех запросов.
 */
import { handleRpc, type Json, type RpcSession } from "./mcp-tools.ts";

export interface McpHttpFixture {
  /** Streamable HTTP. */
  url: string;
  /** SSE. */
  sseUrl: string;
  origin: string;
  received: Json[];
  headers: Headers[];
  stop(): Promise<void>;
}

export interface McpHttpFixtureOptions {
  noInitialize?: boolean;
  /** `/mcp` (POST и GET) — 302 на этот адрес. */
  redirectTo?: string;
}

const encoder = new TextEncoder();

export function startMcpHttpServer(opts: McpHttpFixtureOptions = {}): McpHttpFixture {
  const received: Json[] = [];
  const headers: Headers[] = [];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  let nextSession = 0;

  const session: RpcSession = {};
  const answer = (msg: Json) =>
    handleRpc(msg, { noInitialize: opts.noInitialize ?? false, session });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      headers.push(req.headers);
      const url = new URL(req.url);
      if (url.pathname === "/mcp") {
        if (opts.redirectTo) {
          return new Response(null, { status: 302, headers: { Location: opts.redirectTo } });
        }
        if (req.method === "GET") return new Response(null, { status: 405 });
        if (req.method === "DELETE") return new Response(null, { status: 200 });
        const msg = (await req.json()) as Json;
        received.push(msg);
        const out = await answer(msg);
        if (msg.id === undefined || msg.method === undefined) {
          return new Response(null, { status: 202 });
        }
        if (!out) return new Promise<Response>(() => {}); // `initialize` без ответа
        return Response.json(out);
      }
      if (url.pathname === "/sse" && req.method === "GET") {
        const id = String(++nextSession);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streams.set(id, controller);
            controller.enqueue(
              encoder.encode(`event: endpoint\ndata: /messages?sessionId=${id}\n\n`),
            );
          },
          cancel() {
            streams.delete(id);
          },
        });
        return new Response(stream, {
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        });
      }
      if (url.pathname === "/messages" && req.method === "POST") {
        const controller = streams.get(url.searchParams.get("sessionId") ?? "");
        if (!controller) return new Response("no session", { status: 404 });
        const msg = (await req.json()) as Json;
        received.push(msg);
        void answer(msg).then((out) => {
          if (!out) return;
          try {
            controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(out)}\n\n`));
          } catch {
            // поток уже закрыт
          }
        });
        return new Response(null, { status: 202 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  return {
    url: `${origin}/mcp`,
    sseUrl: `${origin}/sse`,
    origin,
    received,
    headers,
    async stop() {
      for (const controller of streams.values()) {
        try {
          controller.close();
        } catch {
          // уже закрыт
        }
      }
      await server.stop(true);
    },
  };
}

/** Сервер, который только записывает заголовки запросов и отвечает 404. */
export function startHeaderRecorder(): { url: string; headers: Headers[]; stop(): Promise<void> } {
  const headers: Headers[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      headers.push(req.headers);
      return new Response("nothing here", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    headers,
    async stop() {
      await server.stop(true);
    },
  };
}
