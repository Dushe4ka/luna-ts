import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addServer,
  envRedactions,
  expandEnv,
  LunaError,
  loadMcpConfig,
  McpConfigError,
  McpJsonError,
  removeServer,
  transportOf,
} from "@luna/core";

let dir: string;
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-конфиг-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const write = (path: string, doc: unknown) => writeFileSync(path, JSON.stringify(doc));

describe("mcp config (Python test_config_merge_env_and_edit)", () => {
  test(`merge (later wins), \${VAR} expansion, add/remove, transportOf`, () => {
    const user = join(dir, "user.json");
    const proj = join(dir, "proj.json");
    write(user, {
      mcpServers: { a: { command: "x" }, b: { command: `\${TOOL}`, args: [`--k=\${KEY}`] } },
    });
    write(proj, { mcpServers: { a: { type: "http", url: "https://h/mcp" } } });
    const cfg = loadMcpConfig([user, proj, join(dir, "missing.json")], {
      TOOL: "npx",
      KEY: "s3",
    });
    expect(cfg.a?.url).toBe("https://h/mcp");
    expect(cfg.b).toEqual({ command: "npx", args: ["--k=s3"] });
    addServer(proj, "c", { command: "uvx", args: ["thing"] });
    expect(Object.keys(JSON.parse(readFileSync(proj, "utf8")).mcpServers)).toContain("c");
    expect(removeServer(proj, "c")).toBe(true);
    expect(removeServer(proj, "c")).toBe(false);
    expect(transportOf("a", cfg.a ?? {})).toBe("http");
    expect(transportOf("b", cfg.b ?? {})).toBe("stdio");
    expect(() => transportOf("bad", { type: "http" })).toThrow(McpConfigError);
  });
});

