import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userConfigDir } from "@luna/core";
import { FALLBACK_COMMANDS, filterCommands } from "@luna/react";
import { type CommandEnv, dispatch, listCommands, needsAgent } from "../src/commands/index.ts";
import { setEnabled } from "../src/extensions/switches.ts";
import { shutdown } from "../src/server/app.ts";
import { helpMarkdown } from "../src/tui/command-effects.ts";
import { withBuiltins } from "./support/builtins.ts";
import { cleanup, type Env, makeApp, makeEnv } from "./support/server.ts";

let workdir: string;
let env: Env;
beforeEach(() => {
  ({ tmp: workdir, env } = makeEnv());
  mkdirSync(join(workdir, ".luna"));
  mkdirSync(userConfigDir(env), { recursive: true });
});
afterEach(() => cleanup(workdir));

function run(line: string, bundle: unknown = null) {
  return dispatch({ workdir, env, bundle } as CommandEnv, line);
}

test("справка и автодополнение совпадают без сервера и с сервером", () => {
  const commands = listCommands(new Map());
  for (const name of ["/mcp", "/skill", "/skills"]) {
    const info = commands.find((c) => c.name === name);
    if (!info) throw new Error(name);
    expect(info.kind).toBe("read");
    expect(needsAgent(name)).toBe(false);
    expect(FALLBACK_COMMANDS).toContainEqual(info);
    expect(helpMarkdown(commands)).toContain(`\`${name}\``);
  }
  expect(filterCommands("/sk").map((c) => c.name)).toEqual(["/skill", "/skills"]);
  expect(filterCommands("/mc", commands)[0]?.name).toBe("/mcp");
});

test("оба имени показывают только включённый встроенный скил, без отправки модели", async () => {
  await withBuiltins(async (skill) => {
    const key = { kind: "skill", scope: "builtin", name: skill.name } as const;
    expect((await run("/skills")).text).not.toContain(key.name);
    setEnabled(workdir, env, key, true);
    for (const cmd of ["/skill", "/skills"]) {
      expect((await run(cmd)).text).toContain(key.name);
      const res = await run(`${cmd} ${key.name}`);
      expect(res.text).toContain(skill.body);
      expect(res.prompt).toBeNull();
    }
    setEnabled(workdir, env, key, false);
    expect((await run(`/skill ${key.name}`)).text).toBe("");
  });
});

test("отключённый проектный скил скрывает пользовательский, правила запрещают просмотр", async () => {
  for (const root of [userConfigDir(env), join(workdir, ".luna")]) {
    const folder = join(root, "skills", "demo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), "---\nname: demo\ndescription: test\n---\nPRIVATE");
  }
  expect((await run("/skill demo")).text).toContain("PRIVATE");
  const key = { kind: "skill", scope: "project", name: "demo" } as const;
  setEnabled(workdir, env, key, false);
  expect((await run("/skills")).text).not.toContain("demo");
  expect((await run("/skill demo")).text).toBe("");
  setEnabled(workdir, env, key, true);
  writeFileSync(join(workdir, ".luna", "permissions.toml"), '[permissions]\ndeny = ["skill"]\n');
  expect((await run("/skill demo")).notices[0]?.text).toContain("правилами");
});

test("MCP скрывает настройки, ошибки, отключённые инструменты и коллизии имён", async () => {
  const file = join(workdir, ".luna", "mcp.json");
  const spec = { command: "PRIVATE", args: ["PRIVATE"] };
  writeFileSync(file, JSON.stringify({ mcpServers: { demo: spec, bad: spec, off: spec } }));
  setEnabled(workdir, env, { kind: "mcp", scope: "project", name: "off" }, false);
  const tool = { name: "demo_read", description: "PRIVATE" };
  const bundle = {
    agent: { tool: () => tool },
    mcp: {
      status: () => ({ demo: "connected", bad: "failed: PRIVATE", off: "connected" }),
      toolsOf: (name: string) =>
        name === "demo" ? [tool, { name: "collision" }] : [{ name: "PRIVATE" }],
    },
  };
  expect((await run("/mcp demo")).text).toContain("не подключён");
  const res = await run("/mcp", bundle);
  expect(res.text).toContain("demo_read");
  expect(res.text).toContain("bad — ошибка подключения");
  expect(res.text).toContain("off — отключён");
  expect(res.text).not.toContain("collision");
  expect(JSON.stringify(res)).not.toContain("PRIVATE");
  writeFileSync(file, "{PRIVATE");
  expect(JSON.stringify(await run("/mcp", bundle))).not.toContain("PRIVATE");
});

test("сервер сверяет доверие для каждого просмотра расширений", async () => {
  let trusted = true;
  const app = makeApp(env, { trustCheck: () => trusted });
  try {
    const request = (line: string) =>
      app.request("/sessions/t1/command", {
        method: "POST",
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        body: JSON.stringify({ workdir, line }),
      });
    expect((await request("/skills")).status).toBe(200);
    trusted = false;
    for (const line of ["/mcp", "/skills", "/skill demo"]) {
      expect((await request(line)).status).toBe(403);
    }
  } finally {
    await shutdown(app);
  }
});
