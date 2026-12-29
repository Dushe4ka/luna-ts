/**
 * Команды сессии (порт `PY/luna/commands/builtin.py`): тесты из `PY/tests/test_commands.py`
 * (раздел «commands on the core», класс `Env`) и `PY/tests/test_command_registry.py`
 * (`FakeEnv`). Обработчики выполняются над голым {@link CommandEnv} — без сервера и REPL.
 */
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
import {
  type AccessLevel,
  type Agent,
  EventLog,
  FakeProvider,
  type PinnedFiles,
  ProviderError,
  RateGate,
  runArgv,
  type ScriptItem,
  Session,
  toAbsPath,
} from "@luna/core";
import { assistantMessage, messageText, type Usage, userMessage } from "@luna/protocol";
import { FALLBACK_COMMANDS } from "@luna/react";
import { type AgentBundle, buildAgent } from "../src/agent.ts";
import {
  type AccessScope,
  BUILTIN_ORDER,
  type CommandEnv,
  type CommandResult,
  commandResult,
  dispatch,
  listCommands,
  REGISTRY,
  type UserCommand,
} from "../src/commands/index.ts";
import { defaultConfig, type LunaConfig } from "../src/config/config.ts";
import { initPrompt } from "../src/extensions/initgen.ts";
import { shutdown } from "../src/server/app.ts";
import { newSessionState, type SessionState } from "../src/session-state.ts";
import { makeApp } from "./support/server.ts";
import { bunScript } from "./support/shellcmd.ts";

const POSIX = process.platform !== "win32";

let tmp: string;
let project: string;
let env: Record<string, string | undefined>;
const logs: EventLog[] = [];
const bundles: AgentBundle[] = [];

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "команды-сессии-")));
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
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** Голый {@link CommandEnv} над сессией ядра (Python `Env` / `FakeEnv`). */
class FakeEnv implements CommandEnv {
  readonly workdir: string;
  readonly env = env;
  userCommands: ReadonlyMap<string, UserCommand> = new Map();
  readonly state: SessionState;
  session: Session;
  bundle: AgentBundle | null;
  readonly manager = null;
  canRebuild = true;
  cfg: LunaConfig;
  plan: boolean | null = false;
  /** `null` — уровней доступа нет (как `plan = null`). */
  access: AccessLevel | null = "ask";
  accessScopes: AccessScope[] = [];
  rebuilt = 0;
  failRebuild: Error | null = null;
  live = false;
  forkError: Error | null = null;
  forks: Session[] = [];
  signal?: AbortSignal;

  constructor(workdir: string, session: Session, bundle: AgentBundle | null, cfg?: LunaConfig) {
    this.workdir = workdir;
    this.session = session;
    this.bundle = bundle;
    this.state = newSessionState(session.id, workdir);
    this.cfg = cfg ?? defaultConfig(workdir);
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
    return this.live;
  }

  getPlan(): boolean | null {
    return this.plan;
  }

  setPlan(on: boolean): void {
    this.plan = on;
  }

  getAccess(): AccessLevel | null {
    return this.access;
  }

  setAccess(level: AccessLevel, scope: AccessScope): void {
    this.access = level;
    this.accessScopes.push(scope);
  }

  async rebuild(): Promise<void> {
    if (this.failRebuild) throw this.failRebuild;
    this.rebuilt += 1;
  }

