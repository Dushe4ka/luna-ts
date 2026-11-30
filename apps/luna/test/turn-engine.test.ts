import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  buildContext,
  builtinTools,
  EventLog,
  FakeProvider,
  type Hooks,
  PinnedFiles,
  Policy,
  runArgv,
  Session,
  toAbsPath,
  Workspace,
} from "@luna/core";
import { messageText, type TurnEvent } from "@luna/protocol";
import {
  beforeTurn,
  delegateLine,
  formatAndDiagnose,
  makeHooks,
  noticeLevel,
  type PipelineConfig,
  type PipelineState,
  prepareTurn,
  SKIPPED_ALL,
  SKIPPED_ALL_TIMEOUT,
  verifyStep,
} from "../src/turn/engine.ts";
import { bunScript, posix } from "./support/shellcmd.ts";

const HAS_GIT = Bun.which("git") !== null;
const gitTest = test.skipIf(!HAS_GIT);

let tmp: string;
let home: string;
const savedEnv: Record<string, string | undefined> = {};
const ISOLATED = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"] as const;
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
beforeEach(() => {
  tmp = toAbsPath(mkdtempSync(join(tmpdir(), "luna-engine-")));
  home = mkdtempSync(join(tmpdir(), "luna-engine-home-"));
  writeFileSync(join(home, "gitconfig"), "");
  // глобальный ignore пользователя (gitinfo читает его) — из временного HOME
  for (const k of ISOLATED) savedEnv[k] = process.env[k];
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  process.env.GIT_CONFIG_GLOBAL = join(home, "gitconfig");
  log = new EventLog(":memory:");
  sessions.clear();
});
afterEach(() => {
  for (const k of ISOLATED) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(tmp, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

async function git(...args: string[]): Promise<void> {
  const r = await runArgv(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: toAbsPath(tmp),
    timeoutMs: 30_000,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
}

function newState(sessionId: string): PipelineState {
  return {
    workdir: tmp,
    sessionId,
    pinned: new PinnedFiles(),
    pendingDiagnostics: "",
    mutated: false,
    fixupTurn: null,
    dirtyBefore: [],
    dirtyUnknown: false,
  };
}

function cfg(over: Partial<PipelineConfig> = {}): PipelineConfig {
  return {
    workdir: tmp,
    formatCommand: "",
    diagnoseCommand: "",
    verifyCommand: "",
    executePassEnv: [],
    ...over,
  };
}

function agent(script: ReturnType<typeof FakeProvider.text>[], hooks: Hooks): Agent {
  const workspace = new Workspace(tmp);
  return new Agent({
    provider: new FakeProvider(script),
    model: "m",
    system: "sys",
    tools: builtinTools(),
    workspace,
    policy: new Policy({ workspace, yolo: true }),
    hooks,
  });
}

async function turn(a: Agent, sessionId: string, text: string): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const e of a.run(sessionFor(sessionId), { text })) out.push(e);
  return out;
}

/** Тексты сообщений пользователя сессии. */
const userTexts = (sessionId: string): string[] =>
  buildContext(log.records(sessionId))
    .filter((m) => m.role === "user")
    .map(messageText);
const notices = (events: TurnEvent[]): string[] =>
  events.flatMap((e) => (e.event === "notice" ? [e.text] : []));

/** Verify-команда, которая считает свои запуски строками в `count.txt`. */
function countingVerify(js: string): { command: string; calls: () => number } {
  const counter = join(home, "count.txt");
  const command = bunScript(
    home,
    "verify",
    `require("fs").appendFileSync(${JSON.stringify(posix(counter))}, "x\\n");\n${js}`,
  );
  return {
    command,
    calls: () =>
      existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0,
  };
}

const WRITE = FakeProvider.call("write_file", { file_path: "a.txt", content: "x" });

describe("prepareTurn (PY tests/test_engine.py)", () => {
  // test_prepare_turn_builds_text_and_images
  test("builds text and images", () => {
    writeFileSync(join(tmp, "a.py"), "x = 1\n");
    const state = newState("s");
    state.pendingDiagnostics = "E1 bad";
    state.pinned.add("a.py");
    const prepared = prepareTurn(state, "@researcher look at @a.py", {
      workdir: tmp,
      subagentNames: new Set(["researcher"]),
    });
    expect(prepared.text.startsWith("<diagnostics>\nE1 bad")).toBe(true);
    expect(prepared.text).toContain("<attached: a.py>");
    expect(prepared.text).toContain("Delegate this to the 'researcher' subagent");
    expect(state.pendingDiagnostics).toBe("");
    expect(prepared.images).toEqual([]);
    expect(prepared.titleLine.startsWith("@researcher")).toBe(true);
  });

  // test_prepare_turn_turns_an_image_mention_into_an_image_block
  test("an image mention becomes an image block", () => {
    writeFileSync(
      join(tmp, "shot.png"),
      Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.alloc(16, 0x30)]),
    );
    const prepared = prepareTurn(newState("s"), "what is in @shot.png", {
      workdir: tmp,
      subagentNames: new Set(),
    });
    expect(prepared.images).toHaveLength(1);
    expect(prepared.text).toContain("<image: shot.png>");
  });

  test("exact layout: diagnostics, pinned files, then the line", () => {
    writeFileSync(join(tmp, "p.txt"), "pinned\n");
    const state = newState("s");
    state.pendingDiagnostics = "D";
    state.pinned.add("p.txt");
    const prepared = prepareTurn(state, "hi", { workdir: tmp, subagentNames: new Set() });
    expect(prepared.text).toBe(
      "<diagnostics>\nD\n</diagnostics>\n\n\n\n<attached: p.txt>\npinned\n\n</attached>\n\nhi",
    );
    expect(prepareTurn(state, "hi", { workdir: tmp, subagentNames: new Set() }).text).toBe(
      "\n\n<attached: p.txt>\npinned\n\n</attached>\n\nhi",
    );
  });

  test("delegateLine: only known subagents, Python regex semantics", () => {
    const names = new Set(["researcher", "rev-2", "ревьюер"]);
    expect(delegateLine("@researcher do X", names)).toBe(
      "Delegate this to the 'researcher' subagent using the task tool: do X",
    );
    expect(delegateLine("@rev-2 multi\nline", names)).toBe(
      "Delegate this to the 'rev-2' subagent using the task tool: multi\nline",
    );
    expect(delegateLine("@ревьюер смотри", names)).toContain("'ревьюер' subagent");
    expect(delegateLine("@other do X", names)).toBe("@other do X");
    expect(delegateLine("@researcher", names)).toBe("@researcher");
    expect(delegateLine("@researcher ", names)).toBe("@researcher ");
    // `\s+(.+)`: из двух пробелов один уходит в `.+`
    expect(delegateLine("@researcher  ", names)).toBe(
      "Delegate this to the 'researcher' subagent using the task tool:  ",
    );
    expect(delegateLine(" @researcher x", names)).toBe(" @researcher x");
  });
});

