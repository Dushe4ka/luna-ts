/**
 * Автопрофили: анализ, файлы, версии, откат, отключение, часовое окно (порт
 * `PY/tests/test_autoprofiles.py`). Часы — подменяемые, провайдер — `FakeProvider`.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  AssemblyLog,
  FakeProvider,
  ProviderError,
  parseSubagentsToml,
  type RunRecord,
  tryFileLock,
  userConfigDir,
} from "@luna/core";
import { parse } from "smol-toml";
import {
  AutoProfiles,
  closeJournals,
  deliverNotices,
  EVERY,
  HOUR,
  type ProfileLock,
} from "../src/extensions/autoprofiles.ts";
import { SubagentCatalog } from "../src/extensions/subagents.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

const POSIX = process.platform !== "win32";

class Clock {
  now = 1_000_000;
  /** Следующая секунда (время записи журнала: порядок записей детерминирован). */
  tick = (): number => {
    this.now += 1;
    return this.now;
  };
}

let tmp: string;
let env: Env;
let wd: string;
let journal: AssemblyLog;
let clock: Clock;
let auto: AutoProfiles;

beforeEach(() => {
  ({ tmp, env } = makeEnv("автопрофили-"));
  wd = join(tmp, "проект с пробелом");
  mkdirSync(wd);
  wd = realpathSync.native(wd);
  journal = new AssemblyLog(join(tmp, "s.db"));
  clock = new Clock();
  auto = new AutoProfiles(journal, { env, clock: () => clock.now });
});
afterEach(() => {
  journal.close();
  closeJournals();
  cleanup(tmp);
});

interface AddRuns {
  workdir: string;
  ok?: (i: number) => boolean;
  tools?: string[];
  mutating?: string[];
}

function addRuns(n: number, opts: AddRuns): number[] {
  const { workdir, ok = () => true, tools = ["read_file"], mutating = [] } = opts;
  return Array.from(
    { length: n },
    (_, i) =>
      journal.record({
        workdir,
        parentSession: "p",
        childSession: `c${i}`,
        baseProfile: "general-purpose",
        dynamic: true,
        spec: {
          name: "general-purpose",
          prompt: "Write a SQL migration",
          tools,
          skills: [],
          model: null,
          context: "",
        },
        task: "add column",
        ok: ok(i),
        cancelled: false,
        hitMaxSteps: false,
        steps: 2,
        cost: 0,
        mutating,
        now: clock.tick(),
      }).id,
  );
}

function staticRuns(
  n: number,
  opts: { workdir: string; ok: (i: number) => boolean; dynamic?: boolean; name?: string },
): void {
  for (let i = 0; i < n; i++) {
    journal.record({
      workdir: opts.workdir,
      parentSession: "p",
      childSession: `s${i}`,
      baseProfile: opts.name ?? "migration-writer",
      dynamic: opts.dynamic ?? false,
      spec: { tools: [] },
      task: "t",
      ok: opts.ok(i),
      cancelled: false,
      hitMaxSteps: false,
      steps: 1,
      cost: 0,
      now: clock.tick(),
    });
  }
}

const item = (ids: number[], over: Record<string, unknown> = {}) => ({
  name: "migration-writer",
  description: "Writes migrations",
  prompt: "You write SQL migrations.",
  tools: ["read_file"],
  skills: [],
  model: null,
  context: "",
  max_steps: 20,
  runs: ids,
  ...over,
});

const reply = (ids: number[], over: Record<string, unknown> = {}) =>
  FakeProvider.text(JSON.stringify({ profiles: [item(ids, over)] }));

const payload = (profiles: unknown[]) => FakeProvider.text(JSON.stringify({ profiles }));

const projectFile = () => join(wd, ".luna", "subagents.toml");
const userFile = () => join(userConfigDir(env), "subagents.toml");

function table(path: string, name: string): Record<string, unknown> {
  const doc = parse(readFileSync(path, "utf8")) as { subagent: Record<string, unknown> };
  return doc.subagent[name] as Record<string, unknown>;
}

