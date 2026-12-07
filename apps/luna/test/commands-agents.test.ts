/**
 * `/agents` и `/subagents` (порт `PY/luna/commands/builtin.py`): сценарии из
 * `PY/tests/test_commands.py` (`test_agents_*`, `test_subagents_*`) плюс битый
 * `subagents.toml` после удачной сборки. Обработчики выполняются над голым {@link CommandEnv}.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccessLevel,
  type Agent,
  type AgentManager,
  EventLog,
  FakeProvider,
  type PinnedFiles,
  type RunInfo,
  Session,
  toAbsPath,
} from "@luna/core";
import { type AgentBundle, buildAgent } from "../src/agent.ts";
import {
  type CommandEnv,
  type CommandResult,
  dispatch,
  REGISTRY,
  type UserCommand,
} from "../src/commands/index.ts";
import { defaultConfig, type LunaConfig } from "../src/config/config.ts";
import { closeJournals, openJournal } from "../src/extensions/autoprofiles.ts";
import { newSessionState, type SessionState } from "../src/session-state.ts";

let tmp: string;
let project: string;
let env: Record<string, string | undefined>;
const logs: EventLog[] = [];
const bundles: AgentBundle[] = [];

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "команды агентов-")));
  project = join(tmp, "проект");
  mkdirSync(project);
  const home = join(tmp, "home");
  mkdirSync(home);
  env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".state"),
    LUNA_DB: join(home, "luna.db"),
  };
});
afterEach(async () => {
  try {
    for (const b of bundles.splice(0)) await b.close();
    for (const log of logs.splice(0)) log.close();
    closeJournals();
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** Голый {@link CommandEnv} над сессией ядра и настоящим агентом (Python `Env`). */
class FakeEnv implements CommandEnv {
  readonly workdir: string;
  readonly env = env;
  readonly userCommands: ReadonlyMap<string, UserCommand> = new Map();
  readonly state: SessionState;
  readonly session: Session;
  readonly bundle: AgentBundle | null;
  manager: AgentManager | null = null;
  readonly canRebuild = false;
  readonly cfg: LunaConfig;

  constructor(workdir: string, session: Session, bundle: AgentBundle | null, cfg: LunaConfig) {
    this.workdir = workdir;
    this.session = session;
    this.bundle = bundle;
    this.state = newSessionState(session.id, workdir);
    this.cfg = cfg;
  }

  get pinned(): PinnedFiles {
    return this.state.pinned;
  }

  config(): LunaConfig {
    return this.cfg;
  }

  agent(): Agent {
    if (this.bundle === null) throw new Error("no agent");
    return this.bundle.agent;
  }

  liveTasks(): boolean {
    return false;
  }

  getPlan(): boolean | null {
    return false;
  }

  setPlan(): void {}

  getAccess(): AccessLevel | null {
    return null;
  }

  setAccess(): void {}

  async rebuild(): Promise<void> {}

  async fork(): Promise<Session> {
    throw new Error("not used");
  }

  async switchModel(): Promise<void> {
    throw new Error("not used");
  }

  async switchProvider(): Promise<void> {
    throw new Error("not used");
  }

  async switch(): Promise<void> {
    throw new Error("not used");
  }
}

let provider: FakeProvider;

async function makeEnv(cfgOver: Partial<LunaConfig> = {}): Promise<FakeEnv> {
  const log = new EventLog(join(tmp, "s.db"));
  logs.push(log);
  const session = Session.create(log, toAbsPath(project));
  const cfg = { ...defaultConfig(project), model: "m", ...cfgOver };
  provider = new FakeProvider([]);
  const bundle = await buildAgent(cfg, { provider, env, onWarn: () => {} });
  bundles.push(bundle);
  return new FakeEnv(project, session, bundle, cfg);
}

const run = (e: CommandEnv, line: string): Promise<CommandResult> => dispatch(e, line);
const projectToml = () => join(project, ".luna", "subagents.toml");

function writeProject(body: string): void {
  mkdirSync(join(project, ".luna"), { recursive: true });
  writeFileSync(projectToml(), body);
}

describe("registry", () => {
  test("/agents is read and /subagents is mutate, both need the agent", () => {
    expect(REGISTRY.get("/agents")?.kind).toBe("read");
    expect(REGISTRY.get("/agents")?.agent).toBe(true);
    expect(REGISTRY.get("/subagents")?.kind).toBe("mutate");
    expect(REGISTRY.get("/subagents")?.agent).toBe(true);
  });
});

