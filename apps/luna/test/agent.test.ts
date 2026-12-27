import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import {
  type Approver,
  approveAll,
  DockerSandbox,
  EventLog,
  estimateTokens,
  FakeProvider,
  GatedProvider,
  LocalSandbox,
  type ModelRequest,
  ProviderError,
  RateGate,
  rejectAll,
  Session,
  toAbsPath,
} from "@luna/core";
import type { ApprovalRequest, ToolResultBlock, TurnEvent } from "@luna/protocol";
import { type AgentBundle, buildAgent } from "../src/agent.ts";
import { type LunaConfig, loadConfig } from "../src/config/config.ts";
import { LunaConfigError } from "../src/config/credentials.ts";
import { LUNA_SYSTEM_PROMPT } from "../src/prompts.ts";

const POSIX = process.platform !== "win32";

let tmp: string;
let cfgHome: string;
let env: Record<string, string | undefined>;
let log: EventLog;
/** Одна `Session` на id в тесте: состояние инструментов живёт между ходами. */
const sessions = new Map<string, Session>();
const sessionFor = (id: string): Session => {
  let s = sessions.get(id);
  if (!s) {
    s = Session.open(log, id);
    sessions.set(id, s);
  }
  return s;
};
const bundles: AgentBundle[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "агент-"));
  cfgHome = mkdtempSync(join(tmpdir(), "агент-cfg-"));
  env = { XDG_CONFIG_HOME: cfgHome, HOME: cfgHome };
  log = new EventLog(":memory:");
  sessions.clear();
});
afterEach(async () => {
  for (const b of bundles.splice(0)) await b.close();
  log.close();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(cfgHome, { recursive: true, force: true });
});

function config(over: Partial<LunaConfig> = {}): LunaConfig {
  return { ...loadConfig({ env, cwd: tmp }), workdir: tmp, ...over };
}

async function build(
  over: Partial<LunaConfig>,
  provider: FakeProvider,
  opts: { planFlag?: () => boolean; approver?: Approver; onWarn?: (s: string) => void } = {},
): Promise<AgentBundle> {
  const bundle = await buildAgent(config(over), { provider, env, ...opts });
  bundles.push(bundle);
  return bundle;
}

async function turn(bundle: AgentBundle, sessionId: string, text = "go"): Promise<TurnEvent[]> {
  const events: TurnEvent[] = [];
  for await (const e of bundle.agent.run(sessionFor(sessionId), { text })) events.push(e);
  return events;
}

const session = () => log.create(toAbsPath(tmp));

/** Все результаты инструментов сессии по порядку. */
function results(sessionId: string): ToolResultBlock[] {
  return log
    .records(sessionId)
    .filter((r) => r.type === "tool_results")
    .flatMap((r) => (r.payload.message as { content: ToolResultBlock[] }).content);
}

const resultText = (r: ToolResultBlock | undefined) =>
  (r?.content ?? []).map((p) => (p.type === "text" ? p.text : "")).join("");

const details = (events: TurnEvent[]) =>
  events.flatMap((e) => (e.event === "tool_finished" ? [e.detail] : [])).join(" | ");

