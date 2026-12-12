import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveAll, EventLog, FakeProvider, Session, toAbsPath, transportOf } from "@luna/core";
import { buildAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config/config.ts";
import { applyExtension, extensionItems } from "../src/extensions/desktop.ts";
import { addMcpServer, loadMcp, mcpFiles } from "../src/extensions/mcp.ts";

import { makeExtensionTools } from "../src/extensions/tools.ts";

let root: string;
let env: Record<string, string>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "desktop-ext-"));
  env = {
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    TOKEN: "fixture-secret",
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const toggle = {
  action: "toggle",
  scope: "project",
  name: "demo",
  kind: "mcp",
  enabled: false,
} as const;
const connect = {
  action: "connect",
  scope: "project",
  name: "demo",
  mode: "command",
  value: 'missing-tool --flag "two words"',
} as const;

test("shadowing survives disable, settings survive re-enable, projects are isolated", async () => {
  addMcpServer("demo", { command: "user" }, { workdir: root, env });
  const spec = { command: "project", args: ["private-arg"], env: { KEY: `\${TOKEN}` } };
  addMcpServer("demo", spec, { workdir: root, env, project: true });
  const file = mcpFiles(root, env)[1];
  const original = readFileSync(file, "utf8");
  expect(loadMcp(root, env).demo?.command).toBe("project");
  await expect(applyExtension(root, env, connect, false)).rejects.toThrow();
  await applyExtension(root, env, toggle, false);
  const list = extensionItems(root, env);
  expect(list.map((i) => [i.scope, i.enabled, i.shadowed])).toEqual([
    ["user", true, true],
    ["project", false, false],
  ]);
  expect(JSON.stringify(list)).not.toMatch(/private-arg|TOKEN|fixture-secret/);
  expect(loadMcp(root, env)).toEqual({});
  const other = join(root, "other");
  mkdirSync(other);
  addMcpServer("demo", spec, { workdir: other, env, project: true });
  expect(loadMcp(other, env).demo?.command).toBe("project");
  await applyExtension(root, env, { ...toggle, enabled: true }, false);
  expect(loadMcp(root, env).demo?.env).toEqual({ KEY: "fixture-secret" });
  expect(readFileSync(file, "utf8")).toBe(original);
});

test("connect stores argv and addresses without executing anything", async () => {
  await applyExtension(root, env, connect, true);
  await applyExtension(
    root,
    env,
    { ...connect, name: "local", mode: "fastmcp", value: "my file.py" },
    true,
  );
  expect(loadMcp(root, env)).toMatchObject({
    demo: { command: "missing-tool", args: ["--flag", "two words"] },
    local: { command: "fastmcp", args: ["run", "my file.py"] },
  });
});

test("глобальный FastMCP сохраняет путь к скрипту исходного проекта", async () => {
  const other = join(root, "other");
  mkdirSync(other);
  await applyExtension(
    root,
    env,
    {
      ...connect,
      scope: "user",
      mode: "fastmcp",
      value: "./my file.py",
    },
    true,
  );
  expect(loadMcp(other, env).demo?.args).toEqual(["run", join(root, "my file.py")]);
});

test("URL round-trips as an HTTP transport without connecting", async () => {
  await applyExtension(
    root,
    env,
    { ...connect, name: "api", mode: "url", value: "https://example.invalid/?token=private" },
    false,
  );
  const api = loadMcp(root, env).api;
  if (!api) throw new Error("missing server");
  expect(transportOf("api", api)).toBe("http");
  expect(api).toEqual({ type: "http", url: "https://example.invalid/?token=private" });
  expect(JSON.stringify(extensionItems(root, env))).not.toContain("private");
  await expect(
    applyExtension(
      root,
      env,
      { ...connect, name: "bad", mode: "url", value: "file:///private" },
      false,
    ),
  ).rejects.toThrow("Cannot change extension");
  await expect(applyExtension(root, env, { ...toggle, name: "absent" }, true)).rejects.toThrow();
});

test("offline local install, no overwrite, disabled skills absent from prompt and calls, no MCP start", async () => {
  const install = { action: "install", scope: "project", value: "./demo" } as const;
  await expect(
    applyExtension(root, env, { ...install, value: "owner/repo" }, true),
  ).rejects.toThrow("offline");
  const source = join(root, "demo");
  mkdirSync(source);
  const skill = (label: string) =>
    writeFileSync(
      join(source, "SKILL.md"),
      `---\nname: demo\ndescription: ${label}\n---\nprivate-body`,
    );
  skill("user-label");
  await applyExtension(root, env, { ...install, scope: "user" }, true);
  skill("project-label");
  await applyExtension(root, env, install, true);
  skill("changed-label");
  await expect(applyExtension(root, env, install, true)).rejects.toThrow();
  expect(readFileSync(join(root, ".luna/skills/demo/SKILL.md"), "utf8")).toContain("project-label");
  expect(extensionItems(root, env)[0]?.shadowed).toBe(true);
  await applyExtension(root, env, connect, true);
  await applyExtension(root, env, toggle, true);
  await applyExtension(root, env, { ...toggle, kind: "skill" }, true);
  const provider = new FakeProvider([
    FakeProvider.call("skill", { name: "demo" }),
    FakeProvider.text("ok"),
  ]);
  const config = { ...loadConfig({ env, cwd: root }), workdir: root };
  const bundle = await buildAgent(config, {
    env,
    provider,
    approver: approveAll,
    mcpManager: () => {
      throw new Error("unexpected MCP start");
    },
  });
  const log = new EventLog(":memory:");
  try {
    const session = Session.open(log, log.create(toAbsPath(root)));
    for await (const _ of bundle.agent.run(session, { text: "test" })) {
    }
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]?.system).not.toMatch(/user-label|project-label/);
    expect(JSON.stringify(provider.requests[1])).not.toContain("private-body");
    await applyExtension(root, env, { ...toggle, kind: "skill", enabled: true }, true);
    expect(bundle.agent.systemPrompt(session)).not.toContain("project-label");
    const fresh = await buildAgent(config, { env, provider });
    try {
      expect(fresh.agent.systemPrompt(session)).toContain("project-label");
    } finally {
      await fresh.close();
    }
  } finally {
    await bundle.close();
    log.close();
  }
});

