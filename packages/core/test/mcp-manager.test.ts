import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerSpec, Tool, ToolContext } from "@luna/core";
import {
  envRedactions,
  LocalSandbox,
  loadMcpConfig,
  McpManager,
  newToolState,
  processAlive,
  runArgv,
  safeFetch,
  toAbsPath,
  Workspace,
} from "@luna/core";
import {
  type McpHttpFixture,
  startHeaderRecorder,
  startMcpHttpServer,
} from "./fixtures/mcp-http-server.ts";
import { PIXEL } from "./fixtures/mcp-tools.ts";

const cwd = toAbsPath(realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-manager-"))));
afterAll(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));

const BUN = process.execPath;
const SERVER = join(import.meta.dir, "fixtures", "mcp-echo-server.ts");

const ctx = (signal = new AbortController().signal): ToolContext => ({
  workspace: new Workspace(cwd),
  signal,
  sessionId: "s",
  callId: "c",
  state: newToolState(),
  sandbox: new LocalSandbox(),
  emit: () => {},
});

const failOnWarn = (text: string) => {
  throw new Error(`unexpected warning: ${text}`);
};

function manager(
  servers: Record<string, McpServerSpec>,
  opts: Partial<ConstructorParameters<typeof McpManager>[1]> = {},
): McpManager {
  return new McpManager(servers, {
    cwd,
    env: process.env,
    tokenDir: join(cwd, "tokens"),
    onWarn: failOnWarn,
    ...opts,
  });
}

const byName = (tools: readonly Tool[]) => new Map(tools.map((t) => [t.name, t]));
const textOf = (out: { content: { type: string; text?: string }[] }) =>
  out.content.map((p) => p.text ?? "").join("");

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await Bun.sleep(20);
  }
}

type Kind = "stdio" | "http" | "sse";
const KINDS: Kind[] = ["stdio", "http", "sse"];

async function withServer<T>(
  kind: Kind,
  run: (spec: McpServerSpec, http: McpHttpFixture | undefined) => Promise<T>,
  extra: McpServerSpec = {},
): Promise<T> {
  if (kind === "stdio") return run({ command: BUN, args: [SERVER], ...extra }, undefined);
  const http = startMcpHttpServer();
  try {
    const spec =
      kind === "http" ? { type: "http", url: http.url } : { type: "sse", url: http.sseUrl };
    return await run({ ...spec, ...extra }, http);
  } finally {
    await http.stop();
  }
}

