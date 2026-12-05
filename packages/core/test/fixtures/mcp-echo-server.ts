/**
 * Маленький MCP-сервер для тестов (stdio, JSON-RPC построчно) — порт Python
 * `tests/mcp_echo_server.py` без SDK.
 *
 * Аргументы: `--no-initialize` — не отвечать на `initialize` (проверка таймаута подключения).
 * Инструменты: `echo`, `image`, `fail` (`isError`), `slow` (спит `seconds`, по умолчанию 60),
 * `readonly_echo` (`readOnlyHint`), `env_var` (значение переменной окружения).
 * `tools/list` отдаётся двумя страницами (`nextCursor`).
 */

const NO_INIT = process.argv.includes("--no-initialize");
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type Json = Record<string, unknown>;

const text = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
const PAGES: Json[][] = [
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
  ],
];

function send(message: Json): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id: unknown, result: Json): void {
  send({ jsonrpc: "2.0", id, result });
}

async function call(name: string, args: Json): Promise<Json> {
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
    default:
      return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
  }
}

async function handle(msg: Json): Promise<void> {
  const { id, method } = msg;
  const params = (msg.params ?? {}) as Json;
  if (id === undefined) return; // уведомление
  switch (method) {
    case "initialize":
      if (NO_INIT) return;
      reply(id, {
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "echo", version: "1.0.0" },
      });
      return;
    case "ping":
      reply(id, {});
      return;
    case "tools/list": {
      const page = params.cursor === "2" ? 1 : 0;
      reply(id, { tools: PAGES[page], ...(page === 0 ? { nextCursor: "2" } : {}) });
      return;
    }
    case "tools/call":
      reply(id, await call(String(params.name), (params.arguments ?? {}) as Json));
      return;
    default:
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

process.stderr.write("echo server: started\n");
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of process.stdin) {
  buffer += decoder.decode(chunk as Uint8Array, { stream: true });
  let nl = buffer.indexOf("\n");
  while (nl !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) void handle(JSON.parse(line) as Json);
    nl = buffer.indexOf("\n");
  }
}

export {};
