import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsPath, FakeProvider, ProjectIndex, processAlive } from "@luna/core";
import { type CliDeps, main } from "../src/cli.ts";
import { loadMcp } from "../src/extensions/mcp.ts";

const BUN = process.execPath;
const SERVER = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "packages",
  "core",
  "test",
  "fixtures",
  "mcp-echo-server.ts",
);
const NOT_TRUSTED = "luna: this folder is not trusted yet; open it once with `luna` and confirm\n";

let tmp: string;
let work: string;
let env: Record<string, string | undefined>;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;

const out = () => stdout.join("");
const err = () => stderr.join("");
const userFile = () => join(env.XDG_CONFIG_HOME as string, "luna", "mcp.json");
const projectFile = () => join(work, ".luna", "mcp.json");

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "кли-mcp-")));
  work = join(tmp, "work");
  mkdirSync(work);
  env = {
    HOME: join(tmp, "home"),
    XDG_CONFIG_HOME: join(tmp, ".config"),
    XDG_STATE_HOME: join(tmp, "state"),
    LUNA_DB: join(tmp, "luna.db"),
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
  };
  stdout = [];
  stderr = [];
  deps = {
    env,
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: work,
    isTty: false,
  };
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function trust(): void {
  const index = new ProjectIndex(env.LUNA_DB as string);
  try {
    index.trust(work as AbsPath);
  } finally {
    index.close();
  }
}
function write(path: string, servers: Record<string, unknown>): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({ mcpServers: servers }));
}
const KNOWN =
  "fetch, filesystem, git, github, memory, playwright, sequential-thinking, tavily, time";

describe("luna mcp", () => {
  // Python test_mcp_add_from_registry_and_list
  test("add from the registry, then list", async () => {
    expect(await main(["mcp", "add", "filesystem"], deps)).toBe(0);
    expect(out()).toBe(`added 'filesystem'  ->  ${userFile()}\n`);
    stdout = [];
    expect(await main(["mcp", "list"], deps)).toBe(0);
    expect(out()).toBe(`configured: filesystem\nknown:      ${KNOWN}\n`);
    expect(JSON.parse(readFileSync(userFile(), "utf8")).mcpServers.filesystem).toEqual({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    });
  });

  test("list with nothing configured", async () => {
    expect(await main(["mcp", "list"], deps)).toBe(0);
    expect(out()).toBe(`configured: (none)\nknown:      ${KNOWN}\n`);
  });

  // Python test_mcp_add_explicit_command
  test("add with an explicit command after --", async () => {
    expect(await main(["mcp", "add", "custom", "--", "node", "srv.js", "--flag"], deps)).toBe(0);
    expect(loadMcp(work, env).custom).toEqual({ command: "node", args: ["srv.js", "--flag"] });
  });

  test("add --json", async () => {
    const spec = { type: "http", url: "http://127.0.0.1:1/mcp" };
    expect(await main(["mcp", "add", "web", "--json", JSON.stringify(spec)], deps)).toBe(0);
    expect(loadMcp(work, env).web).toEqual(spec);
  });

  test("add --json with invalid JSON is a config error, not a crash", async () => {
    expect(await main(["mcp", "add", "web", "--json", "{nope"], deps)).toBe(2);
    expect(err()).toStartWith("luna: invalid --json spec: ");
  });

  test("an unknown registry name: luna: <Python text>, exit 2", async () => {
    expect(await main(["mcp", "add", "nope"], deps)).toBe(2);
    expect(err()).toBe(
      `luna: Unknown MCP server 'nope'. Known: ${KNOWN}. ` +
        "Or pass an explicit command: luna mcp add nope -- npx -y <pkg>\n",
    );
  });

  test("remove: removed / was not configured", async () => {
    await main(["mcp", "add", "x", "--", "node"], deps);
    stdout = [];
    expect(await main(["mcp", "remove", "x"], deps)).toBe(0);
    expect(await main(["mcp", "remove", "x"], deps)).toBe(0);
    expect(out()).toBe("removed 'x'\n'x' was not configured\n");
  });

  test("--project in an untrusted folder is refused and writes nothing", async () => {
    expect(await main(["mcp", "add", "x", "--project", "--", "node"], deps)).toBe(1);
    expect(await main(["mcp", "remove", "x", "--project"], deps)).toBe(1);
    expect(err()).toBe(NOT_TRUSTED + NOT_TRUSTED);
    expect(out()).toBe("");
  });

  test("--project in a trusted folder writes the project file", async () => {
    trust();
    expect(await main(["mcp", "add", "x", "--project", "--", "node", "p.js"], deps)).toBe(0);
    expect(out()).toBe(`added 'x'  ->  ${projectFile()}\n`);
    expect(loadMcp(work, env).x).toEqual({ command: "node", args: ["p.js"] });
    stdout = [];
    expect(await main(["mcp", "remove", "x", "--project"], deps)).toBe(0);
    expect(out()).toBe("removed 'x'\n");
  });

  test("an untrusted folder's project servers are not listed; a trusted one's are", async () => {
    write(userFile(), { u: { command: "node" } });
    write(projectFile(), { p: { command: "node" } });
    expect(await main(["mcp", "list"], deps)).toBe(0);
    expect(out()).toStartWith("configured: u\n");
    trust();
    stdout = [];
    expect(await main(["mcp", "list"], deps)).toBe(0);
    expect(out()).toStartWith("configured: u, p\n");
  });

  test("usage errors are argparse's", async () => {
    expect(await main(["mcp"], deps)).toBe(2);
    expect(err()).toBe(
      "usage: luna mcp [-h] {list,add,remove,test} ...\n" +
        "luna mcp: error: the following arguments are required: cmd\n",
    );
    stderr = [];
    expect(await main(["mcp", "add"], deps)).toBe(2);
    expect(err()).toBe(
      "usage: luna mcp add [-h] [--json JSON_SPEC] [--project] name\n" +
        "luna mcp add: error: the following arguments are required: name\n",
    );
    stderr = [];
    expect(await main(["mcp", "test"], deps)).toBe(2);
    expect(err()).toBe(
      "usage: luna mcp test [-h] name\n" +
        "luna mcp test: error: the following arguments are required: name\n",
    );
  });

  test("test: lists the server's tools and stops it", async () => {
    const pidFile = join(tmp, "probe.pid");
    write(userFile(), { echo: { command: BUN, args: [SERVER], env: { MCP_PID_FILE: pidFile } } });
    expect(await main(["mcp", "test", "echo"], deps)).toBe(0);
    expect(out()).toStartWith("echo: echo_echo, echo_image, echo_fail, echo_slow, ");
    const pid = Number(readFileSync(pidFile, "utf8"));
    const end = Date.now() + 5000;
    while (processAlive(pid) && Date.now() < end) await Bun.sleep(20);
    expect(processAlive(pid)).toBe(false);
  });

  test("test: a broken server warns (redacted) and exits 1", async () => {
    write(userFile(), { bad: { command: `\${BAD_CMD}` } });
    env.BAD_CMD = join(tmp, "секретная-команда-xyz");
    expect(await main(["mcp", "test", "bad"], deps)).toBe(1);
    expect(out()).toStartWith("MCP server 'bad' did not start: ");
    expect(out()).not.toContain("секретная-команда-xyz");
  });

  test("test: a project-only server in an untrusted folder is refused", async () => {
    const pidFile = join(tmp, "never.pid");
    write(projectFile(), {
      proj: { command: BUN, args: [SERVER], env: { MCP_PID_FILE: pidFile } },
    });
    expect(await main(["mcp", "test", "proj"], deps)).toBe(1);
    expect(err()).toBe(NOT_TRUSTED);
    expect(() => readFileSync(pidFile)).toThrow();
    trust();
    stderr = [];
    stdout = [];
    expect(await main(["mcp", "test", "proj"], deps)).toBe(0);
    expect(out()).toStartWith("proj: proj_echo");
  });
});