describe.each(KINDS)("McpManager over %s", (kind) => {
  test("tools round trip: names, schema, mutating, text/error/image, pagination", async () => {
    await withServer(kind, async (spec) => {
      const m = manager({ echo: spec });
      try {
        const tools = byName(await m.start());
        expect(m.tools.map((t) => t.name)).toEqual([
          "echo_echo",
          "echo_image",
          "echo_fail",
          "echo_slow",
          "echo_readonly_echo",
          "echo_env_var",
          "echo_structured",
          "echo_empty",
          "echo_resource",
          "echo_rpc_error",
          "echo_whoami",
        ]);
        const echo = tools.get("echo_echo") as Tool;
        expect(echo.mutating).toBe(true);
        expect(tools.get("echo_readonly_echo")?.mutating).toBe(false);
        // мутирующий MCP-инструмент спрашивает подтверждение по умолчанию, readOnlyHint — нет
        expect(echo.requiresApproval).toBe(true);
        expect(tools.get("echo_readonly_echo")?.requiresApproval).toBe(false);
        expect(echo.spec.parameters.required).toEqual(["text"]);
        expect(echo.description).toBe("Echo the text back.");
        expect(tools.get("echo_structured")?.description).toBe("structured");
        expect(echo.describe({ text: "привет  мир" })).toBe("echo.echo привет мир");

        const out = await echo.invoke(ctx(), { text: "привет" });
        expect(out).toEqual({
          content: [{ type: "text", text: "привет" }],
          isError: false,
          detail: "echo.echo",
        });
        const err = await tools.get("echo_fail")?.invoke(ctx(), { reason: "nope" });
        expect(err?.isError).toBe(true);
        expect(textOf(err as never)).toContain("nope");
        expect(err?.detail).toBe("echo.fail");
        const img = await tools.get("echo_image")?.invoke(ctx(), {});
        expect(img?.content).toEqual([{ type: "image", media_type: "image/png", data: PIXEL }]);
        expect(m.status()).toEqual({ echo: "connected" });
      } finally {
        await m.close();
      }
    });
  });

  test("structured, empty and non-text results", async () => {
    await withServer(kind, async (spec) => {
      const m = manager({ echo: spec });
      try {
        const tools = byName(await m.start());
        const structured = await tools.get("echo_structured")?.invoke(ctx(), {});
        expect(structured?.content).toEqual([
          { type: "text", text: '{"answer": 42, "word": "мир"}' },
        ]);
        const empty = await tools.get("echo_empty")?.invoke(ctx(), {});
        expect(empty?.content).toEqual([{ type: "text", text: "(no output)" }]);
        expect(empty?.isError).toBe(false);
        const resource = await tools.get("echo_resource")?.invoke(ctx(), {});
        const text = textOf(resource as never);
        expect(text.length).toBe(5000);
        expect(text.startsWith('{"type": "resource", "resource": {')).toBe(true);
      } finally {
        await m.close();
      }
    });
  });

  test("call timeout: `<server>.<tool> timed out after <g>s`", async () => {
    await withServer(kind, async (spec) => {
      const m = manager({ echo: spec }, { callTimeoutMs: 300 });
      try {
        const tools = byName(await m.start());
        const started = performance.now();
        const out = await tools.get("echo_slow")?.invoke(ctx(), { seconds: 30 });
        expect(performance.now() - started).toBeLessThan(5000);
        expect(out?.isError).toBe(true);
        expect(textOf(out as never)).toBe("echo.slow timed out after 0.3s");
      } finally {
        await m.close();
      }
    });
  });

  test("a JSON-RPC error is `<server>.<tool> failed: <Type>: <text>`, redacted", async () => {
    const secret = "s3cr3t-token-value";
    await withServer(kind, async (spec) => {
      const m = manager({ echo: spec }, { redactions: new Map([[secret, `\${TOKEN}`]]) });
      try {
        const tools = byName(await m.start());
        const out = await tools.get("echo_rpc_error")?.invoke(ctx(), { text: `bad ${secret}` });
        const text = textOf(out as never);
        expect(out?.isError).toBe(true);
        expect(text).toStartWith("echo.rpc_error failed: ");
        expect(text).toMatch(/^echo\.rpc_error failed: \w+: /);
        expect(text).toContain(`bad \${TOKEN}`);
        expect(text).not.toContain(secret);
        // текст ошибки инструмента (`isError`) тоже редактируется, обычный — нет
        const err = await tools.get("echo_fail")?.invoke(ctx(), { reason: `x ${secret}` });
        expect(textOf(err as never)).toBe(`x \${TOKEN}`);
        const ok = await tools.get("echo_echo")?.invoke(ctx(), { text: secret });
        expect(textOf(ok as never)).toBe(secret);
      } finally {
        await m.close();
      }
    });
  });

  test("configured headers reach the server", async () => {
    if (kind === "stdio") return;
    await withServer(
      kind,
      async (spec, http) => {
        const m = manager({ echo: spec });
        try {
          await m.start();
          expect(m.status()).toEqual({ echo: "connected" });
          expect(http?.headers.length).toBeGreaterThan(1);
          expect(http?.headers.every((h) => h.get("x-key") === "k3y")).toBe(true);
        } finally {
          await m.close();
        }
      },
      { headers: { "X-Key": "k3y" } },
    );
  });

  test("the turn signal cancels a call", async () => {
    await withServer(kind, async (spec, http) => {
      const m = manager({ echo: spec });
      try {
        const tools = byName(await m.start());
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 200);
        const started = performance.now();
        const out = await tools.get("echo_slow")?.invoke(ctx(ac.signal), { seconds: 30 });
        expect(performance.now() - started).toBeLessThan(5000);
        expect(out?.isError).toBe(true);
        expect(textOf(out as never)).toBe("echo_slow cancelled by the user");
        if (http) {
          await until(() => http.received.some((msg) => msg.method === "notifications/cancelled"));
        }
        // соединение живо после отмены
        const again = await tools.get("echo_echo")?.invoke(ctx(), { text: "ещё" });
        expect(textOf(again as never)).toBe("ещё");
      } finally {
        await m.close();
      }
    });
  });
});