test("manage_mcp cannot hot-start a user server hidden by a disabled project server", async () => {
  await applyExtension(root, env, connect, true);
  await applyExtension(root, env, toggle, true);
  const provider = new FakeProvider([
    FakeProvider.call("manage_mcp", {
      action: "add",
      name: "demo",
      command: "missing-user-server",
    }),
    FakeProvider.text("done"),
  ]);
  let starts = 0;
  const bundle = await buildAgent(
    { ...loadConfig({ env, cwd: root }), workdir: root },
    {
      env,
      provider,
      approver: approveAll,
      mcpManager: () => {
        starts++;
        throw new Error("unexpected start");
      },
    },
  );
  const log = new EventLog(":memory:");
  try {
    const session = Session.open(log, log.create(toAbsPath(root)));
    for await (const _ of bundle.agent.run(session, { text: "test" })) {
    }
    expect(starts).toBe(0);
    expect(extensionItems(root, env).find((i) => i.scope === "user")?.shadowed).toBe(true);
    expect(loadMcp(root, env)).toEqual({});
    expect(JSON.stringify(provider.requests[1])).toContain("shadowed");
  } finally {
    await bundle.close();
    log.close();
  }
});

test("a Desktop install from ~/ waits for rebuild even when save_skill refreshes the prompt", async () => {
  const home = join(root, "home");
  env.HOME = home;
  mkdirSync(join(home, "later"), { recursive: true });
  writeFileSync(
    join(home, "later", "SKILL.md"),
    "---\nname: later\ndescription: desktop-label\n---\ndesktop-body",
  );
  const provider = new FakeProvider([
    FakeProvider.call("save_skill", { name: "now", description: "tool-label", body: "tool-body" }),
    FakeProvider.call("manage_skills", { action: "list" }),
    FakeProvider.call("skill", { name: "later" }, "late"),
    FakeProvider.call("skill", { name: "now" }, "now"),
    FakeProvider.call("install_fixture", { action: "add", source: "owner/hot" }, "install"),
    FakeProvider.call("skill", { name: "hot" }, "read"),
    FakeProvider.text("done"),
  ]);
  const config = { ...loadConfig({ env, cwd: root }), workdir: root };
  const bundle = await buildAgent(config, { env, provider, approver: approveAll });
  const log = new EventLog(":memory:");
  try {
    const session = Session.open(log, log.create(toAbsPath(root)));
    // Подменён только git clone. Горячее подключение выполняет настоящий инструмент.
    const manage = makeExtensionTools(bundle.live, {
      env,
      skillRunner: async (argv) => {
        const dest = argv.at(-1);
        if (!dest) throw new Error("missing clone destination");
        mkdirSync(dest);
        writeFileSync(
          join(dest, "SKILL.md"),
          "---\nname: hot\ndescription: hot-label\n---\nhot-body",
        );
        return { exitCode: 0, output: "", timedOut: false, truncated: false, aborted: false };
      },
    }).find((tool) => tool.name === "manage_skills");
    if (!manage) throw new Error("missing manage_skills");
    const original = manage.invoke.bind(manage);
    bundle.agent.addTools([
      {
        ...manage,
        name: "install_fixture",
        spec: { ...manage.spec, name: "install_fixture" },
        invoke: original,
      },
    ]);
    let installed = false;
    for await (const event of bundle.agent.run(session, { text: "test" })) {
      if (!installed && event.event === "tool_started") {
        await applyExtension(
          root,
          env,
          { action: "install", scope: "project", value: "~/later" },
          true,
        );
        installed = true;
      }
    }
    expect(installed).toBe(true);
    expect(provider.requests[1]?.system).toContain("tool-label");
    expect(JSON.stringify(provider.requests[2])).not.toContain("later (project)");
    expect(JSON.stringify(provider.requests)).not.toMatch(/desktop-label|desktop-body/);
    expect(JSON.stringify(provider.requests[4])).toContain("tool-body");
    expect(provider.requests[5]?.system).toContain("hot-label");
    expect(JSON.stringify(provider.requests[6])).toContain("hot-body");
    const fresh = await buildAgent(config, { env, provider });
    try {
      expect(fresh.agent.systemPrompt(session)).toContain("desktop-label");
    } finally {
      await fresh.close();
    }
  } finally {
    await bundle.close();
    log.close();
  }
});