const distill = (provider: FakeProvider, allowWrite = false) =>
  auto.distill(provider, "fast", { allowWrite });

const writeProject = (text: string) => {
  mkdirSync(dirname(projectFile()), { recursive: true });
  writeFileSync(projectFile(), text);
};

test("saves to the project file and notifies", async () => {
  const ids = addRuns(6, { workdir: wd, ok: (i) => i !== 0 });
  const provider = new FakeProvider([reply(ids)]);
  const report = await distill(provider);
  expect(provider.requests).toHaveLength(1);
  expect(report.saved).toEqual(["Luna сохранила профиль `migration-writer` (5/6 успешно)"]);
  const saved = table(projectFile(), "migration-writer");
  expect(saved.auto).toBe(true);
  expect(saved.version).toBe(1);
  expect("unsafe" in saved).toBe(false);
  expect(journal.pending()).toEqual([]);
  expect(deliverNotices(journal, () => {})).toBe(1);
  // сохранённый файл читается как обычный профиль
  const specs = parseSubagentsToml(projectFile(), readFileSync(projectFile(), "utf8"), {});
  const spec = specs["migration-writer"];
  expect(spec?.auto).toBe(true);
  expect(spec?.maxSteps).toBe(20);
});

test("the saved profile keeps the Python key order", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  expect(Object.keys(table(projectFile(), "migration-writer"))).toEqual([
    "description",
    "prompt",
    "tools",
    "max_steps",
    "auto",
    "version",
  ]);
  expect(readFileSync(projectFile(), "utf8")).toStartWith("[subagent.migration-writer]\n");
});

test("two workdirs go to the user file", async () => {
  const a = join(tmp, "a");
  const b = join(tmp, "b");
  const ids = [...addRuns(3, { workdir: a }), ...addRuns(3, { workdir: b })];
  await distill(new FakeProvider([reply(ids)]));
  expect(table(userFile(), "migration-writer")).toBeDefined();
  expect(existsSync(join(a, ".luna", "subagents.toml"))).toBe(false);
});

test("below the threshold nothing is saved", async () => {
  const ids = addRuns(4, { workdir: wd });
  const report = await distill(new FakeProvider([reply(ids)]));
  expect(report.saved).toEqual([]);
  expect(report.rejected[0]?.[0]).toBe("migration-writer");
  expect(journal.pending()).toHaveLength(4);
});

test("a manual profile is never touched", async () => {
  const original = '# mine\n[subagent.migration-writer]\nprompt = "hand"\n';
  writeProject(original);
  const ids = addRuns(6, { workdir: wd });
  const report = await distill(new FakeProvider([reply(ids)]));
  expect(report.saved).toEqual([]);
  expect(report.rejected[0]?.[1]).toContain("hand-written");
  expect(readFileSync(projectFile(), "utf8")).toBe(original);
});

test("a built-in name is protected", async () => {
  const ids = addRuns(6, { workdir: wd });
  const report = await distill(new FakeProvider([reply(ids, { name: "researcher" })]));
  expect(report.saved).toEqual([]);
});

test("an auto profile update bumps the version and keeps comments", async () => {
  writeProject('# keep me\n[subagent.other]\nprompt = "x"  # and me\n');
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  clock.now += HOUR;
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  const text = readFileSync(projectFile(), "utf8");
  expect(text).toContain("# keep me");
  expect(text).toContain("# and me");
  expect(text).toStartWith('# keep me\n[subagent.other]\nprompt = "x"  # and me\n');
  expect(table(projectFile(), "migration-writer").version).toBe(2);
  expect(journal.versions("migration-writer").map((v) => v.action)).toEqual(["update", "save"]);
});

test("write ceiling and unsafe", async () => {
  const ids = addRuns(5, { workdir: wd, tools: ["read_file", "write_file"] });
  const denied = await distill(new FakeProvider([reply(ids, { tools: ["write_file"] })]), false);
  expect(denied.saved).toEqual([]);
  expect(denied.rejected[0]?.[1]).toContain("allow_write");
  clock.now += HOUR;
  const allowed = await distill(new FakeProvider([reply(ids, { tools: ["write_file"] })]), true);
  expect(allowed.saved).toHaveLength(1);
  expect(table(projectFile(), "migration-writer").unsafe).toBe(true);
});