  async fork(): Promise<Session> {
    if (this.forkError) throw this.forkError;
    const child = this.session.fork();
    this.forks.push(child);
    return child;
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

/** Python `env` fixture: сессия в журнале и настоящий агент с `FakeProvider`. */
async function makeEnv(
  script: ScriptItem[] = [FakeProvider.text("SUMMARY"), FakeProvider.text("side")],
): Promise<FakeEnv> {
  const log = new EventLog(join(tmp, "s.db"));
  logs.push(log);
  const session = Session.create(log, toAbsPath(project));
  const cfg = { ...defaultConfig(project), model: "m" };
  const bundle = await buildAgent(cfg, { provider: new FakeProvider(script), env });
  bundles.push(bundle);
  return new FakeEnv(project, session, bundle, cfg);
}

/** Python `FakeEnv()` из test_command_registry: без агента и без журнала на диске. */
function bareEnv(): FakeEnv {
  const log = new EventLog(":memory:");
  logs.push(log);
  return new FakeEnv(project, Session.create(log, toAbsPath(project)), null);
}

const usage = (input: number, output: number): Usage => ({
  input,
  output,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
});

/** Python `_turn`: законченный ход в журнале. */
function turn(session: Session, tid: string, user: string, reply: string): void {
  session.append("turn_started", { turn_id: tid });
  session.append("user", { message: userMessage(user) });
  session.append("assistant", {
    message: assistantMessage([{ type: "text", text: reply }]),
    usage: usage(5, 1),
  });
  session.append("turn_done", { turn_id: tid, usage: usage(5, 1), cost: null });
}

const texts = (s: Session) => s.messages().map(messageText);
const run = (env: CommandEnv, line: string): Promise<CommandResult> => dispatch(env, line);
const first = (r: CommandResult) => r.notices[0] ?? { level: "", text: "" };

describe("ported from test_command_registry.py", () => {
  test("test_all_24_repl_commands_are_registered", () => {
    for (const name of BUILTIN_ORDER) expect(REGISTRY.has(name)).toBe(true);
    expect(new Set(listCommands(new Map()).map((c) => c.kind))).toEqual(
      new Set(["ui", "read", "mutate", "prompt"]),
    );
  });

  test("a builtin always shadows a same-named user command", async () => {
    const env = bareEnv();
    env.userCommands = new Map([
      ["context", { name: "context", description: "mine", body: "user $ARGUMENTS" }],
    ]);
    expect(await run(env, "/context")).toEqual(
      commandResult({ notices: [{ level: "dim", text: "(no pinned files)" }] }),
    );
    expect(listCommands(env.userCommands).filter((c) => c.name === "/context")).toHaveLength(1);
  });

  test("test_context_lists_pinned_files", async () => {
    const env = bareEnv();
    expect((await run(env, "/context")).notices).toEqual([
      { level: "dim", text: "(no pinned files)" },
    ]);
    env.pinned.add("a.py");
    expect((await run(env, "/context")).text).toBe("a.py");
  });

  test("test_plan_toggles_and_accepts_on_off", async () => {
    const env = bareEnv();
    expect((await run(env, "/plan")).notices).toEqual([{ level: "info", text: "plan mode: on" }]);
    expect(env.plan).toBe(true);
    expect((await run(env, "/plan off")).effects).toEqual({ plan: false });
    expect((await run(env, "/plan on")).effects).toEqual({ plan: true });
    // любой другой аргумент — переключение, как в Python
    expect((await run(env, "/plan maybe")).effects).toEqual({ plan: false });
    const none = bareEnv();
    none.plan = null;
    expect((await run(none, "/plan")).notices).toEqual([
      { level: "dim", text: "plan mode is not available here" },
    ]);
  });

  test("/access: уровень, область и поверхность без уровней", async () => {
    const env = bareEnv();
    expect((await run(env, "/access edits")).effects).toEqual({ access: "edits" });
    expect((await run(env, "/access auto --always")).effects).toEqual({ access: "auto" });
    expect(env.accessScopes).toEqual(["session", "always"]);
    // full без подтверждения уровень не меняет
    expect((await run(env, "/access full --always")).confirm?.resubmit).toBe(
      "/access full --always --confirmed",
    );
    expect(env.access).toBe("auto");
    expect((await run(env, "/access auto --bogus")).notices[0]?.level).toBe("error");
    expect((await run(env, "/access --project")).notices[0]?.level).toBe("error");
    const none = bareEnv();
    none.access = null;
    expect((await run(none, "/access")).notices).toEqual([
      { level: "dim", text: "access levels are not available here" },
    ]);
  });

  test("test_add_and_drop_pin_files", async () => {
    const env = bareEnv();
    expect((await run(env, "/add")).notices).toEqual([
      { level: "dim", text: "usage: /add path ..." },
    ]);
    const added = await run(env, "/add a.py b.py");
    expect(added.notices).toEqual([{ level: "dim", text: "pinned: a.py, b.py" }]);
    expect(added.effects).toEqual({ pinned: 2 });
    const dropped = await run(env, "/drop a.py b.py");
    expect(dropped.notices).toEqual([{ level: "dim", text: "pinned: (none)" }]);
    expect(dropped.effects).toEqual({ pinned: 0 });
  });

  test("test_verify_without_command_and_with_failure", async () => {
    const env = bareEnv();
    expect((await run(env, "/verify")).notices).toEqual([
      { level: "dim", text: "set agent.verify_command in config first" },
    ]);
    // Python подменяет run_verify; здесь — настоящая команда: падает, если токена нет,
    // так что видно, что `execute_pass_env` дошёл до неё
    process.env.LUNA_CMD_TEST_TOKEN = "tok";
    try {
      const cmd = bunScript(
        tmp,
        "verify",
        "console.log(process.env.LUNA_CMD_TEST_TOKEN ? 'E' : 'no token'); process.exit(1)",
      );
      env.cfg = { ...env.cfg, verifyCommand: cmd, executePassEnv: ["LUNA_CMD_TEST_TOKEN"] };
      expect((await run(env, "/verify")).notices).toEqual([
        { level: "warn", text: "verify failed\nE" },
      ]);
      const ok = bunScript(tmp, "ok", "process.exit(0)");
      env.cfg = { ...env.cfg, verifyCommand: ok };
      expect((await run(env, "/verify")).notices).toEqual([{ level: "ok", text: "✓ verify ok" }]);
    } finally {
      delete process.env.LUNA_CMD_TEST_TOKEN;
    }
  });

  test("test_reload_rebuilds_and_reports_failure", async () => {
    const env = bareEnv();
    const done = await run(env, "/reload");
    expect(done.effects).toEqual({ agent_rebuilt: true });
    expect(done.notices).toEqual([{ level: "info", text: "reloaded — capabilities refreshed" }]);
    expect(env.rebuilt).toBe(1);
    const bad = bareEnv();
    bad.failRebuild = new Error("bad toml");
    expect((await run(bad, "/reload")).notices).toEqual([
      { level: "error", text: "/reload failed: bad toml" },
    ]);
  });

  test("test_init_becomes_a_prompt_and_reloads_after", async () => {
    const env = bareEnv();
    const result = await run(env, "/init");
    expect(result.prompt).toBe(initPrompt(project));
    expect(result.prompt).toContain("AGENTS.md");
    // флаг едет с сообщением, здесь не ставится: неотправленный промпт ничего не оставит
    expect(result.effects).toEqual({ reload_after_turn: true });
  });
});

describe("initgen (PY luna/extensions/initgen.py)", () => {
  test("create without AGENTS.md, update with it", () => {
    expect(initPrompt(project)).toBe(
      "Explore this repository and create an AGENTS.md at its root. Cover: what the " +
        "project does in two sentences; the exact build, test, and lint commands; the " +
        "directory/module layout; and the coding conventions a contributor must follow. " +
        "Keep it under ~60 lines. Use your read tools first, then write the file.",
    );
    writeFileSync(join(project, "AGENTS.md"), "# x\n");
    const update = initPrompt(project);
    expect(update.startsWith("Explore this repository and revise the existing an AGENTS.md")).toBe(
      true,
    );
    expect(update.endsWith(" Preserve anything still accurate; do not blindly overwrite.")).toBe(
      true,
    );
  });

  test("a directory named AGENTS.md is not a file", () => {
    mkdirSync(join(project, "AGENTS.md"));
    expect(initPrompt(project)).toContain("and create an AGENTS.md");
  });
});

describe("ported from test_commands.py (commands on the core)", () => {
  test("test_undo_confirms_then_rewinds", async () => {
    const env = await makeEnv();
    turn(env.session, "t1", "first", "a");
    turn(env.session, "t2", "second", "b");
    const asked = await run(env, "/undo");
    expect(asked.confirm).toEqual({
      question: "undo the last turn «second» (files + conversation)?",
      resubmit: "/undo --yes",
      cancelled: "undo cancelled",
    });
    const done = await run(env, "/undo --yes");
    expect(done.notices).toEqual([{ level: "info", text: "undid the turn: conversation rewound" }]);
    expect(done.effects).toEqual({ undo_depth: 1 });
    expect(texts(env.session)).toEqual(["first", "a"]);
    const redo = await run(env, "/redo");
    expect(redo.notices).toEqual([{ level: "info", text: "redo: turn restored" }]);
    expect(redo.effects).toEqual({ undo_depth: 2 });
    expect(texts(env.session)).toEqual(["first", "a", "second", "b"]);
  });

  test("the undo question uses the first line, 60 characters, or none", async () => {
    const env = await makeEnv();
    turn(env.session, "t1", `  ${"я".repeat(70)}\nsecond line`, "a");
    expect((await run(env, "/undo")).confirm?.question).toBe(
      `undo the last turn «${"я".repeat(60)}» (files + conversation)?`,
    );
    turn(env.session, "t2", "   ", "b");
    expect((await run(env, "/undo")).confirm?.question).toBe(
      "undo the last turn (files + conversation)?",
    );
  });

  test("test_undo_and_redo_with_nothing_to_do", async () => {
    const env = await makeEnv();
    expect((await run(env, "/undo")).notices).toEqual([{ level: "dim", text: "nothing to undo" }]);
    expect((await run(env, "/undo --yes")).notices).toEqual([
      { level: "dim", text: "nothing to undo" },
    ]);
    expect((await run(env, "/redo")).notices).toEqual([{ level: "dim", text: "nothing to redo" }]);
  });

  test("test_rewind_n", async () => {
    const env = await makeEnv();
    for (let i = 0; i < 3; i++) turn(env.session, `t${i}`, `q${i}`, `a${i}`);
    const asked = await run(env, "/rewind 2");
    expect(asked.confirm).toEqual({
      question: "rewind the last 2 turn(s) (files + conversation)?",
      resubmit: "/rewind 2 --yes",
      cancelled: "rewind cancelled",
    });
    const done = await run(env, "/rewind 2 --yes");
    expect(done.notices).toEqual([{ level: "info", text: "rewound 2 turn(s)" }]);
    expect(done.effects).toEqual({ undo_depth: 1 });
    expect(texts(env.session)).toEqual(["q0", "a0"]);
    expect((await run(env, "/rewind")).confirm?.resubmit).toBe("/rewind 1 --yes");
  });

  test("test_rewind_validates_and_clamps", async () => {
    const env = await makeEnv();
    for (let i = 0; i < 2; i++) turn(env.session, `t${i}`, `q${i}`, `a${i}`);
    for (const line of ["/rewind 0", "/rewind -1", "/rewind abc", "/rewind 1 2", "/rewind 1.5"]) {
      const res = await run(env, line);
      expect(res.notices).toEqual([
        { level: "error", text: "/rewind: n must be a positive number" },
      ]);
    }
    const done = await run(env, "/rewind 5 --yes");
    expect(first(done).text).toContain("rewound 2 turn(s)");
    expect(env.session.messages()).toEqual([]);
    expect((await run(env, "/rewind")).notices).toEqual([
      { level: "dim", text: "nothing to rewind" },
    ]);
  });

  test("test_undo_redo_rewind_refused_while_background_tasks_run", async () => {
    const env = await makeEnv();
    turn(env.session, "t1", "first", "a");
    env.live = true;
    const refused =
      "background tasks are still running and may be writing files — " +
      "wait for them (or cancel them) before /undo, /redo or /rewind";
    for (const line of ["/undo", "/undo --yes", "/rewind 1 --yes", "/redo"]) {
      expect((await run(env, line)).notices).toEqual([{ level: "error", text: refused }]);
    }
    expect(texts(env.session)).toEqual(["first", "a"]);
  });

  test("test_compact_btw_steer_fork_export", async () => {
    const env = await makeEnv();
    for (let i = 0; i < 6; i++) turn(env.session, `t${i}`, `q${i}`, `a${i}`);
    const compacted = await run(env, "/compact");
    expect(compacted.notices).toEqual([
      { level: "info", text: "compacted 4 messages into a summary" },
    ]);
    expect(messageText(env.session.messages()[0] ?? userMessage(""))).toContain("SUMMARY");
    const side = await run(env, "/btw what is x?");
    expect(side.text).toBe("side");
    expect(side.notices).toEqual([]);
    expect(texts(env.session).some((t) => t.includes("what is x"))).toBe(false);
    await run(env, "/steer check tests too");
    expect(env.session.drainQueue()).toEqual(["check tests too"]);
    const fork = await run(env, "/fork");
    expect(fork.effects.session).not.toBe(env.session.id);
    expect(fork.notices).toEqual([
      { level: "info", text: `forked into ${String(fork.effects.session).slice(0, 8)}` },
    ]);
    const out = await run(env, "/export md");
    const path = String(out.effects.path);
    expect(path.startsWith(`.luna/exports/${env.session.id.slice(0, 8)}-`)).toBe(true);
    expect(path).toMatch(/-\d{8}-\d{6}\.md$/);
    expect(out.notices).toEqual([{ level: "info", text: `exported to ${path}` }]);
    const text = readFileSync(join(project, path), "utf8");
    expect(text.startsWith("# ")).toBe(true);
    expect(text).toContain("## You");
  });

  test("/compact passes its focus to the summary request", async () => {
    const env = await makeEnv();
    for (let i = 0; i < 6; i++) turn(env.session, `t${i}`, `q${i}`, `a${i}`);
    const provider = env.agent().provider as FakeProvider;
    await run(env, "/compact the parser");
    const prompt = messageText(provider.requests[0]?.messages[0] ?? userMessage(""));
    expect(prompt.endsWith("Focus of the summary: the parser")).toBe(true);
  });

  test("test_compact_with_too_little_history_says_so", async () => {
    const env = await makeEnv();
    turn(env.session, "t1", "q", "a");
    expect((await run(env, "/compact")).notices).toEqual([
      { level: "info", text: "nothing to compact yet" },
    ]);
  });

  test("test_compact_failure_does_not_raise", async () => {
    const env = await makeEnv([[new ProviderError("boom", "server")]]);
    for (let i = 0; i < 6; i++) turn(env.session, `t${i}`, `q${i}`, `a${i}`);
    const res = await run(env, "/compact");
    expect(res.notices).toEqual([{ level: "warn", text: "compaction failed: boom" }]);
  });

  test("test_btw_turns_a_provider_error_into_a_readable_notice", async () => {
    const env = await makeEnv([[new ProviderError("bad key", "auth")]]);
    const res = await run(env, "/btw hi");
    expect(first(res).level).toBe("error");
    expect(first(res).text).toContain("rejected the API key");
  });

  test("/btw ends promptly when its signal aborts during the gate backoff", async () => {
    const gate = new RateGate(null);
    gate.penalize(300); // 429: пауза на MAX_BACKOFF_S
    const log = new EventLog(join(tmp, "s.db"));
    logs.push(log);
    const session = Session.create(log, toAbsPath(project));
    const cfg = { ...defaultConfig(project), model: "m" };
    const provider = new FakeProvider([FakeProvider.text("side")]);
    const bundle = await buildAgent(cfg, { provider, env, gate });
    bundles.push(bundle);
    const fake = new FakeEnv(project, session, bundle, cfg);
    const controller = new AbortController();
    fake.signal = controller.signal;
    const started = Date.now();
    const pending = run(fake, "/btw hi");
    setTimeout(() => controller.abort(), 50);
    const res = await pending; // ошибку отмены dispatch превращает в уведомление
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(first(res).level).toBe("error");
    expect(first(res).text).toStartWith("/btw failed: ");
    expect(provider.requests).toEqual([]);
  });

  test("/btw without a question shows its usage", async () => {
    const env = await makeEnv();
    expect((await run(env, "/btw")).notices).toEqual([
      { level: "dim", text: "usage: /btw <question>" },
    ]);
    expect((await run(env, "/steer")).notices).toEqual([
      { level: "dim", text: "usage: /steer <text>" },
    ]);
  });

  test("test_tools_lists_real_tools", async () => {
    const env = await makeEnv();
    const res = await run(env, "/tools");
    expect(res.text).toContain("write_todos");
    // /tools сортирует имена, как Python `sorted`
    const names = res.text.split(", ");
    expect(names).toEqual([...env.agent().toolNames].sort());
  });

  test("test_usage_and_diff_on_the_core_session", async () => {
    const env = await makeEnv();
    expect((await run(env, "/usage")).notices).toEqual([
      { level: "info", text: "no usage recorded yet" },
    ]);
    turn(env.session, "t1", "q", "a");
    expect((await run(env, "/usage")).text).toContain("in: 5  out: 1");
    expect((await run(env, "/diff")).notices).toEqual([
      { level: "dim", text: "no changes this session" },
    ]);
  });

  test("test_usage_reads_the_event_log", async () => {
    const env = await makeEnv();
    turn(env.session, "t1", "q", "a");
    turn(env.session, "t2", "q", "a");
    expect((await run(env, "/usage")).text).toBe("turns: 2  in: 10  out: 2  cached: 0  total: 12");
  });

  test("/usage shows the cost when there is one", async () => {
    const env = await makeEnv();
    env.session.append("turn_started", { turn_id: "t1" });
    env.session.append("user", { message: userMessage("q") });
    env.session.append("assistant", {
      message: assistantMessage([{ type: "text", text: "a" }]),
      usage: usage(3, 4),
    });
    env.session.append("turn_done", { turn_id: "t1", usage: usage(3, 4), cost: 0.123456 });
    expect((await run(env, "/usage")).text).toBe(
      "turns: 1  in: 3  out: 4  cached: 0  total: 7\ncost: $0.1235",
    );
  });

  test("/usage rounds an exact tie like Python (half to even)", async () => {
    const env = await makeEnv();
    env.session.append("turn_started", { turn_id: "t1" });
    env.session.append("user", { message: userMessage("q") });
    env.session.append("assistant", {
      message: assistantMessage([{ type: "text", text: "a" }]),
      usage: usage(3, 4),
    });
    env.session.append("turn_done", { turn_id: "t1", usage: usage(3, 4), cost: 0.03125 });
    expect((await run(env, "/usage")).text).toEndWith("cost: $0.0312");
  });

  test("test_a_crashing_handler_becomes_an_error_notice", async () => {
    const env = await makeEnv();
    env.forkError = new Error("division by zero");
    const res = await run(env, "/fork");
    expect(res.notices).toEqual([{ level: "error", text: "/fork failed: division by zero" }]);
  });

  test("test_export_rejects_unknown_formats_and_extensions", async () => {
    const env = await makeEnv();
    const cases: Array<[string, string]> = [
      ["/export txt", "/export: unknown format 'txt' (use md, html or json)"],
      ["/export pdf", "/export: unknown format 'pdf' (use md, html or json)"],
      [
        "/export out.txt",
        "/export: unsupported file extension 'out.txt' (use .md, .html or .json)",
      ],
      ["/export a.md b.md", "/export: usage: /export [md|html|json] [path] [--force]"],
      ['/export "a.md', "/export: No closing quotation"],
      [
        "/export dir/noext",
        "/export: unsupported file extension 'dir/noext' (use .md, .html or .json)",
      ],
    ];
    for (const [line, text] of cases) {
      expect((await run(env, line)).notices).toEqual([{ level: "error", text }]);
    }
  });

  test("test_export_infers_the_format_from_the_extension", async () => {
    const env = await makeEnv();
    turn(env.session, "t1", "q", "a");
    const res = await run(env, "/export notes.html");
    expect(readFileSync(join(project, "notes.html"), "utf8").startsWith("<!doctype html>")).toBe(
      true,
    );
    expect(res.effects).toEqual({ path: "notes.html" });
    const bad = await run(env, "/export md notes.html");
    expect(bad.notices).toEqual([
      { level: "error", text: "/export: format md does not match the extension of 'notes.html'" },
    ]);
    const json = await run(env, "/export out/log.JSON");
    expect(json.effects).toEqual({ path: "out/log.JSON" });
    expect(JSON.parse(readFileSync(join(project, "out", "log.JSON"), "utf8")).id).toBe(
      env.session.id,
    );
  });

  test("test_export_never_overwrites_without_force", async () => {
    const env = await makeEnv();
    writeFileSync(join(project, "app.py"), "keep\n");
    expect(first(await run(env, "/export app.md")).level).toBe("info");
    const clash = await run(env, "/export app.md");
    expect(clash.notices).toEqual([
      { level: "error", text: "/export: app.md exists; add --force to overwrite" },
    ]);
    expect(first(await run(env, "/export app.md --force")).level).toBe("info");
    writeFileSync(join(project, "src.md"), "keep\n");
    expect(first(await run(env, "/export src.md")).level).toBe("error");
    expect(readFileSync(join(project, "src.md"), "utf8")).toBe("keep\n");
  });

  test("/export without --force does not overwrite a file created after the check", async () => {
    const env = await makeEnv();
    const exportText = env.session.export.bind(env.session);
    // фоновый субагент создаёт файл между проверкой и записью
    env.session.export = (fmt) => {
      writeFileSync(join(project, "late.md"), "theirs\n");
      return exportText(fmt);
    };
    const res = await run(env, "/export late.md");
    expect(res.notices).toEqual([
      { level: "error", text: "/export: late.md exists; add --force to overwrite" },
    ]);
    expect(readFileSync(join(project, "late.md"), "utf8")).toBe("theirs\n");
  });

  test("test_export_stays_inside_the_workspace_and_handles_spaces", async () => {
    const env = await makeEnv();
    const outside = await run(env, "/export ../escape.md");
    expect(first(outside).level).toBe("error");
    expect(first(outside).text.startsWith("/export failed: outside the project")).toBe(true);
    expect(existsSync(join(tmp, "escape.md"))).toBe(false);
    const spaced = await run(env, '/export "my notes.md"');
    expect(existsSync(join(project, "my notes.md"))).toBe(true);
    expect(spaced.effects).toEqual({ path: "my notes.md" });
  });

  test("/export to an absolute path outside the project is refused, nothing written", async () => {
    const env = await makeEnv();
    const target = join(tmp, "outside.md");
    const res = await run(env, `/export "${target}"`);
    expect(first(res).level).toBe("error");
    expect(first(res).text.startsWith("/export failed: outside the project")).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  test("/export refuses to write into .git", async () => {
    const env = await makeEnv();
    mkdirSync(join(project, ".git"));
    expect((await run(env, "/export .git/x.md")).notices).toEqual([
      { level: "error", text: "/export: refusing to write into .git" },
    ]);
    expect(existsSync(join(project, ".git", "x.md"))).toBe(false);
  });

  test.skipIf(!POSIX)("/export never writes through a link out of the project", async () => {
    const env = await makeEnv();
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(project, "out"));
    const res = await run(env, "/export out/x.md");
    expect(first(res).level).toBe("error");
    expect(existsSync(join(outside, "x.md"))).toBe(false);
    // ссылка на файл вне проекта: тоже отказ, файл не тронут
    writeFileSync(join(outside, "victim.md"), "keep\n");
    symlinkSync(join(outside, "victim.md"), join(project, "victim.md"));
    expect(first(await run(env, "/export victim.md --force")).level).toBe("error");
    expect(readFileSync(join(outside, "victim.md"), "utf8")).toBe("keep\n");
  });

  test.skipIf(!POSIX)("/export --force refuses a hard-linked file", async () => {
    const env = await makeEnv();
    const { linkSync } = await import("node:fs");
    const outside = join(tmp, "victim.md");
    writeFileSync(outside, "keep\n");
    linkSync(outside, join(project, "hard.md"));
    const res = await run(env, "/export hard.md --force");
    expect(first(res).text).toBe("/export failed: hard.md is not a plain file");
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
  });

  test("test_steer_when_idle_says_next_turn", async () => {
    const env = await makeEnv();
    expect((await run(env, "/steer more")).notices).toEqual([
      { level: "dim", text: "queued for the next turn" },
    ]);
  });

  test("test_add_drop_context_handlers", async () => {
    const env = await makeEnv();
    writeFileSync(join(project, "p.py"), "P = 1\n");
    await run(env, "/add p.py");
    expect(env.state.pinned.paths).toEqual(["p.py"]);
    expect((await run(env, "/context")).text).toBe("p.py");
    await run(env, "/drop p.py");
    expect(env.state.pinned.paths).toEqual([]);
  });

  test("test_reload_unavailable_without_rebuild", async () => {
    const env = bareEnv();
    env.canRebuild = false;
    expect((await run(env, "/reload")).notices).toEqual([
      { level: "error", text: "/reload is not available here" },
    ]);
    expect(env.rebuilt).toBe(0);
  });

  test("/compact without a compactor is not available", async () => {
    const env = await makeEnv();
    const agent = env.agent();
    Object.defineProperty(agent, "compactor", { get: () => undefined });
    expect((await run(env, "/compact")).notices).toEqual([
      { level: "error", text: "/compact is not available here" },
    ]);
  });

  test("/commands lists custom commands sorted, or says there are none", async () => {
    const env = bareEnv();
    expect((await run(env, "/commands")).notices).toEqual([
      { level: "dim", text: "(no custom commands)" },
    ]);
    env.userCommands = new Map([
      ["zeta", { name: "zeta", description: "last", body: "" }],
      ["alpha", { name: "alpha", description: "first", body: "" }],
    ]);
    expect((await run(env, "/commands")).text).toBe("- `/alpha` — first\n- `/zeta` — last");
  });

  test("/diagnose without a command, with no findings, and with findings", async () => {
    const env = bareEnv();
    env.cfg = { ...env.cfg, diagnoseCommand: "" };
    expect((await run(env, "/diagnose")).notices).toEqual([
      { level: "dim", text: "no diagnose command configured or detected" },
    ]);
    const quiet = bunScript(tmp, "quiet", "process.exit(0)");
    env.cfg = { ...env.cfg, diagnoseCommand: quiet };
    // Python `shutil.which(executable)`: путь к bun существует
    expect((await run(env, "/diagnose")).notices).toEqual([{ level: "dim", text: "no findings" }]);
    const loud = bunScript(tmp, "loud", "console.log('a.py:1: E1 bad'); process.exit(1)");
    env.cfg = { ...env.cfg, diagnoseCommand: loud };
    expect((await run(env, "/diagnose")).text).toContain("a.py:1: E1 bad");
  });
});

// Свой журнал /undo ветка получает, когда её открывает реестр (server-runtime.test.ts)
describe("/fork", () => {
  test("/fork answers the child id; its history is the parent's", async () => {
    const env = await makeEnv();
    turn(env.session, "t1", "q", "a");
    const res = await run(env, "/fork");
    const child = env.forks[0];
    expect(child?.id).toBe(String(res.effects.session));
    expect(child ? texts(child) : []).toEqual(["q", "a"]);
  });
});

describe("/theme (PY builtin.py `_theme`, R7)", () => {
  test("без аргумента — эффект pick_theme с текущей темой, без уведомлений", async () => {
    const env = bareEnv();
    env.cfg = { ...env.cfg, theme: "daymoon" };
    expect(await run(env, "/theme")).toEqual(
      commandResult({ effects: { pick_theme: { current: "daymoon" } } }),
    );
  });

  test("тема по id сохраняется в ui.theme и приходит эффектом theme", async () => {
    const env = bareEnv();
    const result = await run(env, "/theme daymoon-cb");
    expect(result.effects).toEqual({ theme: "daymoon-cb" });
    expect(result.notices).toEqual([
      { level: "info", text: "тема → Дневная луна · для дальтоников" },
    ]);
    const saved = readFileSync(join(env.env.XDG_CONFIG_HOME ?? "", "luna", "config.toml"), "utf8");
    expect(saved).toContain('theme = "daymoon-cb"');
  });

  test("auto — «Авто (по фону терминала)»", async () => {
    const result = await run(bareEnv(), "/theme auto");
    expect(result.notices).toEqual([{ level: "info", text: "тема → Авто (по фону терминала)" }]);
    expect(result.effects).toEqual({ theme: "auto" });
  });

  test("сбой записи конфига — уведомление об ошибке, тема всё равно применяется", async () => {
    const env = bareEnv();
    // каталог конфига — файл: запись падает с ошибкой файловой системы (`code`)
    const blocker = join(tmp, "not-a-dir");
    writeFileSync(blocker, "");
    (env as { env: Record<string, string | undefined> }).env = {
      ...env.env,
      XDG_CONFIG_HOME: blocker,
    };
    const result = await run(env, "/theme daymoon");
    expect(result.effects).toEqual({ theme: "daymoon" });
    expect(result.notices[0]?.level).toBe("error");
    expect(result.notices[0]?.text).toStartWith("не удалось сохранить: ");
    expect(result.notices[1]).toEqual({ level: "info", text: "тема → Дневная луна" });
  });

  test("неизвестная тема — ошибка со списком, без эффектов и без записи", async () => {
    const env = bareEnv();
    const result = await run(env, "/theme nope");
    expect(result.effects).toEqual({});
    expect(result.notices[0]?.level).toBe("error");
    expect(result.notices[0]?.text).toStartWith("нет темы 'nope'; есть: auto, moonlight, daymoon");
    expect(existsSync(join(env.env.XDG_CONFIG_HOME ?? "", "luna", "config.toml"))).toBe(false);
  });
});

describe("/review", () => {
  async function git(...args: string[]) {
    const result = await runArgv(["git", ...args], {
      cwd: toAbsPath(project),
      env: { ...env, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
      timeoutMs: 5000,
    });
    expect(result.exitCode).toBe(0);
  }

  test("both clients receive a read-only command and a direct answer", async () => {
    await git("init");
    writeFileSync(join(project, "new.ts"), "const x = 42;");
    const app = makeApp(env, { default: [FakeProvider.text("Результат ревью")] });
    try {
      const headers = { authorization: "Bearer t", "content-type": "application/json" };
      const commands = listCommands(new Map());
      for (const name of ["/review", "/doctor"]) {
        const command = commands.find((entry) => entry.name === name);
        if (!command) throw new Error(name);
        expect(command.kind).toBe("read");
        expect(FALLBACK_COMMANDS).toContainEqual(command);
      }
      const response = await app.request("/sessions/t1/command", {
        method: "POST",
        headers,
        body: JSON.stringify({ workdir: project, line: "/review" }),
      });
      expect(await response.json()).toEqual(commandResult({ text: "Результат ревью" }));
    } finally {
      await shutdown(app);
    }
  }, 15000);

  test("D4 supplies staged and new files without tools, history or edits", async () => {
    const ctx = await makeEnv([FakeProvider.text("Есть регрессия")]);
    await git("init");
    writeFileSync(join(project, "a.ts"), "staged\n");
    await git("add", "a.ts");
    const index = readFileSync(join(project, ".git/index"));
    writeFileSync(join(project, "b.ts"), "new file content\n");
    const result = await run(ctx, "/review обработка ошибок");
    expect(result).toEqual(commandResult({ text: "Есть регрессия" }));
    const provider = ctx.agent().provider as FakeProvider;
    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0];
    expect(request?.tools).toEqual([]);
    const prompt = messageText(request?.messages.at(-1) ?? userMessage(""));
    expect(prompt).toContain("обработка ошибок");
    expect(prompt).toContain("+staged");
    expect(prompt).toContain("+new file content");
    expect(ctx.session.messages()).toEqual([]);
    expect(readFileSync(join(project, ".git/index"))).toEqual(index);
    expect(readFileSync(join(project, "b.ts"), "utf8")).toBe("new file content\n");
  });

  test("skips model outside Git, on a clean tree and without reviewable text", async () => {
    const ctx = await makeEnv([]);
    expect(first(await run(ctx, "/review")).level).toBe("error");
    await git("init");
    expect(first(await run(ctx, "/review")).level).toBe("dim");
    writeFileSync(join(project, ".env.local"), "private");
    writeFileSync(join(project, "image.bin"), new Uint8Array([0, 1]));
    expect(first(await run(ctx, "/review")).level).toBe("warn");
    expect((ctx.agent().provider as FakeProvider).requests).toHaveLength(0);
  });

  test("warns about partial coverage and bounds the diff", async () => {
    const ctx = await makeEnv([FakeProvider.text("OK")]);
    await git("init");
    writeFileSync(join(project, ".env"), "private");
    writeFileSync(join(project, "big.txt"), "abc".repeat(20000));
    expect(first(await run(ctx, "/review")).level).toBe("warn");
    const request = (ctx.agent().provider as FakeProvider).requests[0];
    const prompt = messageText(request?.messages.at(-1) ?? userMessage(""));
    expect(prompt).toContain("+abc");
    expect(prompt).not.toContain("private");
    expect(prompt.length).toBeLessThan(50000);
  });
});