describe("the format/diagnose/verify hooks", () => {
  // test_verify_failure_gets_exactly_one_fixup_turn
  gitTest("a verify failure gets exactly one fix-up turn", async () => {
    await git("init", "-q");
    writeFileSync(join(tmp, "ok.flag"), "");
    await git("add", ".");
    await git("commit", "-qm", "init");
    const c = cfg({ verifyCommand: "test -f fixed.flag" });
    const state = newState(log.create(toAbsPath(tmp)));
    const a = agent(
      [
        FakeProvider.call("write_file", { file_path: "x.txt", content: "1" }),
        FakeProvider.text("done"),
        FakeProvider.call("write_file", { file_path: "fixed.flag", content: "" }),
        FakeProvider.text("fixed"),
      ],
      makeHooks(
        () => state,
        () => c,
      ),
    );
    await beforeTurn(state);
    const events = await turn(a, state.sessionId, "make x");
    const texts = userTexts(state.sessionId);
    expect(texts.filter((t) => t.includes("`test -f fixed.flag` failed"))).toHaveLength(1);
    expect(notices(events).some((n) => n.includes("verify ok"))).toBe(true);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  // test_verify_still_failing_is_a_notice_not_a_loop
  test("verify still failing is a notice, not a loop", async () => {
    const c = cfg({ verifyCommand: "false" });
    const state = newState(log.create(toAbsPath(tmp)));
    const a = agent(
      [
        FakeProvider.call("write_file", { file_path: "x.txt", content: "1" }),
        FakeProvider.text("done"),
        FakeProvider.text("tried"),
      ],
      makeHooks(
        () => state,
        () => c,
      ),
    );
    await beforeTurn(state);
    const events = await turn(a, state.sessionId, "go");
    expect(notices(events).some((n) => n.includes("still failing"))).toBe(true);
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(userTexts(state.sessionId).filter((t) => t.includes("Fix it."))).toHaveLength(1);
  });

  // test_read_only_turn_skips_the_pipeline
  test("a read-only turn skips the pipeline", async () => {
    const c = cfg({ verifyCommand: "false" });
    const state = newState(log.create(toAbsPath(tmp)));
    const a = agent(
      [FakeProvider.call("ls", {}), FakeProvider.text("ok")],
      makeHooks(
        () => state,
        () => c,
      ),
    );
    await beforeTurn(state);
    const events = await turn(a, state.sessionId, "look");
    expect(notices(events).some((n) => n.includes("verify"))).toBe(false);
  });

  // test_mutating_turn_formats_and_carries_diagnostics
  test("a mutating turn formats and carries diagnostics", async () => {
    const c = cfg({
      diagnoseCommand: bunScript(home, "diag", `console.log("a.py:1: fake finding")`),
    });
    const state = newState(log.create(toAbsPath(tmp)));
    const a = agent(
      [
        FakeProvider.call("write_file", { file_path: "a.py", content: "x = 1\n" }),
        FakeProvider.text("wrote"),
      ],
      makeHooks(
        () => state,
        () => c,
      ),
    );
    await beforeTurn(state);
    const events = await turn(a, state.sessionId, "write a.py");
    expect(notices(events).some((n) => n.includes("fake finding"))).toBe(true);
    expect(state.pendingDiagnostics).toContain("fake finding");
  });

  // test_a_missing_state_disables_the_pipeline
  test("a missing state disables the pipeline", async () => {
    const c = cfg({ verifyCommand: "false" });
    const sid = log.create(toAbsPath(tmp));
    const a = agent(
      [FakeProvider.call("write_file", { file_path: "a", content: "" }), FakeProvider.text("k")],
      makeHooks(
        () => null,
        () => c,
      ),
    );
    const events = await turn(a, sid, "go");
    expect(events.some((e) => e.event === "notice")).toBe(false);
    expect(events.at(-1)?.event).toBe("turn_done");
  });

  // test_subagent_turns_do_not_drive_the_parents_pipeline
  test("another session's turns (a subagent's) do not drive the pipeline", async () => {
    const verify = countingVerify("process.exit(1)");
    const c = cfg({ verifyCommand: verify.command });
    const parent = log.create(toAbsPath(tmp));
    const child = log.create(toAbsPath(tmp), { parentId: parent });
    const state = newState(parent);
    const hooks = makeHooks(
      () => state,
      () => c,
    );
    const a = agent(
      [
        FakeProvider.call("write_file", { file_path: "b.txt", content: "2" }, "c1"), // child
        FakeProvider.text("child done"),
        FakeProvider.call("write_file", { file_path: "a.txt", content: "1" }, "p1"), // parent
        FakeProvider.text("parent done"), // verify fails -> one fix-up
        FakeProvider.text("tried"), // still failing
      ],
      hooks,
    );
    await beforeTurn(state);
    // субагент пишет с теми же хуками, но в своей сессии
    const childEvents = await turn(a, child, "write b");
    expect(existsSync(join(tmp, "b.txt"))).toBe(true);
    expect(verify.calls()).toBe(0);
    expect(state.mutated).toBe(false);
    expect(notices(childEvents)).toEqual([]);
    const events = await turn(a, parent, "go");
    expect(events.at(-1)?.event).toBe("turn_done");
    expect(userTexts(parent).filter((t) => t.includes("Fix it."))).toHaveLength(1);
    expect(verify.calls()).toBe(2); // проверка родителя + одна повторная
    expect(userTexts(child).some((t) => t.includes("Fix it."))).toBe(false);
  });
});

describe("verify through the hooks (PY tests/test_verify.py)", () => {
  /** Ход «пишет файл, затем отвечает» с хуками pipeline: (уведомления, тексты пользователя). */
  async function once(c: PipelineConfig, script: ReturnType<typeof FakeProvider.text>[]) {
    const state = newState(log.create(toAbsPath(tmp)));
    const a = agent(
      script,
      makeHooks(
        () => state,
        () => c,
      ),
    );
    await beforeTurn(state);
    const events = await turn(a, state.sessionId, "go");
    return { out: notices(events).join("\n"), users: userTexts(state.sessionId) };
  }

  // test_run_verification_one_retry_then_ok
  test("one retry, then ok", async () => {
    const sentinel = posix(join(home, "ok"));
    const flaky = countingVerify(
      `const fs = require("fs"); if (fs.existsSync(${JSON.stringify(sentinel)})) process.exit(0);` +
        ` fs.writeFileSync(${JSON.stringify(sentinel)}, ""); process.exit(1);`,
    );
    const { out, users } = await once(cfg({ verifyCommand: flaky.command }), [
      WRITE,
      FakeProvider.text("done"),
      FakeProvider.text("fixed"),
    ]);
    expect(users.filter((u) => u.includes("Fix it."))).toHaveLength(1);
    expect(out).toContain("verify ok");
    expect(flaky.calls()).toBe(2);
  });

  // test_run_verification_noop_when_disabled
  test("no-op when disabled", async () => {
    const { out, users } = await once(cfg({ verifyCommand: "" }), [
      WRITE,
      FakeProvider.text("done"),
    ]);
    expect(users).toEqual(["go"]);
    expect(out).not.toContain("verify");
  });

  // test_run_verification_gives_up_after_one_retry
  test("gives up after one retry", async () => {
    const failing = countingVerify("process.exit(1)");
    const { out, users } = await once(cfg({ verifyCommand: failing.command }), [
      WRITE,
      FakeProvider.text("done"),
      FakeProvider.text("tried"),
    ]);
    expect(users.filter((u) => u.includes("Fix it."))).toHaveLength(1);
    expect(failing.calls()).toBe(2); // начальная проверка + одна повторная, третьей нет
    expect(out).toContain("still failing after 1 retry");
  });

  // test_verification_gated_on_mutating_tool
  test("verification is gated on a mutating tool", async () => {
    const passing = countingVerify("process.exit(0)");
    const c = cfg({ verifyCommand: passing.command });
    await once(c, [WRITE, FakeProvider.text("done")]);
    expect(passing.calls()).toBe(1);
    await once(c, [FakeProvider.call("ls", {}), FakeProvider.text("done")]);
    expect(passing.calls()).toBe(1); // read-only ход — проверки нет
  });
});

describe("beforeTurn / formatAndDiagnose / noticeLevel", () => {
  // test_before_turn_ignores_lunas_own_state
  gitTest("beforeTurn ignores Luna's own state", async () => {
    await git("init", "-q");
    writeFileSync(join(tmp, "a.txt"), "x");
    mkdirSync(join(tmp, ".luna"));
    writeFileSync(join(tmp, ".luna", "j.json"), "{}");
    const state = newState("s");
    state.mutated = true;
    state.fixupTurn = "t";
    await beforeTurn(state);
    expect(state.dirtyBefore).toEqual(["a.txt"]);
    expect(state.mutated).toBe(false);
    expect(state.fixupTurn).toBeNull();
  });

  // test_notice_level
  test("noticeLevel", () => {
    expect(noticeLevel("✓ verify ok")).toBe("ok");
    expect(noticeLevel("⚠ verify still failing after 1 retry\nx")).toBe("warn");
    expect(noticeLevel("verify failed\nboom")).toBe("warn");
    expect(noticeLevel("⌁ formatted 2 file(s)")).toBe("dim");
    expect(noticeLevel("a.py:1: E1\na.py:2: E2")).toBe("dim");
    expect(noticeLevel("hook says hi")).toBe("info");
  });

  gitTest("only files that became dirty this turn are formatted", async () => {
    await git("init", "-q");
    writeFileSync(join(tmp, "before.txt"), "user's own edit\n");
    const argvFile = posix(join(home, "argv.txt"));
    const fmtCmd = bunScript(
      home,
      "fmt",
      `require("fs").writeFileSync(${JSON.stringify(argvFile)}, process.argv.slice(2).join("|"))`,
    );
    const state = newState("s");
    await beforeTurn(state);
    expect(state.dirtyBefore).toEqual(["before.txt"]);
    writeFileSync(join(tmp, "new one.txt"), "turn's edit\n");
    const [notes, diag] = await formatAndDiagnose(
      cfg({ formatCommand: fmtCmd }),
      state.dirtyBefore,
    );
    expect(readFileSync(argvFile, "utf8")).toBe("./new one.txt");
    expect(notes).toEqual([{ level: "dim", text: "⌁ formatted 1 file(s)" }]);
    expect(diag).toBe("");
    // ничего нового — ни форматирования, ни диагностики
    rmSync(join(home, "argv.txt"));
    const [none] = await formatAndDiagnose(cfg({ formatCommand: fmtCmd }), [
      "before.txt",
      "new one.txt",
    ]);
    expect(none).toEqual([]);
    expect(existsSync(join(home, "argv.txt"))).toBe(false);
  });

  test("outside a repo the whole project is formatted (no paths)", async () => {
    const argvFile = posix(join(home, "argv.txt"));
    const fmtCmd = bunScript(
      home,
      "fmt",
      `require("fs").writeFileSync(${JSON.stringify(argvFile)}, String(process.argv.length - 2))`,
    );
    const [notes] = await formatAndDiagnose(cfg({ formatCommand: fmtCmd }), []);
    expect(readFileSync(argvFile, "utf8")).toBe("0");
    expect(notes).toEqual([]); // Python: `formatted` пуст — уведомления нет
  });

  /** Форматтер, записывающий свои аргументы; `ran()` — запускался ли, `args()` — с чем. */
  function recordingFormatter() {
    const argvFile = join(home, "argv.txt");
    const command = bunScript(
      home,
      "fmt",
      `require("fs").writeFileSync(${JSON.stringify(posix(argvFile))}, process.argv.slice(2).join("|"))`,
    );
    return { command, ran: () => existsSync(argvFile), args: () => readFileSync(argvFile, "utf8") };
  }
  const BAD_HEAD = "ref: refs/heads/../../evil\n";
  const headPath = () => join(tmp, ".git", "HEAD");

  gitTest("an unreadable repo state (before and after) formats nothing", async () => {
    await git("init", "-q");
    writeFileSync(join(tmp, "users.txt"), "user's own edit\n");
    writeFileSync(headPath(), BAD_HEAD);
    const f = recordingFormatter();
    const diag = recordingFormatter();
    const state = newState("s");
    await beforeTurn(state);
    expect(state.dirtyBefore).toEqual([]);
    expect(state.dirtyUnknown).toBe("unreadable");
    const [notes, text] = await formatAndDiagnose(
      cfg({ formatCommand: f.command, diagnoseCommand: diag.command }),
      state.dirtyBefore,
      { beforeUnknown: state.dirtyUnknown },
    );
    expect(f.ran()).toBe(false);
    expect(notes).toEqual([{ level: "dim", text: SKIPPED_ALL }]);
    expect(noticeLevel(SKIPPED_ALL)).toBe("dim");
    expect(text).toBe("");
  });

  gitTest("a git status timeout is named as such in the skip notice", async () => {
    await git("init", "-q");
    const f = recordingFormatter();
    const [notes, text] = await formatAndDiagnose(cfg({ formatCommand: f.command }), [], {
      beforeUnknown: "timeout",
    });
    expect(f.ran()).toBe(false);
    expect(notes).toEqual([{ level: "dim", text: SKIPPED_ALL_TIMEOUT }]);
    expect(SKIPPED_ALL_TIMEOUT).toBe("⌁ git status timed out; skipped format and diagnostics");
    expect(noticeLevel(SKIPPED_ALL_TIMEOUT)).toBe("dim");
    expect(text).toBe("");
  });

  gitTest("case A: unreadable at turn start, readable at the end — nothing formatted", async () => {
    await git("init", "-q");
    writeFileSync(join(tmp, "users.txt"), "user's own edit\n");
    const good = readFileSync(headPath(), "utf8");
    writeFileSync(headPath(), BAD_HEAD);
    const state = newState("s");
    await beforeTurn(state);
    expect(state.dirtyUnknown).toBe("unreadable");
    writeFileSync(headPath(), good);
    writeFileSync(join(tmp, "turn.txt"), "turn's edit\n");
    const f = recordingFormatter();
    const [notes] = await formatAndDiagnose(cfg({ formatCommand: f.command }), state.dirtyBefore, {
      beforeUnknown: state.dirtyUnknown,
    });
    expect(f.ran()).toBe(false); // users.txt пользователя не тронут
    expect(notes).toEqual([{ level: "dim", text: SKIPPED_ALL }]);
  });

  gitTest("case B: readable at turn start, unreadable at the end — nothing formatted", async () => {
    await git("init", "-q");
    writeFileSync(join(tmp, "users.txt"), "user's own edit\n");
    const state = newState("s");
    await beforeTurn(state);
    expect(state.dirtyUnknown).toBe(false);
    expect(state.dirtyBefore).toEqual(["users.txt"]);
    writeFileSync(join(tmp, "turn.txt"), "turn's edit\n");
    writeFileSync(headPath(), BAD_HEAD);
    const f = recordingFormatter();
    const [notes] = await formatAndDiagnose(cfg({ formatCommand: f.command }), state.dirtyBefore, {
      beforeUnknown: state.dirtyUnknown,
    });
    expect(f.ran()).toBe(false); // ни весь проект, ни `.luna/`
    expect(notes).toEqual([{ level: "dim", text: SKIPPED_ALL }]);
  });

  gitTest("through the hooks: the skip is a notice, verify still runs", async () => {
    await git("init", "-q");
    writeFileSync(headPath(), BAD_HEAD);
    const f = recordingFormatter();
    const c = cfg({ formatCommand: f.command, verifyCommand: "true" });
    const state = newState(log.create(toAbsPath(tmp)));
    const a = agent(
      [WRITE, FakeProvider.text("done")],
      makeHooks(
        () => state,
        () => c,
      ),
    );
    await beforeTurn(state);
    const events = await turn(a, state.sessionId, "go");
    expect(f.ran()).toBe(false);
    expect(notices(events)).toEqual([SKIPPED_ALL, "✓ verify ok"]);
  });

  test("a turn cancelled during verify: no verify notice, no fix-up armed", async () => {
    const c = cfg({ verifyCommand: bunScript(home, "slow", "setTimeout(() => {}, 60_000)") });
    expect(await verifyStep(c, AbortSignal.abort())).toBeNull();
    const state = newState("s");
    state.mutated = true;
    const hooks = makeHooks(
      () => state,
      () => c,
    );
    const ctrl = new AbortController();
    const merged = hooks.run(
      "turn_end",
      { session_id: "s", turn_id: "t" },
      { signal: ctrl.signal },
    );
    setTimeout(() => ctrl.abort(), 300);
    expect((await merged).notices).toEqual([]);
    // функция хука доживает после отмены: verify убит, и до 1.5 с ждём, не взведёт ли она
    // повтор (без исправления `fixupTurn` становился "t" сразу после убийства команды)
    const started = Date.now();
    while (Date.now() - started < 1_500 && state.fixupTurn === null) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(state.fixupTurn).toBeNull();
  });
});
