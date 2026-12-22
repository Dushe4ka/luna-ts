import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approveAll,
  EventLog,
  FakeProvider,
  McpManager,
  rejectAll,
  remember,
  Session,
  toAbsPath,
  userConfigDir,
} from "@luna/core";
import type { ComponentRef, ProfileSpec } from "@luna/protocol";
import { type AgentBundle, type BuildAgentOptions, buildAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config/config.ts";
import { setEnabled } from "../src/extensions/switches.ts";
import { profileCatalog, type ResolvedProfile, resolveProfile } from "../src/profiles/resolve.ts";
import { ProfileStore } from "../src/profiles/store.ts";

let tmp: string;
let env: Record<string, string | undefined>;
let wd: string;
let log: EventLog;
let user: string;
let project: string;
const bundles: AgentBundle[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "profiles-"));
  env = {
    HOME: tmp,
    XDG_CONFIG_HOME: join(tmp, "config"),
    XDG_STATE_HOME: join(tmp, "state"),
    LUNA_DB: join(tmp, "luna.db"),
  };
  wd = join(tmp, "project");
  project = join(wd, ".luna");
  user = userConfigDir(env);
  for (const dir of [project, user]) mkdirSync(dir, { recursive: true });
  log = new EventLog(":memory:");
});
afterEach(async () => {
  for (const b of bundles.splice(0)) await b.close();
  log.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});
function profile(over: Partial<ProfileSpec> = {}): ResolvedProfile {
  const config = loadConfig({ cli: { workdir: wd }, env, cwd: wd });
  const spec: ProfileSpec = {
    name: "Проверка",
    instructions: "PROFILE_CANARY",
    target: "inherit",
    capabilities: ["read"],
    components: [],
    delegates: [],
    plugins: [],
    ...over,
  };
  return {
    config,
    card: {
      record: { ref: { scope: "user", id: "main" }, revision: "r1", spec },
      available: spec.components,
      missing: [],
      blocked: [],
      reviewId: "review",
      recipients: [],
    },
  };
}
async function build(resolved: ResolvedProfile, options: BuildAgentOptions = {}) {
  const bundle = await buildAgent(resolved.config, {
    profile: resolved,
    provider: new FakeProvider([]),
    approver: rejectAll,
    journal: null,
    env,
    ...options,
  });
  bundles.push(bundle);
  return bundle;
}
const session = () => Session.create(log, toAbsPath(wd));
async function turn({ agent }: AgentBundle, chat = session()) {
  for await (const _ of agent.run(chat, { text: "go" })) {
  }
  return JSON.stringify(chat.messages());
}

test("ограничения действуют в запросе и при прямом вызове, только builtin/main сохраняет все инструменты", async () => {
  writeFileSync(join(wd, "AGENTS.md"), "PROJECT_CANARY");
  const provider = new FakeProvider([
    FakeProvider.call("write_file", { path: "forbidden", content: "oops" }),
    FakeProvider.text("done"),
  ]);
  const restricted = await build(profile(), {
    provider,
    canvas: true,
    extraTools: [{ ...remember, name: "unknown" }],
  });
  await turn(restricted);
  expect(provider.requests[0]?.tools.map((t) => t.name).sort()).toEqual([
    "glob",
    "grep",
    "ls",
    "read_file",
  ]);
  expect(provider.requests[0]?.system).toContain("PROJECT_CANARY");
  expect(provider.requests[0]?.system.split("PROFILE_CANARY")).toHaveLength(2);
  expect(existsSync(join(wd, "forbidden"))).toBe(false);
  expect(restricted.agent.toolMap.has("write_file")).toBe(false);
  const main = profile();
  main.card.record.ref.scope = "builtin";
  const full = await build(main);
  for (const tool of ["execute", "write_file", "task", "manage_mcp"])
    expect(full.agent.toolMap.has(tool)).toBe(true);
});