describe("McpManager", () => {
  test("defaults: limits 30 s / 120 s / 5 s, tokens under the user config dir", () => {
    const m = new McpManager({}, { cwd, env: { XDG_CONFIG_HOME: join(cwd, "cfg") } });
    expect([m.connectTimeoutMs, m.callTimeoutMs, m.closeTimeoutMs]).toEqual([
      30_000, 120_000, 5_000,
    ]);
    expect(m.tokenDir).toBe(join(cwd, "cfg", "luna", "mcp-tokens"));
    expect(manager({}, { closeTimeoutMs: 100 }).closeTimeoutMs).toBe(100);
  });

  test("no servers: [] and no warnings", async () => {
    const m = manager({});
    expect(await m.start()).toEqual([]);
    expect(m.status()).toEqual({});
    await m.close();
  });

  test("a broken server is skipped with a warning (Python repr quoting)", async () => {
    const warnings: string[] = [];
    const m = manager(
      { ghost: { command: join(cwd, "does-not-exist") } },
      { onWarn: (w) => warnings.push(w), connectTimeoutMs: 5000 },
    );
    expect(await m.start()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith("MCP server 'ghost' did not start: ");
    expect(m.status().ghost).toStartWith("failed: ");
    await m.close();
  });

  test("an invalid spec is a failed server, not an exception", async () => {
    const warnings: string[] = [];
    const m = manager({ bad: { type: "http" } }, { onWarn: (w) => warnings.push(w) });
    expect(await m.start()).toEqual([]);
    expect(warnings[0]).toBe(
      "MCP server 'bad' did not start: MCP server 'bad': need a 'command' (stdio) or a 'url' with type 'http' or 'sse'",
    );
    expect(m.status().bad).toStartWith("failed: MCP server 'bad'");
  });

  test("one broken server does not stop another", async () => {
    const warnings: string[] = [];
    const m = manager(
      {
        ghost: { command: join(cwd, "does-not-exist") },
        echo: { command: BUN, args: [SERVER] },
      },
      { onWarn: (w) => warnings.push(w) },
    );
    try {
      const tools = await m.start();
      expect(tools.some((t) => t.name === "echo_echo")).toBe(true);
      expect(m.status().echo).toBe("connected");
      expect(m.status().ghost).toStartWith("failed: ");
      expect(warnings).toHaveLength(1);
    } finally {
      await m.close();
    }
  });

  test("a hung initialize fails on the connect timeout and the process is killed", async () => {
    const pidFile = join(cwd, "hung.pid");
    const warnings: string[] = [];
    const m = manager(
      {
        slow: {
          command: BUN,
          args: [SERVER, "--no-initialize"],
          env: { MCP_PID_FILE: pidFile },
        },
      },
      { onWarn: (w) => warnings.push(w), connectTimeoutMs: 1000 },
    );
    const started = performance.now();
    expect(await m.start()).toEqual([]);
    expect(performance.now() - started).toBeLessThan(8000);
    expect(m.status().slow).toBe("failed: TimeoutError");
    expect(warnings).toEqual(["MCP server 'slow' did not start: TimeoutError"]);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    await until(() => !processAlive(pid));
    expect(processAlive(pid)).toBe(false);
    await m.close();
  });

  test("a hung HTTP initialize fails on the connect timeout", async () => {
    const http = startMcpHttpServer({ noInitialize: true });
    const warnings: string[] = [];
    const m = manager(
      { hung: { type: "http", url: http.url } },
      { onWarn: (w) => warnings.push(w), connectTimeoutMs: 500 },
    );
    try {
      expect(await m.start()).toEqual([]);
      expect(m.status().hung).toBe("failed: TimeoutError");
    } finally {
      await m.close();
      await http.stop();
    }
  });

  test("the stdio server does not see parent secrets", async () => {
    const m = manager(
      { echo: { command: BUN, args: [SERVER], env: { FOO: "bar" } } },
      { env: { ...process.env, LUNA_TEST_SECRET: "s3cr3t" } },
    );
    try {
      const tools = byName(await m.start());
      const envVar = tools.get("echo_env_var") as Tool;
      expect(textOf(await envVar.invoke(ctx(), { name: "LUNA_TEST_SECRET" }))).toBe("");
      expect(textOf(await envVar.invoke(ctx(), { name: "FOO" }))).toBe("bar");
    } finally {
      await m.close();
    }
  });

  test("tool names: invalid characters replaced, cut to 64", async () => {
    const long = "s".repeat(70);
    const m = manager({
      "my server.x": { command: BUN, args: [SERVER] },
      [long]: { command: BUN, args: [SERVER] },
    });
    try {
      const names = (await m.start()).map((t) => t.name);
      expect(names).toContain("my_server_x_echo");
      expect(names).toContain("s".repeat(64));
      expect(names.every((n) => n.length <= 64)).toBe(true);
    } finally {
      await m.close();
    }
  });

  test("expanded secret values are redacted from warnings and status", async () => {
    const secret = "s3cr3t-token-value";
    const conf = join(cwd, "mcp.json");
    writeFileSync(
      conf,
      JSON.stringify({ mcpServers: { ghost: { command: join(cwd, `\${TOKEN}`, "bin") } } }),
    );
    const environ = { TOKEN: secret, UNUSED: "never-referenced" };
    const servers = loadMcpConfig([conf], environ);
    expect(String(servers.ghost?.command)).toContain(secret);
    const redactions = envRedactions([conf], environ);
    expect([...redactions]).toEqual([[secret, `\${TOKEN}`]]);
    const warnings: string[] = [];
    const m = manager(servers, {
      onWarn: (w) => warnings.push(w),
      connectTimeoutMs: 5000,
      redactions,
    });
    expect(await m.start()).toEqual([]);
    await m.close();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(secret);
    expect(warnings[0]).toContain(`\${TOKEN}`);
    expect(m.status().ghost).not.toContain(secret);
  });

  test("an unexpected error outside the call is redacted too", async () => {
    const secret = "s3cr3t-token-value";
    const m = manager(
      { echo: { command: BUN, args: [SERVER] } },
      { redactions: new Map([[secret, `\${TOKEN}`]]) },
    );
    try {
      const tools = byName(await m.start());
      const broken = {
        ...ctx(),
        get signal(): AbortSignal {
          throw new Error(`boom ${secret}`);
        },
      } as ToolContext;
      const out = await tools.get("echo_echo")?.invoke(broken, { text: "x" });
      expect(out?.isError).toBe(true);
      expect(textOf(out as never)).toBe(`echo.echo failed: Error: boom \${TOKEN}`);
    } finally {
      await m.close();
    }
  });

  test("close kills stdio servers; tools after close fail without throwing", async () => {
    const pidFile = join(cwd, "close.pid");
    const m = manager({ echo: { command: BUN, args: [SERVER], env: { MCP_PID_FILE: pidFile } } });
    const tools = byName(await m.start());
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(processAlive(pid)).toBe(true);
    const started = performance.now();
    await m.close();
    expect(performance.now() - started).toBeLessThan(6000);
    await until(() => !processAlive(pid));
    const out = await tools.get("echo_echo")?.invoke(ctx(), { text: "x" });
    expect(out?.isError).toBe(true);
    expect(textOf(out as never)).toStartWith("echo.echo failed: ");
    await m.close(); // повторно — ничего
  });

  test("a redirect to another origin never carries the configured headers", async () => {
    const recorder = startHeaderRecorder();
    const http = startMcpHttpServer({ redirectTo: recorder.url });
    const secret = "Bearer s3cr3t-token-value";
    const warnings: string[] = [];
    const m = manager(
      {
        redir: { type: "http", url: http.url, headers: { Authorization: secret, "X-Key": "k3y" } },
      },
      { onWarn: (w) => warnings.push(w), connectTimeoutMs: 5000 },
    );
    try {
      expect(await m.start()).toEqual([]);
      expect(m.status().redir).toStartWith("failed: ");
      expect(http.headers[0]?.get("authorization")).toBe(secret);
      expect(http.headers[0]?.get("x-key")).toBe("k3y");
      expect(recorder.headers).toEqual([]);
      expect(warnings.join("\n")).not.toContain("s3cr3t");
    } finally {
      await m.close();
      await http.stop();
      await recorder.stop();
    }
  });
});

describe("safeFetch", () => {
  test("follows same-origin redirects (up to 5), keeping headers and body", async () => {
    const seen: { path: string; auth: string | null; body: string }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        seen.push({
          path: url.pathname,
          auth: req.headers.get("authorization"),
          body: await req.text(),
        });
        const n = Number(url.pathname.slice(1));
        if (n > 0) return new Response(null, { status: 307, headers: { Location: `/${n - 1}` } });
        return new Response("done");
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const f = safeFetch();
      const res = await f(`${base}/5`, {
        method: "POST",
        body: "payload",
        headers: { Authorization: "Bearer t" },
      });
      expect(await res.text()).toBe("done");
      expect(seen.map((s) => s.path)).toEqual(["/5", "/4", "/3", "/2", "/1", "/0"]);
      expect(seen.every((s) => s.auth === "Bearer t" && s.body === "payload")).toBe(true);
      seen.length = 0;
      await expect(f(`${base}/6`)).rejects.toThrow("too many redirects");
      expect(seen).toHaveLength(6);
    } finally {
      await server.stop(true);
    }
  });

  test("a 303 (or 302 after POST) turns into a GET without a body", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seen.push(`${req.method} ${url.pathname}`);
        if (url.pathname === "/a")
          return new Response(null, { status: 303, headers: { Location: "/b" } });
        return new Response("ok");
      },
    });
    try {
      const res = await safeFetch()(`http://127.0.0.1:${server.port}/a`, {
        method: "POST",
        body: "x",
      });
      expect(await res.text()).toBe("ok");
      expect(seen).toEqual(["POST /a", "GET /b"]);
    } finally {
      await server.stop(true);
    }
  });

  test("a cross-origin redirect is an error and the target gets nothing", async () => {
    const recorder = startHeaderRecorder();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 302, headers: { Location: recorder.url } }),
    });
    try {
      await expect(
        safeFetch()(`http://127.0.0.1:${server.port}/`, { headers: { Authorization: "Bearer t" } }),
      ).rejects.toThrow("cross-origin redirect");
      expect(recorder.headers).toEqual([]);
    } finally {
      await server.stop(true);
      await recorder.stop();
    }
  });

  test("uses the given base fetch", async () => {
    const calls: string[] = [];
    const base = (async (input: string | URL | Request) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response("fake");
    }) as typeof fetch;
    const res = await safeFetch(base)("http://127.0.0.1:1/x");
    expect(await res.text()).toBe("fake");
    expect(calls).toEqual(["http://127.0.0.1:1/x"]);
  });
});

