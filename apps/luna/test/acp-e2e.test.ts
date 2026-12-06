/**
 * `luna acp` настоящим подпроцессом поверх stdio (перенос `test_acp_stdio_end_to_end` из
 * `PY/packages/luna-core/tests/test_acp.py`). Провайдер — пользовательский
 * OpenAI-совместимый на локальной заглушке `Bun.serve`: сеть не нужна.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientConnection,
  client,
  ndJsonStream,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { type AbsPath, ProjectIndex } from "@luna/core";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
/** Текст ответа заглушки провайдера. */
const REPLY = "Привет из заглушки";
/** Сервер MCP с несуществующей командой: сборка агента предупреждает, а не падает. */
const BROKEN_MCP = "luna-acp-e2e-no-such-binary";

let tmp: string;
let project: string;
let env: Record<string, string>;
let stub: ReturnType<typeof Bun.serve>;
let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null;
let conn: ClientConnection | null;

/** Один текстовый SSE-ответ Chat Completions. */
function sseReply(): Response {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content: REPLY }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  const body = [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join(
    "",
  );
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "acp-e2e-")));
  project = join(tmp, "проект");
  mkdirSync(project);
  stub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => sseReply() });
  const home = join(tmp, "home");
  env = {
    ...(process.env as Record<string, string>),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(tmp, "appdata"),
    XDG_CONFIG_HOME: join(tmp, "config"),
    XDG_STATE_HOME: join(tmp, "state"),
    LUNA_DB: join(tmp, "luna.db"),
  };
  const configDir = join(env.XDG_CONFIG_HOME as string, "luna");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.toml"),
    '[model]\nprovider = "stub"\nname = "stub-model"\n\n' +
      `[provider.custom.stub]\nbase_url = "http://127.0.0.1:${stub.port}/v1"\n`,
  );
  const index = new ProjectIndex(env.LUNA_DB as string);
  try {
    index.trust(project as AbsPath);
  } finally {
    index.close();
  }
  proc = null;
  conn = null;
});

afterEach(async () => {
  conn?.close();
  if (proc !== null) {
    proc.kill();
    await proc.exited;
  }
  stub.stop(true);
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Запустить `luna acp` в папке проекта (cwd — не корень репозитория: без его bunfig). */
function spawnAcp(): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  proc = Bun.spawn([process.execPath, "--no-env-file", CLI, "acp"], {
    cwd: project,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  return proc;
}

/** Код выхода не позже `ms`; иначе — `null`. */
async function exitWithin(p: Bun.Subprocess, ms: number): Promise<number | null> {
  return Promise.race([p.exited, Bun.sleep(ms).then(() => null)]);
}

test("initialize → session/new → session/prompt; stdout carries only JSON lines", async () => {
  // Review Focus 1: сборка агента шлёт предупреждение (MCP-сервер не запустился)
  mkdirSync(join(project, ".luna"));
  writeFileSync(
    join(project, ".luna", "mcp.json"),
    JSON.stringify({ mcpServers: { broken: { command: BROKEN_MCP } } }),
  );
  const p = spawnAcp();
  const [forClient, forCheck] = p.stdout.tee();
  const rawOut = new Response(forCheck).text();
  const rawErr = new Response(p.stderr).text();
  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      p.stdin.write(chunk);
      p.stdin.flush();
    },
    close() {
      p.stdin.end();
    },
  });
  const updates: SessionUpdate[] = [];
  conn = client()
    .onNotification("session/update", (ctx) => {
      updates.push(ctx.params.update);
    })
    .onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }))
    .connect(ndJsonStream(output, forClient));

  const init = await conn.agent.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
  });
  expect(init.agentInfo?.name).toBe("luna");
  const { sessionId } = await conn.agent.request("session/new", {
    cwd: project,
    mcpServers: [],
  });
  const res = await conn.agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "привет" }],
  });
  expect(res.stopReason).toBe("end_turn");
  const said = updates
    .filter((u) => u.sessionUpdate === "agent_message_chunk")
    .map((u) =>
      u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? u.content.text : "",
    )
    .join("");
  expect(said).toContain(REPLY);

  // редактор ушёл: EOF на stdin — процесс выходит сам, с кодом 0
  p.stdin.end();
  expect(await exitWithin(p, 10_000)).toBe(0);
  const lines = (await rawOut).split("\n").filter((line) => line.trim() !== "");
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  expect(await rawErr).toContain("MCP server 'broken' did not start");
}, 60_000);

test("an empty stdin closes the connection at once: exit 0", async () => {
  const p = spawnAcp();
  p.stdin.end();
  expect(await exitWithin(p, 10_000)).toBe(0);
  expect(await new Response(p.stdout).text()).toBe("");
}, 30_000);

/** Клиент поверх stdio подпроцесса (без проверки сырого stdout). */
function connectTo(p: Bun.Subprocess<"pipe", "pipe", "pipe">): ClientConnection {
  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      p.stdin.write(chunk);
      p.stdin.flush();
    },
  });
  conn = client().connect(ndJsonStream(output, p.stdout));
  return conn;
}

// посылать POSIX-сигналы подпроцессу на Windows нельзя
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const) {
  test.skipIf(process.platform === "win32")(
    `${signal} after initialize: exit ${code}`,
    async () => {
      const p = spawnAcp();
      const c = connectTo(p);
      await c.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      p.kill(signal);
      expect(await exitWithin(p, 10_000)).toBe(code);
      // вышел сам из обработчика (через `finally`), а не убит сигналом: `exited` Bun дал бы
      // тот же код 128 + n и для убитого процесса
      expect(p.signalCode).toBeNull();
      expect(p.exitCode).toBe(code);
    },
    30_000,
  );
}
