import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessStdioTransport, SAFE_ENV_VARS, stdioEnv, toAbsPath } from "@luna/core";
import { Client } from "@modelcontextprotocol/client";

const cwd = toAbsPath(realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-stdio-"))));
afterAll(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));

const BUN = process.execPath;
const SERVER = join(import.meta.dir, "fixtures", "mcp-echo-server.ts");
const IS_WIN = process.platform === "win32";

function transport(
  args: string[],
  extra: { env?: Record<string, string>; parentEnv?: Record<string, string | undefined> } = {},
): ProcessStdioTransport {
  return new ProcessStdioTransport(
    { command: BUN, args, ...(extra.env ? { env: extra.env } : {}) },
    { cwd, parentEnv: extra.parentEnv ?? process.env },
  );
}

describe("stdioEnv", () => {
  test("the safe list is the SDK DEFAULT_INHERITED_ENV_VARS, per OS", () => {
    expect([...SAFE_ENV_VARS]).toEqual(
      IS_WIN
        ? [
            "APPDATA",
            "COMSPEC",
            "HOMEDRIVE",
            "HOMEPATH",
            "LOCALAPPDATA",
            "PATH",
            "PATHEXT",
            "PROCESSOR_ARCHITECTURE",
            "PROGRAMDATA",
            "PROGRAMFILES",
            "PROGRAMFILES(X86)",
            "PROGRAMW6432",
            "SYSTEMDRIVE",
            "SYSTEMROOT",
            "TEMP",
            "USERNAME",
            "USERPROFILE",
            "WINDIR",
          ]
        : ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"],
    );
  });

  test("only safe parent vars, bash functions dropped, spec env wins", () => {
    const parent = {
      PATH: "/bin",
      HOME: "/home/u",
      SHELL: "() { evil; }",
      OPENAI_API_KEY: "sk-secret",
      LUNA_TEST_SECRET: "s3cr3t",
      TERM: undefined,
    };
    const env = stdioEnv({ FOO: "bar", HOME: "/override" }, parent);
    if (IS_WIN) {
      expect(env).toEqual({ PATH: "/bin", FOO: "bar", HOME: "/override" });
    } else {
      expect(env).toEqual({ PATH: "/bin", HOME: "/override", FOO: "bar" });
    }
    expect(stdioEnv(undefined, parent)).not.toHaveProperty("OPENAI_API_KEY");
  });

  test.skipIf(!IS_WIN)("Windows: parent names match case-insensitively", () => {
    expect(stdioEnv({ Path: "explicit" }, { PATH: "inherited" })).toEqual({ PATH: "explicit" });
    expect(stdioEnv(undefined, { Path: "C:\\bin", SystemRoot: "C:\\Windows" })).toEqual({
      PATH: "C:\\bin",
      SYSTEMROOT: "C:\\Windows",
    });
  });
});