describe("McpManager clientInfo", () => {
  test("clientVersion goes to the server in clientInfo", async () => {
    const m = manager({ echo: { command: BUN, args: [SERVER] } }, { clientVersion: "9.9.9" });
    try {
      const tools = byName(await m.start());
      const out = await tools.get("echo_whoami")?.invoke(ctx(), {});
      expect(textOf(out as never)).toBe('{"name":"luna","version":"9.9.9"}');
    } finally {
      await m.close();
    }
  });

  test("without clientVersion the version is 0.0.0", async () => {
    const m = manager({ echo: { command: BUN, args: [SERVER] } });
    try {
      const tools = byName(await m.start());
      const out = await tools.get("echo_whoami")?.invoke(ctx(), {});
      expect(textOf(out as never)).toBe('{"name":"luna","version":"0.0.0"}');
    } finally {
      await m.close();
    }
  });
});

describe("McpManager.connect / disconnect", () => {
  const pidOf = (file: string) => Number(readFileSync(file, "utf8"));

  test("connect adds one server's tools; disconnect removes them and kills the process", async () => {
    const pidFile = join(cwd, "hot.pid");
    const m = manager({});
    try {
      expect(await m.start()).toEqual([]);
      const added = await m.connect("echo", {
        command: BUN,
        args: [SERVER],
        env: { MCP_PID_FILE: pidFile },
      });
      expect(added.map((t) => t.name)).toContain("echo_echo");
      expect(m.tools.map((t) => t.name)).toEqual(added.map((t) => t.name));
      expect(m.status()).toEqual({ echo: "connected" });
      expect(m.specs()).toEqual({
        echo: { command: BUN, args: [SERVER], env: { MCP_PID_FILE: pidFile } },
      });
      const out = await byName(added).get("echo_echo")?.invoke(ctx(), { text: "hi" });
      expect(textOf(out as never)).toBe("hi");
      const pid = pidOf(pidFile);
      expect(processAlive(pid)).toBe(true);
      const removed = await m.disconnect("echo");
      expect(removed).toEqual(added.map((t) => t.name));
      expect(m.tools).toEqual([]);
      expect(m.status()).toEqual({});
      expect(m.specs()).toEqual({});
      await until(() => !processAlive(pid));
      expect(await m.disconnect("echo")).toEqual([]);
    } finally {
      await m.close();
    }
  });

  test("connecting a connected name replaces the old server", async () => {
    const first = join(cwd, "first.pid");
    const second = join(cwd, "second.pid");
    const m = manager({ echo: { command: BUN, args: [SERVER], env: { MCP_PID_FILE: first } } });
    try {
      await m.start();
      const oldPid = pidOf(first);
      const tools = await m.connect("echo", {
        command: BUN,
        args: [SERVER],
        env: { MCP_PID_FILE: second },
      });
      await until(() => !processAlive(oldPid));
      expect(processAlive(pidOf(second))).toBe(true);
      // инструменты не задваиваются
      expect(m.tools.map((t) => t.name)).toEqual(tools.map((t) => t.name));
    } finally {
      await m.close();
    }
  });

  test("a failed connect warns like start, records the status and returns []", async () => {
    const warnings: string[] = [];
    const m = manager({}, { onWarn: (t) => warnings.push(t) });
    try {
      expect(await m.connect("ghost", { command: join(cwd, "no-such-binary") })).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toStartWith("MCP server 'ghost' did not start: ");
      expect(m.status().ghost).toStartWith("failed: ");
      expect(m.tools).toEqual([]);
    } finally {
      await m.close();
    }
  });

  test("a server that dies after connecting is `failed: connection closed`, with a warning", async () => {
    const pidFile = join(cwd, "dies.pid");
    const warnings: string[] = [];
    const m = manager(
      { echo: { command: BUN, args: [SERVER], env: { MCP_PID_FILE: pidFile } } },
      { onWarn: (w) => warnings.push(w) },
    );
    try {
      await m.start();
      expect(m.status()).toEqual({ echo: "connected" });
      process.kill(pidOf(pidFile), "SIGKILL");
      await until(() => m.status().echo !== "connected");
      expect(m.status()).toEqual({ echo: "failed: connection closed" });
      expect(warnings).toEqual(["MCP server 'echo' stopped: connection closed"]);
    } finally {
      await m.close();
    }
    // плановое закрытие и отключение не считаются падением
    const quiet = manager({ echo: { command: BUN, args: [SERVER] } });
    await quiet.start();
    await quiet.connect("echo", { command: BUN, args: [SERVER] });
    await quiet.disconnect("echo");
    await quiet.connect("two", { command: BUN, args: [SERVER] });
    await quiet.close();
    await Bun.sleep(100);
  });

  test("connect after close does not leave a process running", async () => {
    const pidFile = join(cwd, "late.pid");
    const m = manager({});
    await m.close();
    expect(
      await m.connect("echo", { command: BUN, args: [SERVER], env: { MCP_PID_FILE: pidFile } }),
    ).toEqual([]);
    if (existsSync(pidFile)) await until(() => !processAlive(pidOf(pidFile)));
    expect(m.tools).toEqual([]);
  });
});