test("an unsafe MCP tool the runs used makes the profile unsafe, a read-only one does not", async () => {
  const ids = addRuns(5, { workdir: wd, tools: ["read_file", "db_query"], mutating: ["db_query"] });
  const report = await distill(new FakeProvider([reply(ids, { tools: ["db_query"] })]), true);
  expect(report.saved).toHaveLength(1);
  expect(table(projectFile(), "migration-writer").unsafe).toBe(true);
  clock.now += HOUR;
  const more = addRuns(5, { workdir: wd, tools: ["read_file"] });
  await distill(new FakeProvider([reply(more, { name: "reader-one" })]), true);
  expect("unsafe" in table(projectFile(), "reader-one")).toBe(false);
});

test("hour gate and single flight", async () => {
  const ids = addRuns(6, { workdir: wd });
  const provider = new FakeProvider([reply(ids), reply(ids)]);
  const [first, second] = await Promise.all([
    auto.distill(provider, "fast", { allowWrite: false }),
    auto.distill(provider, "fast", { allowWrite: false }),
  ]);
  expect(provider.requests).toHaveLength(1);
  expect(`${first?.skipped}${second?.skipped}`).toContain("recently");
  clock.now += HOUR - 60;
  expect((await auto.distill(provider, "fast", { allowWrite: false })).skipped).toContain(
    "recently",
  );
  expect(provider.requests).toHaveLength(1);
});

test("two journals on one database (two processes) make one request", async () => {
  const ids = addRuns(6, { workdir: wd });
  const other = new AssemblyLog(join(tmp, "s.db"));
  try {
    const second = new AutoProfiles(other, { env, clock: () => clock.now });
    const provider = new FakeProvider([reply(ids), reply(ids)]);
    const reports = await Promise.all([
      auto.distill(provider, "fast", { allowWrite: false }),
      second.distill(provider, "fast", { allowWrite: false }),
    ]);
    expect(provider.requests).toHaveLength(1);
    expect(reports.filter((r) => r.skipped.includes("recently"))).toHaveLength(1);
  } finally {
    other.close();
  }
});

test("the skip text says how long to wait", async () => {
  addRuns(6, { workdir: wd });
  await distill(new FakeProvider([payload([])]));
  clock.now += 30 * 60 + 1;
  expect((await distill(new FakeProvider([]))).skipped).toBe(
    "analysis ran recently; next in 30 min",
  );
});

test("a failed request still counts for the gate", async () => {
  addRuns(6, { workdir: wd });
  const broken = new FakeProvider([[new ProviderError("boom", "server")]]);
  const report = await distill(broken);
  expect(report.skipped).toBe("analysis failed: boom");
  const again = new FakeProvider([reply([])]);
  expect((await distill(again)).skipped).toContain("recently");
  expect(broken.requests).toHaveLength(1);
  expect(again.requests).toHaveLength(0);
});

test("an empty journal makes no request", async () => {
  const provider = new FakeProvider([]);
  expect((await distill(provider)).skipped).toBe("nothing new in the journal");
  expect(provider.requests).toHaveLength(0);
});

test("a garbage reply saves nothing", async () => {
  addRuns(6, { workdir: wd });
  const report = await distill(new FakeProvider([FakeProvider.text("sorry, no JSON")]));
  expect(report.saved).toEqual([]);
  expect(report.rejected).toEqual([]);
  expect(report.lines()).toEqual(["no repeating assemblies found"]);
});

test("a broken TOML is not overwritten", async () => {
  writeProject("[subagent.x\n");
  const ids = addRuns(6, { workdir: wd });
  const report = await distill(new FakeProvider([reply(ids)]));
  expect(report.saved).toEqual([]);
  expect(report.rejected[0]?.[1]).toContain("cannot read");
  expect(readFileSync(projectFile(), "utf8")).toBe("[subagent.x\n");
});