describe("/agents (PY test_commands)", () => {
  test("test_agents_lists_subagents_and_runs", async () => {
    const e = await makeEnv();
    const res = await run(e, "/agents");
    expect(res.text).toContain("researcher");
    expect(res.text).toContain("general-purpose");
    expect(res.text).toContain("(no background work)");
    expect(res.text.startsWith("**Subagents**\n- **")).toBe(true);
    expect(res.text).toContain("\n\nDynamic subagents: read-only · max_steps ≤ 30\n\n");
    expect(res.text).toEndWith("\n\n**Background**\n(no background work)");
    expect(res.notices).toEqual([]);
  });

  test("dynamic mode: off and may write", async () => {
    let e = await makeEnv({ subagentsDynamic: false });
    expect((await run(e, "/agents")).text).toContain("Dynamic subagents: off · max_steps ≤ 30");
    e = await makeEnv({ subagentsAllowWrite: true, subagentsMaxSteps: 7 });
    expect((await run(e, "/agents")).text).toContain(
      "Dynamic subagents: may write · max_steps ≤ 7",
    );
  });

  test("a project profile shows up with its description", async () => {
    writeProject('[subagent.mine]\ndescription = "my helper"\nprompt = "p"\n');
    const e = await makeEnv();
    expect((await run(e, "/agents")).text).toContain("- **mine** — my helper");
  });

  test("test_agents_with_broken_subagents_toml_does_not_kill_repl", async () => {
    const e = await makeEnv(); // файл ломается после сборки агента
    writeProject('[subagent.x]\ndescription = "x"\ntools = ["execute", "read_file"]\n');
    const res = await run(e, "/agents");
    // профили прежние, проблема — предупреждением
    expect(res.text).toContain("researcher");
    expect(res.text).not.toContain("**x**");
    expect(res.notices.length).toBe(1);
    expect(res.notices[0]?.level).toBe("warn");
    expect(res.notices[0]?.text).toContain("unsafe = true");
  });

  test("without a built agent a broken subagents.toml is an error notice", async () => {
    writeProject("[subagent.x\n");
    const log = new EventLog(":memory:");
    logs.push(log);
    const e = new FakeEnv(
      project,
      Session.create(log, toAbsPath(project)),
      null,
      defaultConfig(project),
    );
    const res = await run(e, "/agents");
    expect(res.text).toBe("");
    expect(res.notices[0]?.level).toBe("error");
    expect(res.notices[0]?.text).toContain("subagents.toml");
  });

  test("background runs and session tasks are listed", async () => {
    const e = await makeEnv();
    const info: RunInfo = {
      sessionId: "0123456789abcdef",
      label: "fix tests",
      status: "running",
      started: 0,
      finished: null,
      error: "",
      cost: 0.12345,
      text: "",
      origin: "background",
    };
    e.manager = { list: () => [info] } as unknown as AgentManager;
    const background = e.agent().background;
    expect(background).toBeDefined();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const handle = background?.start("side job", () => gate, { session: e.session }) ?? "";
    try {
      const res = await run(e, "/agents");
      expect(res.text).toContain("**Background**\n- 01234567 · fix tests · running · $0.123\n");
      expect(res.text).toMatch(new RegExp(`- ${handle} · side job · (queued|running)$`));
    } finally {
      release();
    }
  });
});

describe("/subagents (PY test_commands)", () => {
  test("test_subagents_command_history_and_distill", async () => {
    const e = await makeEnv();
    let res = await run(e, "/subagents");
    expect(res.text).toBe("no profile changes yet");
    res = await run(e, "/subagents distill");
    expect(res.text).toContain("nothing new in the journal");
    expect(provider.requests).toEqual([]);
    res = await run(e, "/subagents undo");
    expect(res.notices[0]?.level).toBe("error");
    expect(res.notices[0]?.text).toBe(
      "usage: /subagents [distill|history [name]|undo|disable|enable <name>]",
    );
  });

  test("unknown subcommand is the usage notice", async () => {
    const e = await makeEnv();
    const res = await run(e, "/subagents frobnicate x");
    expect(res.notices[0]?.text).toStartWith("usage: /subagents");
  });

  test("test_subagents_distill_shows_notices_queued_earlier", async () => {
    const e = await makeEnv();
    const journal = openJournal(env);
    journal.pushNotice("warn", "Luna отключила профиль `x`: из последних 10 запусков успешны 2");
    const res = await run(e, "/subagents distill");
    expect(res.text).toContain("nothing new in the journal");
    expect(res.text).toContain("Luna отключила профиль `x`");
    expect(journal.drainNotices()).toEqual([]);
  });

  test("disable, enable, undo and history of a project profile", async () => {
    writeProject('[subagent.mine]\nprompt = "p"\n');
    const e = await makeEnv();
    let res = await run(e, "/subagents disable mine");
    expect(res.text).toBe(`mine: disabled (${projectToml()})`);
    expect(readFileSync(projectToml(), "utf8")).toContain("disabled = true");
    res = await run(e, "/subagents history mine");
    expect(res.text).toContain("disable mine v");
    res = await run(e, "/subagents undo mine");
    expect(res.text).toStartWith("mine: ");
    expect(readFileSync(projectToml(), "utf8")).not.toContain("disabled = true");
    res = await run(e, "/subagents disable researcher");
    expect(res.text).toContain("built-in");
    res = await run(e, "/subagents undo ghost");
    expect(res.text).toBe("nothing to undo for ghost");
  });
});