describe("buildAgent", () => {
  test("the agent has Luna's tools, prompt and policy", async () => {
    writeFileSync(join(tmp, "AGENTS.md"), "Use uv.");
    const bundle = await build({ model: "m" }, new FakeProvider([]));
    const names = new Set(bundle.agent.toolNames);
    for (const name of [
      "ls",
      "read_file",
      "write_file",
      "edit_file",
      "delete",
      "glob",
      "grep",
      "execute",
      "write_todos",
      "remember",
      "save_skill",
      "skill",
      "manage_mcp",
      "manage_skills",
      "web_search",
    ]) {
      expect(names.has(name)).toBe(true);
    }
    const prompt = bundle.agent.systemPrompt(sessionFor(session()));
    expect(prompt).toContain("You are Luna");
    expect(prompt).toContain("Use uv.");
    for (const name of [
      "remember",
      "save_skill",
      "manage_mcp",
      "manage_skills",
      "write_file",
      "execute",
    ]) {
      expect(bundle.agent.policy.approvalTools.has(name)).toBe(true);
    }
    expect(bundle.agent.policy.workspace?.root).toBe(toAbsPath(realpathSync(tmp)));
  });

  test("the Luna prompt is the Python text verbatim", () => {
    expect(LUNA_SYSTEM_PROMPT.startsWith("You are Luna, a calm CLI coding companion.")).toBe(true);
    expect(LUNA_SYSTEM_PROMPT.endsWith("substring that might match more than once.\n")).toBe(true);
    expect(LUNA_SYSTEM_PROMPT.split("\n")).toHaveLength(37);
    // sha256 строки Python `LUNA_SYSTEM_PROMPT` с одной заменой (решение 2026-12-06): «, then
    // tell them to run `/reload` to activate what you added» → «; what you add is available
    // right away, in this same turn»
    expect(LUNA_SYSTEM_PROMPT).toContain(
      "`manage_mcp`; what you add is available right away, in this same turn.",
    );
    expect(LUNA_SYSTEM_PROMPT).not.toContain("/reload");
    expect(createHash("sha256").update(LUNA_SYSTEM_PROMPT).digest("hex")).toBe(
      "c858e0cc9c6d67dc85266e9093c5383a1a518e53b4cfff1e1a89ccc979954f55",
    );
  });

  test("a write asks for approval unless yolo", async () => {
    const script = () => [
      FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }),
      FakeProvider.text("done"),
    ];
    const asked: ApprovalRequest[] = [];
    const approver: Approver = async (request, signal) => {
      asked.push(request);
      return approveAll(request, signal);
    };
    const bundle = await build({ model: "m" }, new FakeProvider(script()), { approver });
    const events = await turn(bundle, session());
    expect(events.some((e) => e.event === "approval_needed")).toBe(true);
    expect(asked.map((r) => r.name)).toEqual(["write_file"]);
    expect(readFileSync(join(tmp, "a.txt"), "utf8")).toBe("x");

    rmSync(join(tmp, "a.txt"));
    const yolo = await build({ model: "m", yolo: true }, new FakeProvider(script()), {
      approver: rejectAll,
    });
    const quiet = await turn(yolo, session());
    expect(quiet.some((e) => e.event === "approval_needed")).toBe(false);
    expect(quiet.at(-1)?.event).toBe("turn_done");
    expect(readFileSync(join(tmp, "a.txt"), "utf8")).toBe("x");
  });

  test("legacy CLI yolo allows a project write but asks before deleting and stays scoped", async () => {
    const cfg = loadConfig({ env, cwd: tmp, cli: { yolo: true } });
    const asked: string[] = [];
    const bundle = await build(
      { access: cfg.access, yolo: cfg.yolo },
      new FakeProvider([
        FakeProvider.call("write_file", { file_path: "a.txt", content: "keep" }, "w"),
        FakeProvider.call("delete", { file_path: "a.txt" }, "d"),
        FakeProvider.text("done"),
      ]),
      {
        approver: async (request) => {
          asked.push(request.name);
          return { type: "reject" };
        },
      },
    );
    expect(bundle.agent.policy.level).toBe("auto");
    expect(() => bundle.agent.policy.workspace?.resolve("../other.txt")).toThrow(
      /outside the project/,
    );
    const id = session();
    await turn(bundle, id);
    expect(asked).toEqual(["delete"]);
    expect(results(id).map((r) => r.is_error)).toEqual([false, true]);
    expect(readFileSync(join(tmp, "a.txt"), "utf8")).toBe("keep");
  });

  test("auto asks about all extension tools registered by buildAgent", async () => {
    const { agent } = await build({ access: "auto" }, new FakeProvider([]));
    for (const name of ["manage_mcp", "manage_skills", "save_skill", "remember"]) {
      const tool = agent.tool(name);
      if (!tool) throw new Error(`missing extension tool: ${name}`);
      expect(agent.policy.check(tool, {})).toMatchObject({ action: "ask", request: { name } });
    }
  });

  test("remember and save_skill ask in ask and legacy yolo, but run without approval in full", async () => {
    const script = () => [
      FakeProvider.call("remember", { kind: "failures", topic: "t", note: "n" }, "r"),
      FakeProvider.call("save_skill", { name: "s", description: "d", body: "b" }, "s"),
      FakeProvider.text("done"),
    ];
    for (const yolo of [false, true]) {
      const asked: string[] = [];
      const approver: Approver = async (request) => {
        asked.push(request.name);
        return { type: "reject" };
      };
      const bundle = await build({ yolo }, new FakeProvider(script()), { approver });
      await turn(bundle, session());
      expect(asked).toEqual(["remember", "save_skill"]);
      expect(existsSync(join(tmp, ".luna", "memory", "failures.md"))).toBe(false);
      expect(existsSync(join(tmp, ".luna", "skills", "s"))).toBe(false);
    }

    const full = await build({ access: "full" }, new FakeProvider(script()), {
      approver: rejectAll,
    });
    const events = await turn(full, session());
    expect(events.some((e) => e.event === "approval_needed")).toBe(false);
    expect(existsSync(join(tmp, ".luna", "memory", "failures.md"))).toBe(true);
    expect(existsSync(join(tmp, ".luna", "skills", "s", "SKILL.md"))).toBe(true);
  });

  test("the plan flag blocks writes", async () => {
    const flag = { on: true };
    const bundle = await build(
      { model: "m", yolo: true },
      new FakeProvider([
        FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }),
        FakeProvider.text("ok"),
      ]),
      { planFlag: () => flag.on },
    );
    const id = session();
    await turn(bundle, id);
    expect(existsSync(join(tmp, "a.txt"))).toBe(false);
    expect(resultText(results(id)[0])).toContain("plan mode");
  });

  test("roles and command hooks come from the config", async () => {
    const bundle = await build(
      {
        model: "big",
        roles: { fast: "small", summarize: "small" },
        hooks: [{ event: "pre_tool", match: "execute", command: "exit 2" }],
        access: "full",
      },
      new FakeProvider([
        FakeProvider.call("execute", { command: "echo hi" }),
        FakeProvider.text("ok"),
      ]),
    );
    const fake = new FakeProvider([]);
    expect(bundle.agent.roles?.get("fast", fake, "big").model).toBe("small");
    const id = session();
    await turn(bundle, id);
    expect(results(id)[0]?.is_error).toBe(true);
  });

  test("the build runs offline with a fake provider", async () => {
    const bundle = await build({}, new FakeProvider([FakeProvider.text("hello luna")]));
    const id = session();
    const events = await turn(bundle, id, "hi");
    expect(events.at(-1)?.event).toBe("turn_done");
    const last = log.records(id).findLast((r) => r.type === "assistant");
    expect(JSON.stringify(last?.payload.message)).toContain("hello luna");
    expect(bundle.agent.model).toBe("fake-model");
  });

  test("offline context recovery uses the configured summary role and the original main model", async () => {
    const fake = new FakeProvider([
      FakeProvider.text("first"),
      [
        new ProviderError(
          "request (102010 tokens) exceeds the available context size (88832 tokens)",
          "context_length",
        ),
      ],
      FakeProvider.text("short history"),
      FakeProvider.text("done"),
    ]);
    const bundle = await build(
      {
        model: "custom-model",
        roles: { summarize: "small" },
        pricing: { small: { window: 8192 } },
        maxTokens: 4000,
      },
      fake,
    );
    const id = session();
    await turn(bundle, id, "x".repeat(250_000));
    const events = await turn(bundle, id, "next");
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(fake.requests.map((r) => r.model)).toEqual([
      "custom-model",
      "custom-model",
      "small",
      "custom-model",
    ]);
    const rejected = fake.requests[1] as ModelRequest;
    const summary = fake.requests[2] as ModelRequest;
    expect(estimateTokens(summary) + (summary.maxTokens ?? 0)).toBeLessThan(8192);
    expect(summary.tools).toEqual([]);
    const retry = fake.requests[3] as ModelRequest;
    expect(retry.tools).toEqual(rejected.tools);
    expect(retry.maxTokens).toBe(4000);
    expect(estimateTokens(retry)).toBeLessThan(estimateTokens(rejected) / 2);
  });

  test("full runs writes, edits, deletion and shell commands without approval", async () => {
    writeFileSync(join(tmp, "old.txt"), "bye");
    const bundle = await build(
      { access: "full" },
      new FakeProvider([
        FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }, "1"),
        FakeProvider.call(
          "edit_file",
          { file_path: "a.txt", old_string: "x", new_string: "y" },
          "2",
        ),
        FakeProvider.call("delete", { file_path: "old.txt" }, "3"),
        FakeProvider.call("execute", { command: "echo ran > ran.txt" }, "4"),
        FakeProvider.text("done"),
      ]),
    );
    const events = await turn(bundle, session());
    expect(events.some((e) => e.event === "approval_needed")).toBe(false);
    expect(readFileSync(join(tmp, "a.txt"), "utf8")).toBe("y");
    expect(existsSync(join(tmp, "old.txt"))).toBe(false);
    expect(existsSync(join(tmp, "ran.txt"))).toBe(true);
  });

  test("AGENTS.md and Luna memory reach the system prompt", async () => {
    writeFileSync(join(tmp, "AGENTS.md"), "Always run uv sync first.");
    mkdirSync(join(tmp, ".luna", "memory"), { recursive: true });
    writeFileSync(
      join(tmp, ".luna", "memory", "failures.md"),
      "Tried pinning httpx 0.26: breaks sse.",
    );
    const bundle = await build({}, new FakeProvider([]));
    const prompt = bundle.agent.systemPrompt(sessionFor(session()));
    expect(prompt).toContain("Always run uv sync first.");
    expect(prompt).toContain("Tried pinning httpx 0.26: breaks sse.");
  });

  test("the system prompt is rebuilt for every request", async () => {
    const fake = new FakeProvider([FakeProvider.text("one"), FakeProvider.text("two")]);
    const bundle = await build({}, fake);
    const id = session();
    await turn(bundle, id);
    writeFileSync(join(tmp, "AGENTS.md"), "Late instructions.");
    await turn(bundle, id);
    expect(fake.requests[0]?.system).not.toContain("Late instructions.");
    expect(fake.requests[1]?.system).toContain("Late instructions.");
  });

  for (const [name, call] of [
    ["write", FakeProvider.call("write_file", { file_path: "a.py", content: "replaced\n" }, "w")],
    [
      "edit",
      FakeProvider.call(
        "edit_file",
        { file_path: "./a.py", old_string: "original", new_string: "x" },
        "e",
      ),
    ],
    ["delete", FakeProvider.call("delete", { file_path: "/a.py" }, "d")],
  ] as const) {
    test(`a ${name} after an external change is blocked`, async () => {
      const p = join(tmp, "a.py");
      writeFileSync(p, "original\nsecond\n");
      const bundle = await build(
        { yolo: true },
        new FakeProvider([
          FakeProvider.call("read_file", { file_path: "a.py" }, "r"),
          FakeProvider.text("read"),
          call,
          FakeProvider.text("done"),
        ]),
        { approver: rejectAll },
      );
      const id = session();
      await turn(bundle, id, "read it");
      writeFileSync(p, "original\nMODIFIED by hand\n");
      const events = await turn(bundle, id, "now change it");
      expect(details(events)).toContain("changed on disk");
      expect(readFileSync(p, "utf8")).toBe("original\nMODIFIED by hand\n");
    });
  }

  test("a broken project rules file fails the build", async () => {
    mkdirSync(join(tmp, ".luna"));
    writeFileSync(join(tmp, ".luna", "permissions.toml"), 'deny = ["execute:rm *"\n');
    const err = await buildAgent(config(), {
      provider: new FakeProvider([FakeProvider.text("x")]),
      env,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LunaConfigError);
    expect((err as Error).message).toContain("permissions.toml");
  });

  test("a broken user rules file fails the build", async () => {
    const resolved = config(); // конфиг прочитан раньше, чем файл сломался
    mkdirSync(join(cfgHome, "luna"), { recursive: true });
    writeFileSync(join(cfgHome, "luna", "config.toml"), "[permissions\n");
    const err = await buildAgent(resolved, { provider: new FakeProvider([]), env }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LunaConfigError);
    expect((err as Error).message).toContain("config.toml");
  });

  for (const roles of [{ fsat: "small" }, { fast: "small", planing: "x" }]) {
    test(`an unknown model role is a config error (${Object.keys(roles).join(",")})`, async () => {
      const err = await buildAgent(config({ model: "big", roles: roles as LunaConfig["roles"] }), {
        provider: new FakeProvider([]),
        env,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LunaConfigError);
      const text = (err as Error).message;
      expect(text).toContain(Object.keys(roles).find((k) => k !== "fast") as string);
      expect(text).toContain("fast, plan, vision, summarize");
    });
  }

  test("a misspelt provider prefix of a role is an error", async () => {
    const err = await buildAgent(config({ model: "big", roles: { fast: "opnai:gpt-5-mini" } }), {
      provider: new FakeProvider([]),
      env,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LunaConfigError);
    expect((err as Error).message).toContain("openai");
  });

  test("a colon in a model id is still a model id", async () => {
    const bundle = await build(
      { model: "big", roles: { fast: "llama3:8b" } },
      new FakeProvider([]),
    );
    expect(bundle.agent.roles?.get("fast", new FakeProvider([]), "big").model).toBe("llama3:8b");
  });

  for (const target of ["mixtral:8x7b", "llama:7b", "qwen:7b-chat"]) {
    test(`ollama-style model id ${target} is not a provider typo`, async () => {
      const bundle = await build({ model: "big", roles: { fast: target } }, new FakeProvider([]));
      expect(bundle.agent.roles?.get("fast", new FakeProvider([]), "big").model).toBe(target);
    });
  }

  test("the ignored [agent] extra warning is shown once per process", async () => {
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      await build({ model: "big", ignoredExtra: true }, new FakeProvider([]), {
        onWarn: (s) => seen.push(s),
      });
    }
    expect(seen.filter((w) => w.includes("[agent] extra"))).toEqual([
      "[agent] extra is no longer used (it held LangChain model kwargs); " +
        "use temperature, max_tokens and reasoning",
    ]);
  });

  test("the ignored [agent] extra warning is per workdir", async () => {
    const seen: string[] = [];
    for (const name of ["a", "b", "a", "b"]) {
      mkdirSync(join(tmp, name), { recursive: true });
      await build(
        { model: "big", ignoredExtra: true, workdir: join(tmp, name) },
        new FakeProvider([]),
        {
          onWarn: (s) => seen.push(s),
        },
      );
    }
    expect(seen.filter((w) => w.includes("[agent] extra"))).toHaveLength(2);
  });

  test("a project skill overrides a user skill and the index reaches the prompt", async () => {
    const skill = (root: string, description: string, body: string) => {
      mkdirSync(join(root, "sql"), { recursive: true });
      writeFileSync(
        join(root, "sql", "SKILL.md"),
        `---\nname: sql\ndescription: ${description}\n---\n${body}\n`,
      );
    };
    skill(join(cfgHome, "luna", "skills"), "user SQL", "User body.");
    skill(join(tmp, ".luna", "skills"), "project SQL", "Use CTEs.");
    const fake = new FakeProvider([
      FakeProvider.call("skill", { name: "sql" }),
      FakeProvider.text("ok"),
    ]);
    const bundle = await build({}, fake);
    const id = session();
    await turn(bundle, id);
    expect(fake.requests[0]?.system).toContain("- sql: project SQL");
    expect(fake.requests[0]?.system).not.toContain("user SQL");
    expect(resultText(results(id)[0])).toContain("Use CTEs.");
  });

  test("save_skill writes user skills under the config dir", async () => {
    const bundle = await build(
      { access: "full" },
      new FakeProvider([
        FakeProvider.call("save_skill", { name: "u", description: "d", body: "b", project: false }),
        FakeProvider.text("ok"),
      ]),
    );
    await turn(bundle, session());
    expect(existsSync(join(cfgHome, "luna", "skills", "u", "SKILL.md"))).toBe(true);
    expect(existsSync(join(tmp, ".luna", "skills", "u"))).toBe(false);
  });

  test("the local sandbox passes only pass_env secrets", async () => {
    const bundle = await build({ executePassEnv: ["GITHUB_TOKEN"] }, new FakeProvider([]));
    expect(bundle.agent.sandbox).toBeInstanceOf(LocalSandbox);
    expect((bundle.agent.sandbox as LocalSandbox).envPassthrough).toEqual(["GITHUB_TOKEN"]);
  });

  test.skipIf(!POSIX)("a docker sandbox from the config is closed with the bundle", async () => {
    const bin = mkdtempSync(join(tmpdir(), "агент-bin-"));
    const dockerLog = join(bin, "docker.log");
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh
printf '%s\\n' "$*" >> '${dockerLog}'
case "$1" in
  run) echo cid123 ;;
  exec)
    while [ "$#" -gt 0 ] && [ "$1" != cid123 ]; do shift; done
    shift
    exec /bin/sh -c "$3" ;;
esac
`,
    );
    chmodSync(join(bin, "docker"), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath ?? ""}`;
    try {
      const bundle = await buildAgent(
        config({
          access: "full",
          sandbox: "docker",
          sandboxImage: "img:7",
          sandboxNetwork: "bridge",
        }),
        {
          provider: new FakeProvider([
            FakeProvider.call("execute", { command: "echo inside" }),
            FakeProvider.text("ok"),
          ]),
          env,
        },
      );
      expect(bundle.agent.sandbox).toBeInstanceOf(DockerSandbox);
      await turn(bundle, session());
      await bundle.close();
      const lines = readFileSync(dockerLog, "utf8").split("\n").filter(Boolean);
      expect(lines[0]).toContain("--network bridge");
      expect(lines[0]).toContain("img:7 sleep infinity");
      expect(lines.at(-1)).toBe("rm -f cid123");
    } finally {
      process.env.PATH = savedPath;
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("buildAgent: process rate gate", () => {
  test("the main, role and summarize providers go through the shared gate", async () => {
    const gate = new RateGate();
    const provider = new FakeProvider([FakeProvider.text("hi")]);
    const bundle = await buildAgent(config({ roles: { fast: "ollama:llama3" } }), {
      provider,
      env,
      gate,
    });
    bundles.push(bundle);
    const { agent } = bundle;
    expect(agent.provider).toBeInstanceOf(GatedProvider);
    expect((agent.provider as GatedProvider).gate).toBe(gate);
    expect(agent.provider.name).toBe(provider.name); // цены и скоуп кэша — по имени
    const fast = agent.roles?.get("fast", agent.provider, agent.model).provider;
    expect(fast).toBeInstanceOf(GatedProvider);
    expect((fast as GatedProvider).gate).toBe(gate);
    expect(fast?.name).toBe("ollama");
    const summarize = agent.roles?.get("summarize", agent.provider, agent.model).provider;
    expect(summarize).toBe(agent.provider);
    const events = await turn(bundle, session());
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(provider.requests).toHaveLength(1);
  });

  test("two agents built with one gate share it", async () => {
    const gate = new RateGate();
    const one = await buildAgent(config(), { provider: new FakeProvider([]), env, gate });
    const two = await buildAgent(config(), { provider: new FakeProvider([]), env, gate });
    bundles.push(one, two);
    expect((one.agent.provider as GatedProvider).gate).toBe(gate);
    expect((two.agent.provider as GatedProvider).gate).toBe(gate);
  });

  test("without a gate the provider is used as is", async () => {
    const provider = new FakeProvider([]);
    const bundle = await build({}, provider);
    expect(bundle.agent.provider).toBe(provider);
  });
});