test("due by count and weekly", () => {
  expect(auto.dueWeekly()).toBe(false);
  addRuns(EVERY - 1, { workdir: wd });
  expect(auto.dueByCount()).toBe(false);
  expect(auto.dueWeekly()).toBe(true);
  addRuns(1, { workdir: wd });
  expect(auto.dueByCount()).toBe(true);
});

test("auto-disable", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  staticRuns(5, { workdir: wd, ok: (i) => i === 0 });
  const text = auto.checkDisable("migration-writer");
  expect(text).toBe("Luna отключила профиль `migration-writer`: из последних 5 запусков успешны 1");
  expect(table(projectFile(), "migration-writer").disabled).toBe(true);
  const specs = parseSubagentsToml(projectFile(), readFileSync(projectFile(), "utf8"), {});
  expect("migration-writer" in specs).toBe(false);
  expect(auto.checkDisable("migration-writer")).toBeNull(); // уже выключен
  expect(deliverNotices(journal, () => {})).toBe(2);
});

test("undo restores the previous version, then removes", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  clock.now += HOUR;
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  expect(auto.undo("migration-writer")).toBe("migration-writer: restored version 1");
  expect(table(projectFile(), "migration-writer").version).toBe(1);
  expect(auto.undo("migration-writer")).toBe("migration-writer: removed");
  const doc = parse(readFileSync(projectFile(), "utf8")) as { subagent?: Record<string, unknown> };
  expect("migration-writer" in (doc.subagent ?? {})).toBe(false);
  expect(auto.undo("migration-writer")).toBe("nothing to undo for migration-writer");
});

test("undo refuses after a hand edit", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  writeFileSync(
    projectFile(),
    readFileSync(projectFile(), "utf8").replace("You write SQL migrations.", "Edited by me."),
  );
  const before = readFileSync(projectFile(), "utf8");
  expect(auto.undo("migration-writer")).toContain("by hand");
  expect(readFileSync(projectFile(), "utf8")).toBe(before);
});

test("disable and enable a manual profile; a built-in cannot be disabled", () => {
  writeProject('[subagent.mine]\nprompt = "p"\n');
  expect(auto.setDisabled("mine", true, { workdir: wd })).toBe(`mine: disabled (${projectFile()})`);
  expect(table(projectFile(), "mine").disabled).toBe(true);
  expect(auto.setDisabled("mine", false, { workdir: wd })).toBe(`mine: enabled (${projectFile()})`);
  expect("disabled" in table(projectFile(), "mine")).toBe(false);
  expect(auto.setDisabled("researcher", true, { workdir: wd })).toBe(
    "profile 'researcher' is not defined in a subagents.toml " +
      "(built-in profiles cannot be disabled here)",
  );
});

test("history lines", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  const lines = auto.history();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(
    /^\d{4}-\d\d-\d\d \d\d:\d\d {2}save {4}migration-writer v1 {2}.*subagents\.toml$/,
  );
  auto.undo("migration-writer");
  expect(auto.history("migration-writer")[1]).toEndWith(" (undone)");
});

test("a made-up model is not saved", async () => {
  const ids = addRuns(5, { workdir: wd });
  const report = await distill(
    new FakeProvider([payload([item(ids, { model: "gpt-made-up", description: "d" })])]),
  );
  expect(report.saved).toHaveLength(1);
  expect("model" in table(projectFile(), "migration-writer")).toBe(false);
});

test("a known model is kept", async () => {
  const ids = Array.from(
    { length: 5 },
    (_, i) =>
      journal.record({
        workdir: wd,
        parentSession: "p",
        childSession: `c${i}`,
        baseProfile: "general-purpose",
        dynamic: true,
        spec: { prompt: "x", tools: ["read_file"], skills: [], model: "real-m" },
        task: "t",
        ok: true,
        cancelled: false,
        hitMaxSteps: false,
        steps: 1,
        cost: 0,
        now: clock.tick(),
      }).id,
  );
  await distill(new FakeProvider([payload([item(ids, { model: "real-m" })])]));
  expect(table(projectFile(), "migration-writer").model).toBe("real-m");
});