describe("mcp config (Python tests/test_mcp_config.py)", () => {
  test("env substitution and merge", () => {
    const f = join(dir, "mcp.json");
    write(f, { mcpServers: { gh: { command: "npx", args: ["-y", "srv"], env: { T: `\${GH}` } } } });
    const cfg = loadMcpConfig([f], { GH: "tok123" });
    expect(cfg.gh?.env).toEqual({ T: "tok123" });
  });

  test("add / remove round trip", () => {
    const f = join(dir, "cfg", "mcp.json");
    addServer(f, "fs", { command: "npx", args: ["-y", "srv-fs"] });
    expect(loadMcpConfig([f], {})).toHaveProperty("fs");
    expect(removeServer(f, "fs")).toBe(true);
    expect(loadMcpConfig([f], {})).not.toHaveProperty("fs");
  });

  test("project scope wins", () => {
    const user = join(dir, "user", "mcp.json");
    const project = join(dir, "proj", ".luna", "mcp.json");
    mkdirSync(join(dir, "proj"));
    addServer(user, "s", { command: "u", args: ["a"] });
    addServer(project, "s", { command: "p", args: ["b"] }, { root: join(dir, "proj") });
    expect(loadMcpConfig([user, project], {}).s?.command).toBe("p");
  });

  test("invalid JSON is a config error (load and add)", () => {
    const f = join(dir, "mcp.json");
    writeFileSync(f, "{not json");
    expect(() => loadMcpConfig([f], {})).toThrow(McpConfigError);
    expect(() => loadMcpConfig([f], {})).toThrow(`cannot read ${f}: `);
    let caught: unknown;
    try {
      addServer(f, "x", { command: "y" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpJsonError);
    expect(caught).toBeInstanceOf(McpConfigError);
    expect((caught as McpJsonError).detail.length).toBeGreaterThan(0);
    expect(() => removeServer(f, "x")).toThrow(McpJsonError);
    expect(readFileSync(f, "utf8")).toBe("{not json");
  });
});

describe("expandEnv", () => {
  test("strings, lists and objects recursively; unknown vars stay; keys untouched", () => {
    const env = { A: "1", B_2: "two" };
    const key = `\${A}`;
    expect(expandEnv(`\${A}-\${B_2}-\${NOPE}-$A-\${1X}`, env)).toBe(`1-two-\${NOPE}-$A-\${1X}`);
    expect(expandEnv({ [key]: [`\${A}`, { k: `\${B_2}` }], n: 5, t: true, z: null }, env)).toEqual({
      [key]: ["1", { k: "two" }],
      n: 5,
      t: true,
      z: null,
    });
  });

  test("a var that is undefined in the environ is left as is", () => {
    expect(expandEnv(`\${X}`, { X: undefined })).toBe(`\${X}`);
  });
});

describe("envRedactions", () => {
  test(`maps expanded values back to \${VAR}; short and missing values are left out`, () => {
    const f = join(dir, "mcp.json");
    write(f, {
      mcpServers: {
        a: { command: "x", env: { T: `$TOKEN`, S: `$SHORT`, M: `$MISSING` } },
        b: { url: `https://h/\${HOST}`, headers: { Authorization: `Bearer \${TOKEN}` } },
      },
    });
    const red = envRedactions([f, join(dir, "missing.json")], {
      TOKEN: "s3cr3t-value",
      SHORT: "abc",
      HOST: "host",
    });
    expect([...red.entries()]).toEqual([
      ["host", `\${HOST}`],
      ["s3cr3t-value", `\${TOKEN}`],
    ]);
  });

  test("broken file raises a config error", () => {
    const f = join(dir, "mcp.json");
    writeFileSync(f, "[");
    expect(() => envRedactions([f], {})).toThrow(McpConfigError);
  });
});

describe("reading mcp.json", () => {
  test("missing file is empty; non-object root or mcpServers is empty", () => {
    expect(loadMcpConfig([join(dir, "nope.json")], {})).toEqual({});
    const f = join(dir, "mcp.json");
    write(f, [1, 2]);
    expect(loadMcpConfig([f], {})).toEqual({});
    write(f, { mcpServers: ["a"] });
    expect(loadMcpConfig([f], {})).toEqual({});
    write(f, { other: 1 });
    expect(loadMcpConfig([f], {})).toEqual({});
  });

  test("a file over 1 MiB is not read", () => {
    const f = join(dir, "mcp.json");
    writeFileSync(f, `{"mcpServers": {}, "pad": "${"x".repeat(1024 * 1024)}"}`);
    expect(() => loadMcpConfig([f], {})).toThrow(McpConfigError);
  });

  test("a directory in place of the file is a config error", () => {
    const f = join(dir, "mcp.json");
    mkdirSync(f);
    expect(() => loadMcpConfig([f], {})).toThrow(McpConfigError);
  });

  test("a UTF-8 BOM is a JSON error, as in Python", () => {
    const f = join(dir, "mcp.json");
    writeFileSync(f, `﻿{"mcpServers": {}}`);
    expect(() => loadMcpConfig([f], {})).toThrow(McpConfigError);
  });

  test("McpConfigError is a LunaError", () => {
    expect(new McpConfigError("x")).toBeInstanceOf(LunaError);
  });
});

describe("writing mcp.json", () => {
  test("indent 2, non-ASCII as is, trailing newline, directory created", () => {
    const f = join(dir, "a", "b", "mcp.json");
    expect(addServer(f, "сервер", { command: "запуск", args: ["ü", 'q"'] })).toBe(f);
    expect(readFileSync(f, "utf8")).toBe(
      [
        "{",
        '  "mcpServers": {',
        '    "сервер": {',
        '      "command": "запуск",',
        '      "args": [',
        '        "ü",',
        '        "q\\""',
        "      ]",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  test("other keys and servers are kept; a replaced server keeps its place", () => {
    const f = join(dir, "mcp.json");
    write(f, { theme: "x", mcpServers: { a: { command: "1" }, b: { command: "2" } } });
    addServer(f, "a", { command: "3" });
    const doc = JSON.parse(readFileSync(f, "utf8"));
    expect(doc).toEqual({ theme: "x", mcpServers: { a: { command: "3" }, b: { command: "2" } } });
    expect(Object.keys(doc.mcpServers)).toEqual(["a", "b"]);
  });

  test("removeServer: missing file or name is false", () => {
    expect(removeServer(join(dir, "nope.json"), "a")).toBe(false);
    const f = join(dir, "mcp.json");
    write(f, { other: 1 });
    expect(removeServer(f, "a")).toBe(false);
    expect(readFileSync(f, "utf8")).toBe('{"other":1}');
  });

  test("non-object mcpServers is not overwritten by addServer", () => {
    const f = join(dir, "mcp.json");
    write(f, { mcpServers: ["keep"] });
    expect(() => addServer(f, "a", { command: "x" })).toThrow(McpConfigError);
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ mcpServers: ["keep"] });
  });

  test("the write is atomic: no temp files are left behind", () => {
    const f = join(dir, "mcp.json");
    addServer(f, "a", { command: "x" });
    removeServer(f, "a");
    expect(readdirSync(dir)).toEqual(["mcp.json"]);
  });

  test.skipIf(process.platform === "win32")(
    "user file: a symlink is kept, its target updated",
    () => {
      const real = join(dir, "dotfiles", "mcp.json");
      mkdirSync(join(dir, "dotfiles"));
      write(real, { mcpServers: {} });
      const link = join(dir, "mcp.json");
      symlinkSync(real, link);
      addServer(link, "a", { command: "x" });
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(JSON.parse(readFileSync(real, "utf8")).mcpServers.a).toEqual({ command: "x" });
    },
  );

  test.skipIf(process.platform === "win32")(
    "project file: a symlinked .luna pointing outside the root is refused",
    () => {
      const root = join(dir, "proj");
      const outside = join(dir, "outside");
      mkdirSync(root);
      mkdirSync(outside);
      symlinkSync(outside, join(root, ".luna"));
      const target = join(root, ".luna", "mcp.json");
      expect(() => addServer(target, "a", { command: "x" }, { root })).toThrow(McpConfigError);
      expect(existsSync(join(outside, "mcp.json"))).toBe(false);
    },
  );

  test.skipIf(process.platform === "win32")(
    "project file: a symlink in place of mcp.json is replaced, its target untouched",
    () => {
      const root = join(dir, "proj");
      mkdirSync(join(root, ".luna"), { recursive: true });
      const victim = join(dir, "victim.json");
      write(victim, { mcpServers: {} });
      const target = join(root, ".luna", "mcp.json");
      symlinkSync(victim, target);
      addServer(target, "a", { command: "x" }, { root });
      expect(lstatSync(target).isSymbolicLink()).toBe(false);
      expect(readFileSync(victim, "utf8")).toBe('{"mcpServers":{}}');
      expect(JSON.parse(readFileSync(target, "utf8")).mcpServers.a).toEqual({ command: "x" });
      expect(removeServer(target, "a", { root })).toBe(true);
    },
  );

  test("project file outside the root is refused", () => {
    const root = join(dir, "proj");
    mkdirSync(root);
    expect(() => addServer(join(dir, "elsewhere.json"), "a", { command: "x" }, { root })).toThrow(
      McpConfigError,
    );
  });
});

describe("transportOf", () => {
  test("stdio / http / sse and the verbatim error", () => {
    expect(transportOf("s", { command: "x" })).toBe("stdio");
    expect(transportOf("s", { command: "x", type: "stdio" })).toBe("stdio");
    expect(transportOf("s", { command: "x", transport: "stdio" })).toBe("stdio");
    expect(transportOf("h", { type: "http", url: "u" })).toBe("http");
    expect(transportOf("h", { type: "streamable_http", url: "u" })).toBe("http");
    expect(transportOf("h", { transport: "streamable-http", url: "u" })).toBe("http");
    expect(transportOf("e", { type: "sse", url: "u" })).toBe("sse");
    // `type` falsy → `transport` (Python `or`)
    expect(transportOf("e", { type: "", transport: "sse", url: "u" })).toBe("sse");
    // command with a non-stdio type and no url
    expect(() => transportOf("c", { command: "x", type: "http" })).toThrow(
      "MCP server 'c': need a 'command' (stdio) or a 'url' with type 'http' or 'sse'",
    );
    expect(() => transportOf("it's", { url: "u" })).toThrow(
      `MCP server "it's": need a 'command' (stdio) or a 'url' with type 'http' or 'sse'`,
    );
    expect(() => transportOf("x", { type: "sse", url: "" })).toThrow(McpConfigError);
    expect(() => transportOf("x", "not a spec" as never)).toThrow(McpConfigError);
  });
});