test("manage_skills removes only the visible scope and never falls back to hidden copies", async () => {
  for (const name of ["visible", "disabled"]) {
    const source = join(root, name);
    mkdirSync(source);
    for (const scope of ["user", "project"] as const) {
      writeFileSync(
        join(source, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${scope}-${name}\n---\nbody`,
      );
      await applyExtension(root, env, { action: "install", scope, value: source }, true);
    }
  }
  await applyExtension(root, env, { ...toggle, kind: "skill", name: "disabled" }, true);
  const provider = new FakeProvider([
    FakeProvider.call("manage_skills", { action: "list" }, "before"),
    FakeProvider.call("manage_skills", { action: "remove", name: "visible" }, "remove"),
    FakeProvider.call("manage_skills", { action: "remove", name: "disabled" }, "hidden"),
    FakeProvider.call("manage_skills", { action: "list" }, "after"),
    FakeProvider.text("done"),
  ]);
  const config = { ...loadConfig({ env, cwd: root }), workdir: root };
  const bundle = await buildAgent(config, { env, provider, approver: approveAll });
  const log = new EventLog(":memory:");
  try {
    const session = Session.open(log, log.create(toAbsPath(root)));
    const results: boolean[] = [];
    for await (const event of bundle.agent.run(session, { text: "test" })) {
      if (event.event === "tool_finished") results.push(event.ok);
    }
    expect(JSON.stringify(provider.requests[1])).toContain("installed: visible (project)");
    expect(results).toEqual([true, true, false, true]);
    expect(JSON.stringify(provider.requests[4])).toContain("installed: visible (user)");
    expect(extensionItems(root, env).map((item) => [item.name, item.scope])).toEqual([
      ["disabled", "user"],
      ["visible", "user"],
      ["disabled", "project"],
    ]);
  } finally {
    await bundle.close();
    log.close();
  }
});