test("a duplicate name in one analysis", async () => {
  const ids = addRuns(6, { workdir: wd });
  const report = await distill(new FakeProvider([payload([item(ids), item(ids)])]));
  expect(report.saved).toHaveLength(1);
  expect(report.rejected).toEqual([["migration-writer", "duplicate name in this analysis"]]);
  expect(journal.versions("migration-writer")).toHaveLength(1);
});

test("a run counts for one profile only", async () => {
  const ids = addRuns(9, { workdir: wd });
  const report = await distill(
    new FakeProvider([
      payload([
        item(ids.slice(0, 6), { name: "first-one" }),
        item(ids.slice(3), { name: "second-one" }),
      ]),
    ]),
  );
  expect(report.saved).toHaveLength(1);
  expect(report.saved[0]).toContain("first-one");
  expect(report.rejected).toEqual([["second-one", "only 3 runs (needs 5)"]]);
  const names = ids.map((i) => (journal.get(i) as RunRecord).profileName);
  expect(names).toEqual([...Array(6).fill("first-one"), null, null, null]);
});

test("a manual user profile blocks a project auto profile", async () => {
  mkdirSync(dirname(userFile()), { recursive: true });
  writeFileSync(userFile(), '[subagent.migration-writer]\nprompt = "hand"\n');
  const ids = addRuns(6, { workdir: wd });
  const report = await distill(new FakeProvider([reply(ids)]));
  expect(report.saved).toEqual([]);
  expect(report.rejected[0]?.[1]).toContain("hand-written");
  expect(existsSync(projectFile())).toBe(false);
});

for (const value of ["subagent = 1\n", "subagent = { x = { prompt = 'p' } }\n"]) {
  test(`a 'subagent' key that is not a table is rejected (${value.trim()})`, async () => {
    writeProject(value);
    const ids = addRuns(6, { workdir: wd });
    const report = await distill(new FakeProvider([reply(ids)]));
    expect(report.saved).toEqual([]);
    expect(report.rejected[0]?.[1]).toContain("'subagent' must be a table");
    expect(readFileSync(projectFile(), "utf8")).toBe(value);
  });
}

test("dotted subagent keys still take a new profile", async () => {
  writeProject('subagent.mine.prompt = "p"\n');
  const report = await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  expect(report.saved).toHaveLength(1);
  expect(table(projectFile(), "mine")).toEqual({ prompt: "p" });
  expect(table(projectFile(), "migration-writer").version).toBe(1);
});

test("enable after an auto-disable sticks", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  staticRuns(5, { workdir: wd, ok: () => false });
  expect(auto.checkDisable("migration-writer")).not.toBeNull();
  clock.tick();
  auto.setDisabled("migration-writer", false, { workdir: wd });
  staticRuns(1, { workdir: wd, ok: () => true });
  expect(auto.checkDisable("migration-writer")).toBeNull();
  expect("disabled" in table(projectFile(), "migration-writer")).toBe(false);
});

test("dynamic runs and runs in another project do not disable", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  staticRuns(5, { workdir: wd, ok: () => false, dynamic: true });
  staticRuns(5, { workdir: join(wd, "elsewhere"), ok: () => false });
  expect(auto.checkDisable("migration-writer")).toBeNull();
});

test("an update starts a fresh window", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  staticRuns(4, { workdir: wd, ok: () => false });
  clock.now += HOUR;
  const report = await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  expect(report.saved).toHaveLength(1); // v2
  staticRuns(1, { workdir: wd, ok: () => false });
  expect(auto.checkDisable("migration-writer")).toBeNull();
});

test.if(POSIX)("a symlinked user file stays a symlink and keeps its mode", () => {
  const real = join(tmp, "dotfiles", "subagents.toml");
  mkdirSync(dirname(real));
  writeFileSync(real, '[subagent.mine]\nprompt = "p"\n');
  chmodSync(real, 0o640);
  mkdirSync(dirname(userFile()), { recursive: true });
  symlinkSync(real, userFile());
  expect(auto.setDisabled("mine", true, { workdir: wd })).toBe(`mine: disabled (${userFile()})`);
  expect(lstatSync(userFile()).isSymbolicLink()).toBe(true);
  expect(table(real, "mine").disabled).toBe(true);
  expect(statSync(real).mode & 0o777).toBe(0o640);
  expect(existsSync(join(dirname(real), ".subagents.toml.lock"))).toBe(false);
});