test("mcp.json с BOM → stdio в другом cwd: явные переменные, ссылка на ключ и изоляция", async () => {
  const config = join(cwd, "windows-env.json");
  const secret = "fixture-only";
  const parent = { ...process.env, TEST_DEMO_KEY: secret, OTHER_TEST_KEY: "hidden" };
  writeFileSync(
    config,
    `\uFEFF${JSON.stringify({
      mcpServers: {
        demo: {
          command: BUN,
          args: [SERVER],
          cwd: cwd,
          env: {
            DEMO_VERIFY_SSL: false,
            DEMO_TOKEN: `\${TEST_DEMO_KEY}`,
            API_KEY: "literal-fixture",
            DEMO_BASE_URL: "https://example.invalid",
          },
        },
      },
    })}`,
  );
  const m = manager(loadMcpConfig([config], parent), { env: parent });
  try {
    const echo = byName(await m.start()).get("demo_env_var") as Tool;
    for (const [name, expected] of Object.entries({
      DEMO_VERIFY_SSL: "false",
      DEMO_TOKEN: secret,
      API_KEY: "literal-fixture",
      DEMO_BASE_URL: "https://example.invalid",
      OTHER_TEST_KEY: "",
      TEST_DEMO_KEY: "",
    }))
      expect(textOf(await echo.invoke(ctx(), { name }))).toBe(expected);
  } finally {
    await m.close();
  }
});

