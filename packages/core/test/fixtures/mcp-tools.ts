/**
 * Общий набор инструментов тестовых MCP-серверов (stdio `mcp-echo-server.ts` и HTTP/SSE
 * `mcp-http-server.ts`): JSON-RPC без SDK.
 *
 * Инструменты: `echo`, `image`, `fail` (`isError`), `slow` (спит `seconds`, по умолчанию 60),
 * `readonly_echo` (`readOnlyHint`), `env_var` (значение переменной окружения), `structured`
 * (пустой `content` + `structuredContent`), `empty` (совсем пусто), `resource` (элемент не
 * text/image), `rpc_error` (ошибка JSON-RPC с текстом `text`), `whoami` (`clientInfo` из
 * `initialize` как JSON). `tools/list` — двумя страницами.
 */

export type Json = Record<string, unknown>;

export const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const text = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
export const PAGES: Json[][] = [
  [
    { name: "echo", description: "Echo the text back.", inputSchema: text },
    { name: "image", description: "Return a 1x1 PNG.", inputSchema: { type: "object" } },
    {
      name: "fail",
      description: "Always fails.",
      inputSchema: { type: "object", properties: { reason: { type: "string" } } },
    },
  ],
  [
    {
      name: "slow",
      description: "Sleep longer than the call timeout.",
      inputSchema: { type: "object", properties: { seconds: { type: "number" } } },
    },
    {
      name: "readonly_echo",
      description: "Echo, read-only.",
      inputSchema: text,
      annotations: { readOnlyHint: true },
    },
    {
      name: "env_var",
      description: "Return the value of an environment variable, or an empty string.",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    },
    { name: "structured", description: "", inputSchema: { type: "object" } },
    { name: "empty", description: "Nothing at all.", inputSchema: { type: "object" } },
    { name: "resource", description: "A resource item.", inputSchema: { type: "object" } },
    { name: "rpc_error", description: "A JSON-RPC error.", inputSchema: text },
    { name: "whoami", description: "The client's clientInfo.", inputSchema: { type: "object" } },
  ],
];

export async function callTool(name: string, args: Json): Promise<Json> {
  switch (name) {
    case "echo":
    case "readonly_echo":
      return { content: [{ type: "text", text: String(args.text ?? "") }] };
    case "image":
      return { content: [{ type: "image", data: PIXEL, mimeType: "image/png" }] };
    case "fail":
      return { content: [{ type: "text", text: String(args.reason ?? "failed") }], isError: true };
    case "slow":
      await Bun.sleep(Number(args.seconds ?? 60) * 1000);
      return { content: [{ type: "text", text: "woke up" }] };
    case "env_var":
      return { content: [{ type: "text", text: process.env[String(args.name)] ?? "" }] };
    case "structured":
      return { content: [], structuredContent: { answer: 42, word: "мир" } };
    case "empty":
      return { content: [] };
    case "resource":
      return {
        content: [{ type: "resource", resource: { uri: "file:///x.txt", text: "x".repeat(6000) } }],
      };
    default:
      return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
  }
}

/**
 * Ответ на одно сообщение JSON-RPC; `undefined` — отвечать нечего (уведомление, ответ или
 * `initialize` при `noInitialize`).
 */
/** Состояние одного сервера: `clientInfo` последнего `initialize` (для `whoami`). */
export interface RpcSession {
  clientInfo?: unknown;
}

export async function handleRpc(
  msg: Json,
  opts: { noInitialize?: boolean; session?: RpcSession } = {},
) {
  const { id, method } = msg;
  const params = (msg.params ?? {}) as Json;
  if (id === undefined || method === undefined) return undefined;
  const reply = (result: Json): Json => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      if (opts.noInitialize) return undefined;
      if (opts.session) opts.session.clientInfo = params.clientInfo;
      return reply({
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "echo", version: "1.0.0" },
      });
    case "ping":
      return reply({});
    case "tools/list": {
      const page = params.cursor === "2" ? 1 : 0;
      return reply({ tools: PAGES[page], ...(page === 0 ? { nextCursor: "2" } : {}) });
    }
    case "tools/call":
      if (params.name === "rpc_error") {
        const args = (params.arguments ?? {}) as Json;
        return { jsonrpc: "2.0", id, error: { code: -32000, message: String(args.text) } };
      }
      if (params.name === "whoami") {
        const info = JSON.stringify(opts.session?.clientInfo ?? null);
        return reply({ content: [{ type: "text", text: info }] });
      }
      return reply(await callTool(String(params.name), (params.arguments ?? {}) as Json));
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${String(method)}` },
      };
  }
}