for (const via of ["file", "directory"] as const) {
  test.if(POSIX)(`a project ${via} symlink leading outside the project is refused`, async () => {
    const outside = join(tmp, "чужой", "Cargo.toml");
    mkdirSync(dirname(outside));
    const original = '# not ours\n[package]\nname = "x"\n[subagent.mine]\nprompt = "p"\n';
    writeFileSync(outside, original);
    if (via === "file") {
      mkdirSync(dirname(projectFile()));
      symlinkSync(outside, projectFile());
    } else {
      // `.luna` целиком ведёт наружу; файл внутри называется как надо
      writeFileSync(join(dirname(outside), "subagents.toml"), original);
      symlinkSync(dirname(outside), dirname(projectFile()));
    }
    const target = via === "file" ? outside : join(dirname(outside), "subagents.toml");
    const report = await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
    expect(report.saved).toEqual([]);
    expect(report.rejected).toEqual([
      ["migration-writer", `${projectFile()} links outside the project`],
    ]);
    expect(auto.setDisabled("mine", true, { workdir: wd })).toBe(
      `${projectFile()} links outside the project`,
    );
    expect(readFileSync(target, "utf8")).toBe(original);
    expect(readdirSync(dirname(outside)).filter((n) => n.endsWith(".lock"))).toEqual([]);
  });
}

test("checkDisable does not wait for a busy lock", async () => {
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  staticRuns(5, { workdir: wd, ok: () => false });
  const release = tryFileLock(join(dirname(projectFile()), ".subagents.toml.lock"));
  expect(release).not.toBeNull();
  const before = readFileSync(projectFile(), "utf8");
  const started = Date.now();
  try {
    expect(auto.checkDisable("migration-writer")).toBeNull();
  } finally {
    release?.();
  }
  expect(Date.now() - started).toBeLessThan(1000);
  expect(readFileSync(projectFile(), "utf8")).toBe(before);
  // lock свободен: следующий запуск выключает профиль
  expect(auto.checkDisable("migration-writer")).not.toBeNull();
});

test("every file edit holds the cross-process lock", () => {
  writeProject('[subagent.mine]\nprompt = "p"\n');
  const held: string[] = [];
  const changes: boolean[] = [];
  const lock: ProfileLock = (lockPath, fn) => {
    held.push(lockPath);
    const before = readFileSync(projectFile(), "utf8");
    try {
      return { value: fn() };
    } finally {
      changes.push(readFileSync(projectFile(), "utf8") !== before);
    }
  };
  const locked = new AutoProfiles(journal, { env, clock: () => clock.now, lock });
  locked.setDisabled("mine", true, { workdir: wd });
  locked.undo("mine");
  expect(table(projectFile(), "mine")).toEqual({ prompt: "p" });
  const lockFile = join(dirname(projectFile()), ".subagents.toml.lock");
  expect(held).toEqual([lockFile, lockFile]);
  expect(changes).toEqual([true, true]); // запись — только под lock
});

test("a saved project profile is live in the catalog of the same session (R1)", async () => {
  const catalog = new SubagentCatalog({ workdir: wd, env, onWarn: () => {} });
  expect(catalog.names().has("migration-writer")).toBe(false);
  await distill(new FakeProvider([reply(addRuns(5, { workdir: wd }))]));
  expect(catalog.current()["migration-writer"]?.auto).toBe(true);
  clock.now += 1;
  auto.setDisabled("migration-writer", true, { workdir: wd });
  expect(catalog.names().has("migration-writer")).toBe(false);
  auto.setDisabled("migration-writer", false, { workdir: wd });
  expect(catalog.names().has("migration-writer")).toBe(true);
});