test("секреты из буквального env скрыты при ошибке запуска", async () => {
  const value = "secret-fake-literal-123";
  const warnings: string[] = [];
  const m = manager(
    {
      bad: {
        command: BUN,
        args: ["-e", "console.error(process.env.DEMO_PASSWORD);process.exit(1)"],
        env: { DEMO_PASSWORD: value },
      },
    },
    { onWarn: (s) => warnings.push(s) },
  );
  try {
    expect(await m.start()).toEqual([]);
    expect(warnings.length).toBe(1);
    expect(JSON.stringify([warnings, m.status()])).not.toContain(value);
  } finally {
    await m.close();
  }
});

test("policy blocks initial and hot MCP before fetch, redirects recheck path", async () => {
  const seen: string[] = [];
  const remote = "https://blocked.example/mcp?secret";
  const allowed = "https://office.test/mcp";
  const m = manager(
    { old: { url: remote, type: "http" } },
    {
      policy: { mode: "intranet", targets: { mcp: [allowed] } },
      onWarn: () => {},
      fetch: (async (input: string | URL | Request) => {
        seen.push(String(input));
        return new Response(null, { status: 302, headers: { location: "/other" } });
      }) as typeof fetch,
    },
  );
  try {
    await m.start();
    await m.connect("old", { url: remote, type: "sse" });
    expect(seen).toEqual([]);
    expect(m.status().old).not.toContain("secret");
    await m.connect("new", { url: allowed, type: "http" });
    expect(seen).toEqual([allowed]);
  } finally {
    await m.close();
  }
});