describe("ProcessStdioTransport against the echo fixture", () => {
  test("initialize + paginated tools/list + calls; close kills and fires onclose once", async () => {
    const t = transport([SERVER]);
    let closes = 0;
    const client = new Client({ name: "luna-test", version: "0.0.0" });
    await client.connect(t);
    const prevClose = t.onclose;
    t.onclose = () => {
      closes++;
      prevClose?.();
    };
    try {
      const { tools } = await client.listTools();
      expect(tools.map((x) => x.name)).toEqual([
        "echo",
        "image",
        "fail",
        "slow",
        "readonly_echo",
        "env_var",
        "structured",
        "empty",
        "resource",
        "rpc_error",
        "whoami",
      ]);
      expect(tools.find((x) => x.name === "readonly_echo")?.annotations?.readOnlyHint).toBe(true);
      const echo = await client.callTool({ name: "echo", arguments: { text: "привет" } });
      expect(echo.content).toEqual([{ type: "text", text: "привет" }]);
      const fail = await client.callTool({ name: "fail", arguments: { reason: "nope" } });
      expect(fail.isError).toBe(true);
      const img = await client.callTool({ name: "image", arguments: {} });
      expect((img.content as { mimeType?: string }[])[0]?.mimeType).toBe("image/png");
      expect(t.stderrText()).toContain("echo server: started");
    } finally {
      await client.close();
    }
    expect(closes).toBe(1);
    await t.close();
    expect(closes).toBe(1);
    await expect(t.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow();
  });

  test("the server does not see parent secrets, only safe vars and spec env", async () => {
    const t = transport([SERVER], {
      env: { FOO: "bar" },
      parentEnv: { ...process.env, LUNA_TEST_SECRET: "s3cr3t" },
    });
    const client = new Client({ name: "luna-test", version: "0.0.0" });
    await client.connect(t);
    try {
      const secret = await client.callTool({
        name: "env_var",
        arguments: { name: "LUNA_TEST_SECRET" },
      });
      const foo = await client.callTool({ name: "env_var", arguments: { name: "FOO" } });
      expect(secret.content).toEqual([{ type: "text", text: "" }]);
      expect(foo.content).toEqual([{ type: "text", text: "bar" }]);
    } finally {
      await client.close();
    }
  });

  test("non-JSON stdout lines are skipped", async () => {
    const script = `console.log("not json"); console.log(JSON.stringify({jsonrpc:"2.0",method:"x/y"})); setInterval(()=>{},1000)`;
    const t = transport(["-e", script]);
    const got: unknown[] = [];
    const errors: Error[] = [];
    const message = new Promise<void>((resolve) => {
      t.onmessage = (m) => {
        got.push(m);
        resolve();
      };
    });
    t.onerror = (e) => errors.push(e);
    await t.start();
    await message;
    await t.close();
    expect(got).toEqual([{ jsonrpc: "2.0", method: "x/y" }]);
    expect(errors).toEqual([]);
  });

  test("unexpected exit: onerror with the stderr tail, then onclose once", async () => {
    const t = transport(["-e", "console.error('сервер упал: boom'); process.exit(3)"]);
    const errors: Error[] = [];
    let closes = 0;
    const closed = new Promise<void>((resolve) => {
      t.onclose = () => {
        closes++;
        resolve();
      };
    });
    t.onerror = (e) => errors.push(e);
    await t.start();
    await closed;
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("сервер упал: boom");
    await t.close();
    expect(closes).toBe(1);
  });

  test("a missing command: start resolves, then onerror + onclose", async () => {
    const t = new ProcessStdioTransport(
      { command: join(cwd, "нет-сервера") },
      { cwd, parentEnv: process.env },
    );
    const errors: Error[] = [];
    const closed = new Promise<void>((resolve) => {
      t.onclose = resolve;
    });
    t.onerror = (e) => errors.push(e);
    await t.start();
    await closed;
    expect(errors[0]?.message).toContain("failed to start");
  });

  // на Windows ошибка запуска может прийти после записи — тогда причину несёт onerror
  test.skipIf(IS_WIN)(
    "send to a process that failed to start rejects with the reason",
    async () => {
      const t = new ProcessStdioTransport(
        { command: join(cwd, "нет-сервера-2") },
        { cwd, parentEnv: process.env },
      );
      t.onerror = () => {};
      t.onclose = () => {};
      await t.start();
      try {
        await expect(t.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow(
          "failed to start",
        );
      } finally {
        await t.close();
      }
    },
  );

  test("a line over 4 MiB is an error and closes the transport", async () => {
    const script = `process.stdout.write("x".repeat(5 * 1024 * 1024)); setInterval(()=>{},1000)`;
    const t = transport(["-e", script]);
    const errors: Error[] = [];
    const closed = new Promise<void>((resolve) => {
      t.onclose = resolve;
    });
    t.onerror = (e) => errors.push(e);
    await t.start();
    await closed;
    expect(errors[0]?.message).toContain("4194304");
  });

  test("spec cwd is resolved against the given cwd", async () => {
    const t = new ProcessStdioTransport(
      {
        command: BUN,
        args: ["-e", `console.log(JSON.stringify({jsonrpc:"2.0",method:process.cwd()}))`],
        cwd: ".",
      },
      { cwd, parentEnv: process.env },
    );
    const got = new Promise<unknown>((resolve) => {
      t.onmessage = (m) => resolve(m);
    });
    t.onclose = () => {};
    t.onerror = () => {};
    await t.start();
    expect(await got).toEqual({ jsonrpc: "2.0", method: cwd });
    await t.close();
  });

  test("start twice throws", async () => {
    const t = transport([SERVER]);
    t.onerror = () => {};
    await t.start();
    try {
      await expect(t.start()).rejects.toThrow();
    } finally {
      await t.close();
    }
  });
});
