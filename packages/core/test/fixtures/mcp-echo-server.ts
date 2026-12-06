/**
 * Маленький MCP-сервер для тестов (stdio, JSON-RPC построчно) — порт Python
 * `tests/mcp_echo_server.py` без SDK. Инструменты — `mcp-tools.ts`.
 *
 * Аргументы: `--no-initialize` — не отвечать на `initialize` (проверка таймаута подключения).
 * `--pid-file=<путь>` или переменная `MCP_PID_FILE` — записать туда свой pid.
 */
import { writeFileSync } from "node:fs";
import { handleRpc, type Json, type RpcSession } from "./mcp-tools.ts";

const NO_INIT = process.argv.includes("--no-initialize");
const PID_ARG = process.argv.find((a) => a.startsWith("--pid-file="))?.slice("--pid-file=".length);
const PID_FILE = PID_ARG || process.env.MCP_PID_FILE;
if (PID_FILE) writeFileSync(PID_FILE, String(process.pid));

const session: RpcSession = {};

async function handle(msg: Json): Promise<void> {
  const out = await handleRpc(msg, { noInitialize: NO_INIT, session });
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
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