test("local allows loopback but refuses an unapproved process before spawn", async () => {
  await withServer("http", async (spec) => {
    const pid = join(cwd, "denied.pid");
    const m = manager(
      { loop: spec, blocked: { command: BUN, args: [SERVER], env: { MCP_PID_FILE: pid } } },
      { policy: { mode: "local" }, onWarn: () => {} },
    );
    try {
      await m.start();
      expect(m.status().loop).toBe("connected");
      expect(existsSync(pid)).toBe(false);
    } finally {
      await m.close();
    }
  });
});

function mockFetch(
  handler: (req: Request, init?: BunFetchRequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(
    (input: string | URL | Request, init?: BunFetchRequestInit) => {
      const req =
        input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      return handler(req, init);
    },
    {
      preconnect: () => {
        throw new Error("Unexpected preconnect");
      },
    },
  );
}

test("structuredContent с job_id остаётся рядом с текстом для журнала", async () => {
  const { handleRpc } = await import("./fixtures/mcp-tools.ts");
  const m = manager(
    { job: { type: "http", url: "https://jobs.test/mcp" } },
    {
      fetch: mockFetch(async (req) => {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const msg = (await req.json()) as Record<string, unknown>;
        if (msg.method === "tools/call")
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: "Принято" }],
              structuredContent: { job_id: "id-7", count: 2 },
            },
          });
        const out = await handleRpc(msg);
        return out ? Response.json(out) : new Response(null, { status: 202 });
      }),
    },
  );
  try {
    const tool = byName(await m.start()).get("job_echo") as Tool;
    const { content } = await tool.invoke(ctx(), { text: "test" });
    expect(content[0]).toEqual({ type: "text", text: "Принято" });
    expect(content).toHaveLength(2);
    expect(JSON.parse(content[1]?.type === "text" ? content[1].text : "")).toEqual({
      job_id: "id-7",
      count: 2,
    });
  } finally {
    await m.close();
  }
});