/** Ждать, пока `check` станет истинным (не дольше `ms`). */
async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await Bun.sleep(20);
  }
}

describe("a signal while an MCP server is starting leaves no orphan", () => {
  /** Сервер, который не отвечает на `initialize` (подключение ждало бы 30 с). */
  const hung = (pidFile: string) => ({
    command: BUN,
    args: [SERVER, "--no-initialize"],
    env: { MCP_PID_FILE: pidFile },
  });

  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    test(`luna mcp test: ${signal} stops the server and exits ${code}`, async () => {
      const pidFile = join(tmp, "hung.pid");
      write(userFile(), { hung: hung(pidFile) });
      const started = performance.now();
      const done = main(["mcp", "test", "hung"], deps);
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
      const pid = Number(readFileSync(pidFile, "utf8"));
      process.emit(signal);
      expect(await done).toBe(code);
      expect(performance.now() - started).toBeLessThan(10_000);
      await until(() => !processAlive(pid));
      expect(process.listenerCount(signal)).toBe(0);
    });
  }

  test("luna run --no-server: SIGINT during the agent build stops the server, exit 130", async () => {
    trust();
    env.ANTHROPIC_API_KEY = "test-key";
    const provider = new FakeProvider([FakeProvider.text("never")]);
    deps.makeProvider = () => provider;
    const pidFile = join(tmp, "run.pid");
    write(projectFile(), { hung: hung(pidFile) });
    const started = performance.now();
    const done = main(["run", "--no-server", "x"], deps);
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
    const pid = Number(readFileSync(pidFile, "utf8"));
    process.emit("SIGINT");
    expect(await done).toBe(130);
    expect(performance.now() - started).toBeLessThan(10_000);
    await until(() => !processAlive(pid));
    // хода не было
    expect(provider.requests).toEqual([]);
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      expect(process.listenerCount(s)).toBe(0);
    }
  });
});