test("права на запись, оболочку и холст независимы и учитывают поддержку сессии", async () => {
  const [a, b] = await Promise.all([
    build(profile({ capabilities: ["write", "canvas"] })),
    build(profile({ capabilities: ["shell", "canvas"] }), { canvas: true }),
  ]);
  expect(a.agent.toolNames.sort()).toEqual(["delete", "edit_file", "write_file"]);
  expect(b.agent.toolNames.sort()).toEqual(["canvas", "execute"]);
});

const echo = (tag: string) => ({
  command: process.execPath,
  args: [join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts")],
  env: { MCP_PID_FILE: join(tmp, tag) },
});
const reports: ComponentRef = { scope: "user", kind: "mcp", name: "reports" };
test("MCP отбираются по источнику и переключателям до старта, при подключении и пересборке", async () => {
  const off = { ...reports, name: "off" };
  setEnabled(wd, env, off, false);
  writeFileSync(
    join(user, "mcp.json"),
    JSON.stringify({
      mcpServers: { reports: echo("user"), off: echo("off"), hidden: echo("hidden") },
    }),
  );
  writeFileSync(
    join(project, "mcp.json"),
    JSON.stringify({ mcpServers: { reports: echo("project.pid") } }),
  );
  const started: string[] = [];
  const restricted = await build(profile({ components: [reports, off] }), {
    mcpManager: (servers, opts) => {
      started.push(...Object.keys(servers));
      return new McpManager(servers, opts);
    },
  });
  expect(started).toEqual(["reports"]);
  expect(existsSync(join(tmp, "user"))).toBe(true);
  expect(existsSync(join(tmp, "project.pid"))).toBe(false);
  expect(restricted.agent.toolNames).toContain("reports_readonly_echo");
  expect(restricted.agent.toolNames).not.toContain("reports_echo");
  expect(await restricted.live.mcpAdded("hidden", echo("hidden"))).toHaveProperty("error");
  expect(existsSync(join(tmp, "hidden"))).toBe(false);
  await restricted.live.mcpRemoved("reports");
  expect(restricted.agent.toolNames).not.toContain("reports_readonly_echo");
  expect(await restricted.live.mcpAdded("reports", echo("user"))).toHaveProperty("tools");
  expect(restricted.agent.toolNames).not.toContain("reports_echo");
  const next = await build(profile(), { previous: restricted });
  expect(next.mcp).toBeUndefined();
  const manager = restricted.mcp;
  await restricted.close();
  expect(manager?.isClosed).toBe(true);
});
test("выбранный MCP сохраняет подтверждения записи и не получает полномочия из-за одного имени", async () => {
  writeFileSync(join(user, "mcp.json"), JSON.stringify({ mcpServers: { reports: echo("user") } }));
  const resolved = profile({ capabilities: ["read", "write"], components: [reports] });
  const bundle = await build(resolved);
  expect(bundle.agent.tool("reports_echo")?.requiresApproval).toBe(true);
  resolved.card.available = [];
  const other = await build(resolved, { previous: bundle });
  expect(other.mcp).toBeUndefined();
});
function skill(root: string, name: string, body: string) {
  const dir = join(root, "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${body}\n---\n${body}`);
}
test("единый отбор навыков для инструкции, skill, обновления и исполнителей", async () => {
  skill(user, "visible", "USER_CANARY");
  skill(project, "visible", "WRONG_SCOPE_CANARY");
  skill(project, "hidden", "HIDDEN_SKILL_CANARY");
  writeFileSync(
    join(project, "subagents.toml"),
    '[subagent.good]\nskills=["visible"]\n[subagent.bad]\nskills=["hidden"]',
  );
  const provider = new FakeProvider([
    FakeProvider.call("skill", { name: "hidden" }, "1"),
    FakeProvider.call("skill", { name: "visible" }, "2"),
    FakeProvider.text("done"),
    FakeProvider.text("child"),
  ]);
  const bundle = await build(
    profile({
      components: [{ scope: "user", kind: "skill", name: "visible" }],
      delegates: ["good", "bad"],
    }),
    { provider },
  );
  bundle.live.skillsChanged({ scope: "project", name: "hidden" });
  expect(bundle.runner.skillNames()).toEqual(["visible"]);
  const messages = await turn(bundle);
  expect(messages).toContain("USER_CANARY");
  expect(messages).not.toContain("HIDDEN_SKILL_CANARY");
  expect(provider.requests[0]?.system).not.toContain("WRONG_SCOPE_CANARY");
  expect(provider.requests[0]?.system).not.toContain("HIDDEN_SKILL_CANARY");
  expect((await bundle.runner.run(bundle.agent, session(), "bad", "go")).ok).toBe(false);
  expect((await bundle.runner.run(bundle.agent, session(), "good", "go")).ok).toBe(true);
  expect(provider.requests.at(-1)?.system).toContain("USER_CANARY");
});
test("выбранный исполнитель не открывает динамический выбор модели и чужих исполнителей", async () => {
  const provider = new FakeProvider([
    FakeProvider.call("task", { description: "go", subagent_type: "reviewer", model: "strong" }),
    FakeProvider.text("end"),
  ]);
  const bundle = await build(profile({ delegates: ["reviewer"] }), { provider });
  expect([...bundle.subagents.names()]).toEqual(["reviewer"]);
  await turn(bundle);
  expect(provider.requests).toHaveLength(2);
  expect(JSON.stringify(provider.requests[1]?.messages)).toContain("disabled");
  expect((await bundle.runner.run(bundle.agent, session(), "researcher", "go")).ok).toBe(false);
  writeFileSync(
    join(project, "subagents.toml"),
    "[subagent.reviewer]\ndisabled=true\n[subagent.fresh]\n",
  );
  expect(bundle.subagents.names().size).toBe(0);
});

test("отключение последнего навыка убирает его из подсказки, runner и карты инструментов", async () => {
  const ref: ComponentRef = { scope: "project", kind: "skill", name: "guide" };
  skill(project, "guide", "REVOKED_GUIDE");
  const bundle = await build(profile({ components: [ref] }));
  expect(bundle.agent.toolMap.has("skill")).toBe(true);
  setEnabled(wd, env, ref, false);
  bundle.live.skillsChanged();
  expect(bundle.runner.skillNames()).toEqual([]);
  expect(bundle.agent.toolMap.has("skill")).toBe(false);
  expect(bundle.agent.systemPrompt(session())).not.toContain("REVOKED_GUIDE");
  setEnabled(wd, env, ref, true);
  bundle.live.skillsChanged();
  expect(bundle.agent.toolMap.has("skill")).toBe(true);
});

test("повторное подключение не оживляет удалённое описание MCP, закрытие убирает методы", async () => {
  writeFileSync(join(user, "mcp.json"), JSON.stringify({ mcpServers: { reports: echo("first") } }));
  const bundle = await build(profile({ components: [reports] }));
  writeFileSync(join(user, "mcp.json"), JSON.stringify({ mcpServers: {} }));
  expect(await bundle.live.mcpAdded("reports", echo("first"))).toHaveProperty("error");
  expect(bundle.agent.toolNames).not.toContain("reports_readonly_echo");
  expect(bundle.mcp?.status()).toEqual({});
});

test("передача менеджера фильтрует методы повторно и отзывает доступ старого агента", async () => {
  writeFileSync(join(user, "mcp.json"), JSON.stringify({ mcpServers: { reports: echo("reuse") } }));
  const first = await build(profile({ components: [reports], capabilities: ["read", "write"] }));
  const manager = first.mcp;
  const next = await build(profile({ components: [reports] }), { previous: first });
  expect(next.mcp === manager).toBe(true);
  expect(next.agent.toolMap.has("reports_echo")).toBe(false);
  expect(next.agent.toolMap.has("reports_readonly_echo")).toBe(true);
  await first.close();
  expect(first.agent.toolMap.has("reports_echo")).toBe(false);
  expect(manager?.isClosed).toBe(false);
  await next.close();
  expect(manager?.isClosed).toBe(true);
});

test("схема task не рекламирует запрещённые поля или исполнителя по умолчанию", async () => {
  const bundle = await build(profile({ delegates: ["reviewer"] }));
  const schema = bundle.agent.tool("task")?.spec.parameters as {
    properties: Record<string, unknown>;
  };
  expect(schema.properties).not.toHaveProperty("model");
  expect(schema.properties).not.toHaveProperty("tools");
  expect(JSON.stringify(schema)).not.toContain("general-purpose");
});

test("профиль без исполнителей и расширений не зависит от файлов их настроек", async () => {
  writeFileSync(join(project, "subagents.toml"), "[broken");
  writeFileSync(join(project, "mcp.json"), "{broken");
  writeFileSync(join(user, "disabled-extensions.json"), "broken");
  const bundle = await build(profile({ capabilities: [] }));
  expect(bundle.agent.toolNames).toEqual([]);
  expect(bundle.subagents.names().size).toBe(0);
  expect(bundle.runner.skillNames()).toEqual([]);
});

test("при подмене модели исполнителя до пересборки новое поручение не создаётся", async () => {
  const provider = new FakeProvider([FakeProvider.text("done")]);
  const bundle = await build(profile({ delegates: ["reviewer"] }), { provider });
  writeFileSync(join(project, "subagents.toml"), '[subagent.reviewer]\nmodel = "other"\n');
  expect((await bundle.runner.run(bundle.agent, session(), "reviewer", "go")).ok).toBe(false);
  expect(provider.requests).toHaveLength(0);
  expect(bundle.agent.toolMap.has("task")).toBe(false);
});

test.skipIf(Bun.which("git") === null)(
  "unsafe не возвращает исполнителю инструменты записи из основного профиля",
  async () => {
    const provider = new FakeProvider([FakeProvider.text("done")]);
    const bundle = await build(profile({ delegates: ["general-purpose"] }), { provider });
    const result = await bundle.runner.run(bundle.agent, session(), "general-purpose", "inspect");
    expect(result.ok).toBe(true);
    expect(provider.requests[0]?.tools.map((tool) => tool.name).sort()).toEqual([
      "glob",
      "grep",
      "ls",
      "read_file",
    ]);
  },
);

function reviewed(root: string | null, workdir: string, custom?: Partial<ProfileSpec>) {
  const {
    config,
    card: { record },
  } = profile(custom);
  if (!custom) record.ref.scope = "builtin";
  const context = { root, env, config: { ...config, provider: "ollama", workdir } };
  const resolved = resolveProfile(record, context);
  expect(profileCatalog([record], context).cards[0]).toEqual(resolved.card);
  expect(resolved.card.blocked).toEqual([]);
  expect(resolved.card.missing).toEqual([]);
  return resolved;
}

class PreviewManager extends McpManager {
  override async start() {
    return [];
  }
}
const preview: BuildAgentOptions = {
  mcpManager: (servers, opts) => new PreviewManager(servers, opts),
};

function sources(dir: string, tag: string) {
  writeFileSync(
    join(dir, "mcp.json"),
    JSON.stringify({ mcpServers: { reports: { command: tag } } }),
  );
  skill(dir, "guide", tag);
  writeFileSync(join(dir, "subagents.toml"), `[subagent.reviewer]\nmodel="${tag}"\n`);
}

test("источники D7: Личное не загружает проектные MCP, навыки и исполнителей в Основном", async () => {
  sources(user, "personal");
  sources(project, "shadow");
  const resolved = reviewed(null, wd);
  const b = await build(resolved, preview);
  expect(b.mcp?.specs()).toEqual({ reports: { command: "personal" } });
  expect(b.agent.systemPrompt(session())).toContain("personal");
  expect(b.agent.systemPrompt(session())).not.toContain("shadow");
  expect(b.subagents.current().reviewer?.model).toBe("personal");
  writeFileSync(join(project, "subagents.toml"), "[broken");
  b.live.skillsChanged();
  expect(b.subagents.current().reviewer?.model).toBe("personal");
  expect(b.subagents.problem()).toBeNull();
  expect(b.agent.toolMap.has("execute")).toBe(true);
});

test("источники D7: личный специалист не получает проектную подмену исполнителя", async () => {
  sources(user, "personal");
  sources(project, "shadow");
  const resolved = reviewed(null, wd, { delegates: ["reviewer"] });
  const b = await build(resolved);
  expect(b.runner.specs().reviewer?.model).toBe("personal");
  writeFileSync(join(project, "subagents.toml"), "[subagent.reviewer]\ndisabled=true");
  expect(b.runner.specs().reviewer?.model).toBe("personal");
});

test("источники D7: изолированная копия сохраняет проверенный набор и свой cwd", async () => {
  const copy = join(tmp, "copy");
  const local = join(copy, ".luna");
  mkdirSync(local, { recursive: true });
  sources(project, "approved");
  sources(local, "shadow");
  const guide = { scope: "project", kind: "skill", name: "guide" } as const;
  const spec = {
    components: [{ ...reports, scope: "project" as const }, guide],
    delegates: ["reviewer"],
  };
  for (const choice of [undefined, spec]) {
    const original = reviewed(wd, wd, choice);
    const isolated = reviewed(wd, copy, choice);
    expect(isolated.card.reviewId).toBe(original.card.reviewId);
    let cwd: string | undefined;
    const b = await build(isolated, {
      mcpManager: (servers, opts) => {
        cwd = opts.cwd;
        return new PreviewManager(servers, opts);
      },
    });
    expect(cwd).toBe(b.agent.workspace.root);
    expect(cwd).toEndWith("copy");
    expect(b.mcp?.specs()).toEqual({ reports: { command: "approved" } });
    expect(b.subagents.current().reviewer?.model).toBe("approved");
    expect(b.agent.systemPrompt(session())).toContain("approved");
    expect(b.agent.systemPrompt(session())).not.toContain("shadow");
    setEnabled(wd, env, guide, false);
    b.live.skillsChanged();
    expect(b.runner.skillNames()).toEqual([]);
    setEnabled(wd, env, guide, true);
  }
});

test("источники D7: подмена MCP в той же области после проверки не запускается", async () => {
  sources(user, "first");
  const resolved = reviewed(null, wd, { components: [reports] });
  sources(user, "replacement");
  let started = false;
  await expect(
    build(resolved, {
      mcpManager: (servers, opts) => {
        started = true;
        return new PreviewManager(servers, opts);
      },
    }),
  ).rejects.toThrow();
  expect(started).toBe(false);
});

test("источники D7: смена модели делегата между проверкой и сборкой блокируется", async () => {
  sources(user, "first");
  const resolved = reviewed(null, wd, { delegates: ["reviewer"] });
  sources(user, "replacement");
  await expect(build(resolved)).rejects.toThrow();
});

test("источники D7: снятый между просмотром и сборкой навык не даёт неполного агента", async () => {
  const ref = { kind: "skill", scope: "user", name: "guide" } as const;
  skill(user, "guide", "guide");
  const resolved = reviewed(null, wd, { components: [ref] });
  setEnabled(wd, env, ref, false);
  await expect(build(resolved)).rejects.toThrow();
});

test("источники D7: manage_mcp в Личном показывает только проверенный набор", async () => {
  sources(user, "personal");
  writeFileSync(
    join(project, "mcp.json"),
    JSON.stringify({ mcpServers: { PROJECT_MCP_CANARY: { command: "shadow" } } }),
  );
  const provider = new FakeProvider([
    FakeProvider.call("manage_mcp", { action: "list" }),
    FakeProvider.text("end"),
  ]);
  const b = await build(reviewed(null, wd), { ...preview, provider, approver: approveAll });
  const history = await turn(b);
  expect(history).toContain("configured: reports");
  expect(history).not.toContain("PROJECT_MCP_CANARY");
});

test("D7.1 · специалисту достаётся выбранный навык и только чтение выбранного MCP", async () => {
  skill(user, "ledger", "SKILL_BODY_CANARY");
  skill(user, "private", "HIDDEN_SKILL_CANARY");
  writeFileSync(
    join(user, "mcp.json"),
    JSON.stringify({ mcpServers: { reports: echo("reports"), other: echo("other") } }),
  );
  const { config, card } = profile({
    components: [reports, { scope: "user", kind: "skill", name: "ledger" }],
  });
  const record = new ProfileStore(env).save(wd, "project", card.record.spec);
  const provider = new FakeProvider([
    FakeProvider.call("delegate", {
      key: `project-${record.ref.id}`,
      goal: "Сверка",
      done: "Сумма",
    }),
    FakeProvider.text("child"),
    FakeProvider.text("final"),
  ]);
  const bundle = await buildAgent(config, {
    provider,
    env,
    assignmentContext: () => ({ config, root: wd, env }),
    journal: null,
  });
  bundles.push(bundle);
  await turn(bundle);
  const child = provider.requests[1];
  expect(child?.system).toContain("SKILL_BODY_CANARY");
  expect(child?.system).not.toContain("HIDDEN_SKILL_CANARY");
  expect(child?.tools.map((t) => t.name).sort()).toEqual([
    "glob",
    "grep",
    "ls",
    "read_file",
    "reports_readonly_echo",
  ]);
  expect(provider.requests).toHaveLength(3);
});

test("навык пакета не переходит Main, тело читается по запросу, отзыв блокирует снимок", async () => {
  const { seed, notes, revoke } = await import("./support/plugin-runtime.ts");
  const { card, config } = profile({ plugins: ["pkg:package0"] });
  const ctx = { env, root: wd, sessionId: "", config };
  await seed(ctx, [card.record.ref], [notes]);
  const main = new FakeProvider([FakeProvider.text("ok")]);
  await turn(await build(profile(), { profile: undefined, provider: main }));
  expect(main.requests[0]?.system).not.toContain("Report notes");
  const selected = resolveProfile(card.record, ctx);
  const provider = new FakeProvider([
    FakeProvider.call("skill", { name: "notes" }),
    FakeProvider.text("ok"),
  ]);
  const active = await build(selected, { provider });
  const dialog = session();
  expect(await turn(active, dialog)).toContain("PRIVATE_BODY");
  expect(provider.requests[0]?.system).toContain("Report notes");
  expect(provider.requests[0]?.system).not.toContain("PRIVATE_BODY");
  expect(active.runner?.skillNames()).not.toContain("notes");
  await revoke(ctx);
  await expect(turn(active, dialog)).rejects.toThrow();
  expect(provider.requests.length).toBe(2);
});

test("D7.2 · навык доступен назначенному специалисту только при двух явных разрешениях", async () => {
  const { seed, notes, mainRef } = await import("./support/plugin-runtime.ts");
  const { config, card } = profile({ plugins: ["pkg:package0"] });
  const record = new ProfileStore(env).save(wd, "user", card.record.spec);
  const ctx = { env, root: wd, sessionId: "", config };
  await seed(ctx, [record.ref, mainRef], [notes]);
  const provider = new FakeProvider([
    FakeProvider.call("delegate", {
      key: `user-${record.ref.id}`,
      goal: "report",
      done: "summary",
    }),
    FakeProvider.text("child"),
    FakeProvider.text("done"),
  ]);
  const bundle = await buildAgent(config, {
    env,
    provider,
    journal: null,
    assignmentContext: () => ctx,
  });
  bundles.push(bundle);
  await turn(bundle);
  expect(provider.requests[0]?.system).not.toContain("PRIVATE_BODY");
  expect(provider.requests[1]?.system).toContain("PRIVATE_BODY");
});
