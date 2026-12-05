import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LunaConfigError } from "../src/config/credentials.ts";
import {
  addMcpServer,
  loadMcp,
  mcpFiles,
  mcpRedactions,
  removeMcpServer,
} from "../src/extensions/mcp.ts";
import { knownMcp, MCP_REGISTRY, resolveMcp } from "../src/extensions/registry.ts";

let tmp: string;
let cfgHome: string;
let env: Record<string, string | undefined>;

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-app-")));
  cfgHome = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-app-cfg-")));
  env = { XDG_CONFIG_HOME: cfgHome, HOME: cfgHome };
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  rmSync(cfgHome, { recursive: true, force: true, maxRetries: 5 });
});

const userFile = () => join(cfgHome, "luna", "mcp.json");
const projectFile = () => join(tmp, ".luna", "mcp.json");
function write(path: string, doc: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc));
}

describe("mcp.json paths and loading", () => {
  test("user file first, then the project file", () => {
    expect(mcpFiles(tmp, env)).toEqual([userFile(), projectFile()]);
  });

  // Python test_env_substitution_and_merge
  test(`\${VAR} is expanded`, () => {
    write(userFile(), {
      mcpServers: { gh: { command: "npx", args: ["-y", "srv"], env: { T: `\${GH}` } } },
    });
    const cfg = loadMcp(tmp, { ...env, GH: "tok123" });
    expect((cfg.gh?.env as Record<string, string> | undefined)?.T).toBe("tok123");
  });

  // Python test_add_remove_roundtrip
  test("add / remove round trip in the user file", () => {
    const path = addMcpServer(
      "fs",
      { command: "npx", args: ["-y", "srv-fs"] },
      { workdir: tmp, env },
    );
    expect(path).toBe(userFile());
    expect(Object.keys(loadMcp(tmp, env))).toContain("fs");
    expect(removeMcpServer("fs", { workdir: tmp, env })).toBe(true);
    expect(Object.keys(loadMcp(tmp, env))).not.toContain("fs");
    expect(removeMcpServer("fs", { workdir: tmp, env })).toBe(false);
  });

  // Python test_project_scope_wins
  test("the project file wins", () => {
    addMcpServer("s", { command: "u", args: ["a"] }, { workdir: tmp, env });
    const path = addMcpServer(
      "s",
      { command: "p", args: ["b"] },
      { project: true, workdir: tmp, env },
    );
    expect(path).toBe(projectFile());
    expect(loadMcp(tmp, env).s?.command).toBe("p");
    expect(removeMcpServer("s", { project: true, workdir: tmp, env })).toBe(true);
    expect(loadMcp(tmp, env).s?.command).toBe("u");
  });

  // Python test_invalid_json_is_a_config_error
  test("invalid JSON is a LunaConfigError (Python text for add/remove)", () => {
    write(userFile(), "{not json");
    expect(() => loadMcp(tmp, env)).toThrow(LunaConfigError);
    let caught: unknown;
    try {
      addMcpServer("x", { command: "y" }, { workdir: tmp, env });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LunaConfigError);
    expect((caught as Error).message).toStartWith(`Invalid JSON in ${userFile()}: `);
    expect(() => removeMcpServer("x", { workdir: tmp, env })).toThrow(
      `Invalid JSON in ${userFile()}: `,
    );
  });

  test(`redactions: expanded values map back to \${VAR}; a broken file gives none`, () => {
    write(projectFile(), { mcpServers: { gh: { command: "x", env: { T: `\${GH_TOKEN}` } } } });
    expect(mcpRedactions(tmp, { ...env, GH_TOKEN: "secret-value" })).toEqual(
      new Map([["secret-value", `\${GH_TOKEN}`]]),
    );
    write(userFile(), "{broken");
    expect(mcpRedactions(tmp, { ...env, GH_TOKEN: "secret-value" })).toEqual(new Map());
  });

  test.skipIf(process.platform === "win32")(
    "the project write does not follow a .luna link out of the project",
    () => {
      const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-out-")));
      try {
        symlinkSync(outside, join(tmp, ".luna"));
        expect(() =>
          addMcpServer("s", { command: "p" }, { project: true, workdir: tmp, env }),
        ).toThrow(LunaConfigError);
        expect(existsSync(join(outside, "mcp.json"))).toBe(false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  test("the written file keeps the Claude-compatible shape", () => {
    addMcpServer("a", { command: "node", args: ["s.js"] }, { workdir: tmp, env });
    expect(JSON.parse(readFileSync(userFile(), "utf8"))).toEqual({
      mcpServers: { a: { command: "node", args: ["s.js"] } },
    });
  });
});

describe("MCP registry", () => {
  test("built-in entries are Python's MCP_REGISTRY verbatim", () => {
    expect(Object.fromEntries(MCP_REGISTRY)).toEqual({
      filesystem: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      },
      github: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_TOKEN: `\${GITHUB_TOKEN}` },
      },
      git: { command: "uvx", args: ["mcp-server-git"] },
      fetch: { command: "uvx", args: ["mcp-server-fetch"] },
      "sequential-thinking": {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
      },
      memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
      time: { command: "uvx", args: ["mcp-server-time"] },
      playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
      tavily: {
        command: "npx",
        args: ["-y", "tavily-mcp"],
        env: { TAVILY_API_KEY: `\${TAVILY_API_KEY}` },
      },
    });
  });

  // Python test_builtin_mcp_lookup
  test("built-in lookup", () => {
    const spec = resolveMcp("filesystem", env);
    expect(spec.command).toBe("npx");
    expect(spec.args).toContain("@modelcontextprotocol/server-filesystem");
  });

  // Python test_builtin_mcp_tavily_web_search_expands_its_api_key_env_var
  test(`tavily keeps \${TAVILY_API_KEY}`, () => {
    const spec = resolveMcp("tavily", env);
    expect(spec.args).toContain("tavily-mcp");
    expect((spec.env as Record<string, string>).TAVILY_API_KEY).toBe(`\${TAVILY_API_KEY}`);
  });

  // Python test_unknown_raises_and_lists
  test("an unknown name is a LunaConfigError listing the known ones", () => {
    expect(() => resolveMcp("nope", env)).toThrow(
      "Unknown MCP server 'nope'. Known: fetch, filesystem, git, github, memory, playwright, " +
        "sequential-thinking, tavily, time. " +
        "Or pass an explicit command: luna mcp add nope -- npx -y <pkg>",
    );
    expect(() => resolveMcp("nope", env)).toThrow(LunaConfigError);
  });

  // Python test_user_registry_overrides
  test("[mcp.*] in the user registry.toml overrides and extends", () => {
    mkdirSync(join(cfgHome, "luna"), { recursive: true });
    writeFileSync(
      join(cfgHome, "luna", "registry.toml"),
      '[mcp.filesystem]\ncommand = "uvx"\nargs = ["my-fs"]\n' +
        '[mcp.custom]\ncommand = "node"\nargs = ["server.js"]\n',
    );
    expect(resolveMcp("filesystem", env)).toEqual({ command: "uvx", args: ["my-fs"] });
    expect(resolveMcp("custom", env).args).toEqual(["server.js"]);
    expect(knownMcp(env)).toContain("custom");
    expect(knownMcp(env)).toContain("github");
  });

  test("a resolved entry is a copy", () => {
    const spec = resolveMcp("github", env);
    (spec.env as Record<string, string>).GITHUB_TOKEN = "changed";
    expect(resolveMcp("github", env).env).toEqual({ GITHUB_TOKEN: `\${GITHUB_TOKEN}` });
  });
});