test("probe rejects a repeated cursor and never invokes a tool or uses a proxy offline", async () => {
  const { handleRpc } = await import("./fixtures/mcp-tools.ts");
  const methods: string[] = [];
  const proxies: unknown[] = [];
  const m = manager(
    {},
    {
      policy: { mode: "local" },
      fetch: mockFetch(async (req, init) => {
        proxies.push(init?.proxy);
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const msg = (await req.json()) as Record<string, unknown>;
        methods.push(String(msg.method));
        if (msg.method === "tools/list")
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [], nextCursor: "again" },
          });
        const out = await handleRpc(msg);
        return out ? Response.json(out) : new Response(null, { status: 202 });
      }),
    },
  );
  try {
    const result = await m.probe(
      "x",
      { type: "http", url: "http://127.0.0.1/mcp" },
      { signal: new AbortController().signal },
    );
    expect(result.status).toBe("failed");
    expect(methods.filter((t) => t === "tools/list")).toHaveLength(2);
    expect(methods).not.toContain("tools/call");
    expect(proxies.every((v) => v === false)).toBe(true);
  } finally {
    await m.close();
  }
});

test("HTTP errors never echo secrets and a 401 without provider means needs_login", async () => {
  const spec = { type: "http", url: "https://jobs.test/mcp?value=private-demo" };
  const m = manager(
    { srv: spec },
    {
      onWarn: () => {},
      fetch: mockFetch(async () => new Response("private-demo", { status: 401 })),
    },
  );
  try {
    const result = await m.probe("srv", spec, { signal: new AbortController().signal });
    expect(result.status).toBe("needs_login");
    await m.start();
    expect(m.status().srv).not.toContain("private-demo");
  } finally {
    await m.close();
  }
});

test("probe denies changed resource before sending configured headers", async () => {
  let requests = 0;
  const m = manager(
    {},
    {
      fetch: mockFetch(async () => {
        requests++;
        return new Response(null, { status: 401 });
      }),
    },
  );
  try {
    const result = await m.probe(
      "srv",
      { type: "http", url: "https://other.test/mcp", headers: { Authorization: "Bearer fake" } },
      {
        identity: { id: "srv", scope: "user", resource: "https://one.test/mcp" },
        signal: new AbortController().signal,
      },
    );
    expect(requests).toBe(0);
    expect(result.status).toBe("denied");
  } finally {
    await m.close();
  }
});

test.each([307, 308])("tools/call после %i не отправляется повторно", async (status) => {
  const { handleRpc } = await import("./fixtures/mcp-tools.ts");
  let calls = 0;
  const m = manager(
    { job: { type: "http", url: "https://jobs.test/mcp" } },
    {
      fetch: mockFetch(async (req) => {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const msg = (await req.json()) as Record<string, unknown>;
        if (msg.method === "tools/call") {
          calls++;
          return new Response(null, { status, headers: { Location: req.url } });
        }
        const out = await handleRpc(msg);
        return out ? Response.json(out) : new Response(null, { status: 202 });
      }),
    },
  );
  try {
    const tool = byName(await m.start()).get("job_echo") as Tool;
    expect((await tool.invoke(ctx(), { text: "once" })).isError).toBe(true);
    expect(calls).toBe(1);
  } finally {
    await m.close();
  }
});

test("local: MCP и OAuth обходят системный прокси без влияния на остальные запросы", async () => {
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      paths.push(new URL(req.url).pathname);
      return new Response("ok");
    },
  });
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("proxy");
    },
  });
  try {
    const source = JSON.stringify(join(import.meta.dir, "../src/mcp/manager.ts"));
    const code = `
 import {safeFetch} from ${source};
 const origin=${JSON.stringify(server.url.origin)};
 for(const purpose of ["mcp","oauth"]){
 const guarded=safeFetch(fetch,{policy:{mode:"local"},purpose,signal:AbortSignal.timeout(3000)});
 await (await guarded(origin+"/"+purpose)).text();
 }
 await (await fetch(origin+"/control")).text();
 `;
    const result = await runArgv([process.execPath, "-e", code], {
      cwd,
      timeoutMs: 10000,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        HTTP_PROXY: proxy.url.href,
        http_proxy: proxy.url.href,
        NO_PROXY: "",
        no_proxy: "",
      },
    });
    expect(result.exitCode, result.output).toBe(0);
    expect(paths).toEqual(["/mcp", "/oauth"]);
  } finally {
    await server.stop(true);
    await proxy.stop(true);
  }
}, 15000);
