// Перенос PY/packages/luna-core/tests/test_hooks.py (все 12 тестов).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  CommandHook,
  type HookEntry,
  type HookResult,
  Hooks,
  LunaError,
  loadCommandHooks,
  ShellNotFound,
  toAbsPath,
} from "@luna/core";
import { pyFixed, pyFormatG, pyJsonDumps } from "../src/policy/pystr.ts";

const POSIX = process.platform !== "win32";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ret = async (value: HookResult) => value;

/** `path` в кавычках для sh/Git Bash (прямые слэши, чтобы обратные не потерялись). */
const sh = (path: string) => `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;

let dir: AbsPath;
const savedEnv = { ...process.env };
beforeEach(() => {
  dir = toAbsPath(mkdtempSync(join(tmpdir(), "хуки-")));
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  rmSync(dir, { recursive: true, force: true });
});

test("chain modifies args and first block wins", async () => {
  const hooks = new Hooks();
  const seen: unknown[] = [];
  const addFlag = async (p: Record<string, unknown>) => {
    const args = p.args as Record<string, unknown>;
    seen.push({ ...args });
    return { args: { ...args, timeout: 5 } };
  };
  const blocker = async (p: Record<string, unknown>) => {
    seen.push({ ...(p.args as Record<string, unknown>) });
    return { block: true, message: "no rm" };
  };
  const never = async (): Promise<HookResult> => {
    throw new Error("not reached");
  };
  hooks.add("pre_tool", addFlag, { match: "execute" });
  hooks.add("pre_tool", blocker, { match: "exec*" });
  hooks.add("pre_tool", never);
  const res = await hooks.run("pre_tool", { args: { command: "rm x" } }, { tool: "execute" });
  expect(res.block).toBe(true);
  expect(res.message).toBe("no rm");
  expect(seen[1]).toEqual({ command: "rm x", timeout: 5 });
  expect(res.notices).toEqual([]);
});

test("match filters by tool and context joins", async () => {
  const hooks = new Hooks();
  hooks.add("post_tool", () => ret({ context: "lint ok" }), { match: "edit_file" });
  hooks.add("post_tool", () => ret({ context: "types ok" }), { match: "*" });
  expect((await hooks.run("post_tool", {}, { tool: "read_file" })).context).toBe("types ok");
  expect((await hooks.run("post_tool", {}, { tool: "edit_file" })).context).toBe(
    "lint ok\n\ntypes ok",
  );
});

test("failures and timeouts become notices", async () => {
  const hooks = new Hooks();
  const boom = async (): Promise<HookResult> => {
    throw new Error("bad");
  };
  const slow = async () => {
    await sleep(10_000);
    return null;
  };
  hooks.add("turn_end", boom);
  hooks.add("turn_end", slow, { timeoutMs: 100 });
  const res = await hooks.run("turn_end", {});
  expect(res.block).toBe(false);
  expect(res.notices).toEqual(["hook boom failed: Error: bad", "hook slow timed out after 0.1s"]);
});

test("an unknown hook point is a LunaError", () => {
  const hooks = new Hooks();
  // @ts-expect-error: проверка на входе из нетипизированного кода
  expect(() => hooks.add("nonsense", async () => null)).toThrow(LunaError);
});

test("command hook exit codes", async () => {
  const script = join(dir, "hook.js");
  writeFileSync(
    script,
    [
      "const p = JSON.parse(await Bun.stdin.text());",
      "const cmd = p.args.command ?? '';",
      "if (cmd.includes('rm')) { console.error('dangerous'); process.exit(2); }",
      "if (cmd.includes('warn')) { console.error('meh'); process.exit(1); }",
      "console.log('checked ' + p.tool);",
    ].join("\n"),
  );
  const hook = new CommandHook(`${sh(process.execPath)} ${sh(script)}`, { cwd: dir });
  const ok = await hook({ tool: "execute", args: { command: "ls" } });
  expect(ok.context).toBe("checked execute");
  expect(ok.block).toBeFalsy();
  const blocked = await hook({ tool: "execute", args: { command: "rm -rf x" } });
  expect(blocked.block).toBe(true);
  expect(blocked.message).toBe("dangerous");
  const warned = await hook({ tool: "execute", args: { command: "warn" } });
  expect(warned.block).toBeFalsy();
  expect(warned.notices?.[0]).toBe(`hook \`${hook.command}\` exited 1: meh`);
});

test("command hook gets the payload as Python JSON with non-ASCII as is", async () => {
  const out = join(dir, "payload");
  const hook = new CommandHook(`cat > ${sh(out)}`, { cwd: dir });
  await hook({ tool: "x", args: { command: "привет", n: [1, true, null] } });
  expect(readFileSync(out, "utf8")).toBe(
    '{"tool": "x", "args": {"command": "привет", "n": [1, true, null]}}',
  );
});

test("command hook timeout kills whole process group", async () => {
  const marker = join(dir, "marker").replaceAll("\\", "/");
  // оболочка уводит в фон внука, который через ~2 с создал бы `marker`, а сама спит дольше;
  // таймаут 0.5 с должен убить всю группу (с внуком), а не только оболочку
  const hook = new CommandHook(`sh -c '(sleep 2; touch '${marker}') & sleep 30'`, {
    cwd: dir,
    timeoutMs: 500,
  });
  const start = Date.now();
  const result = await hook({ tool: "execute", args: {} });
  const elapsed = Date.now() - start;
  expect(result.block).toBeFalsy();
  expect(result.notices?.[0]).toContain("timed out after 0.5s");
  expect(elapsed).toBeLessThan(2_500);
  await sleep(2_500);
  expect(existsSync(join(dir, "marker"))).toBe(false);
});

test.skipIf(!POSIX)(
  "command hook timeout does not wait for a survivor holding the pipes",
  async () => {
    const pidfile = join(dir, "pid");
    const script = join(dir, "survivor.js");
    // процесс в своей сессии (как `os.setsid()`) переживает kill группы и держит pipe
    writeFileSync(
      script,
      [
        'const { spawn } = require("node:child_process");',
        'const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"],',
        '  { detached: true, stdio: ["ignore", "inherit", "inherit"] });',
        `require("node:fs").writeFileSync(${JSON.stringify(pidfile)}, String(c.pid));`,
        "setTimeout(() => {}, 20000);",
      ].join("\n"),
    );
    const hook = new CommandHook(`${sh(process.execPath)} ${sh(script)} & sleep 30`, {
      cwd: dir,
      timeoutMs: 500,
    });
    const start = Date.now();
    try {
      const result = await hook({ tool: "execute", args: {} });
      expect(result.notices?.[0]).toContain("timed out");
      expect(Date.now() - start).toBeLessThan(10_000);
    } finally {
      if (existsSync(pidfile)) {
        try {
          process.kill(Number(readFileSync(pidfile, "utf8")), "SIGKILL");
        } catch {
          // уже завершился
        }
      }
    }
  },
);

test("load command hooks from config", async () => {
  const hooks = loadCommandHooks(
    [
      { event: "pre_tool", match: "execute", command: "exit 2", timeout: 5 },
      { event: "nonsense", command: "true" } as unknown as HookEntry,
    ],
    dir,
  );
  expect(hooks.size).toBe(1);
  expect((await hooks.run("pre_tool", { args: {} }, { tool: "execute" })).block).toBe(true);
  expect((await hooks.run("pre_tool", { args: {} }, { tool: "ls" })).block).toBe(false);
});

test("payload is json serialisable contract", async () => {
  const payload = { event: "pre_tool", tool: "x", args: {}, session_id: "s" };
  const want = '{"event": "pre_tool", "tool": "x", "args": {}, "session_id": "s"}';
  expect(pyJsonDumps(payload)).toBe(want);
  const out = join(dir, "stdin");
  await new CommandHook(`cat > ${sh(out)}`, { cwd: dir })(payload);
  expect(readFileSync(out, "utf8")).toBe(want);
});

test.skipIf(!POSIX)("a hook killed by a signal reports the negative code", async () => {
  const hook = new CommandHook("echo boom 1>&2; kill -9 $$", { cwd: dir });
  const result = await hook({ tool: "x", args: {} });
  expect(result.notices).toEqual(["hook `echo boom 1>&2; kill -9 $$` exited -9: boom"]);
});

test.skipIf(!POSIX)("a daemon holding stdout after exit 0 does not hold the hook", async () => {
  const start = Date.now();
  const result = await new CommandHook("sleep 20 & echo hi", { cwd: dir })({ tool: "x" });
  expect(result.context).toBe("hi");
  expect(Date.now() - start).toBeLessThan(2_000);
});

test("command hook env is scrubbed of secrets", async () => {
  process.env.OPENAI_API_KEY = "sk-hook-leak";
  process.env.GITHUB_TOKEN = "ghp-hook-pass";
  const hook = new CommandHook("env", { cwd: dir, envPassthrough: ["GITHUB_TOKEN"] });
  const result = await hook({ event: "pre_tool" });
  expect(result.context).toContain("ghp-hook-pass");
  expect(result.context).not.toContain("sk-hook-leak");
});

test("load command hooks passes env passthrough", async () => {
  process.env.GITHUB_TOKEN = "ghp-hook-pass";
  const out = join(dir, "out");
  const entries: HookEntry[] = [
    { event: "turn_end", command: `printenv GITHUB_TOKEN > ${sh(out)}` },
  ];
  const hooks = loadCommandHooks(entries, dir, { envPassthrough: ["GITHUB_TOKEN"] });
  await hooks.run("turn_end", { event: "turn_end" });
  expect(readFileSync(out, "utf8").trim()).toBe("ghp-hook-pass");
});

test("command hook with null match matches every tool", async () => {
  const hooks = loadCommandHooks([{ event: "pre_tool", match: null, command: "exit 2" }], dir);
  expect((await hooks.run("pre_tool", { args: {} }, { tool: "execute" })).block).toBe(true);
  expect((await hooks.run("pre_tool", { args: {} }, { tool: "ls" })).block).toBe(true);
});

test("command hook without a shell is a notice", async () => {
  const missing = (): readonly string[] => {
    throw new ShellNotFound("нужен Git Bash");
  };
  const hook = new CommandHook("echo hi", { cwd: dir, timeoutMs: 5_000, shell: missing });
  const result = await hook({ tool: "x", args: {} });
  expect(result.block).toBeFalsy();
  expect(result.notices?.[0]).toBe("hook `echo hi` not run: нужен Git Bash");
});

test("command hook name is the first word of the command", () => {
  expect(new CommandHook("  ruff check .", { cwd: dir }).hookName).toBe("ruff");
  expect(new CommandHook("   ", { cwd: dir }).hookName).toBe("command");
});

test("pyFormatG matches Python format(n, 'g')", () => {
  const cases: [number, string][] = [
    [0.1, "0.1"],
    [65, "65"],
    [0.5, "0.5"],
    [60, "60"],
    [1e-5, "1e-05"],
    [1234567, "1.23457e+06"],
    [123456, "123456"],
    [2.5e-4, "0.00025"],
    [100000, "100000"],
    [1e6, "1e+06"],
    // точные двоичные середины: округление к чётному, как в Python
    [1234565, "1.23456e+06"],
    [123456.5, "123456"],
    [1234575, "1.23458e+06"],
    [12345650, "1.23456e+07"],
    [0.0001234565, "0.000123457"],
    [-2.5, "-2.5"],
  ];
  for (const [n, want] of cases) expect(pyFormatG(n)).toBe(want);
});

test("pyJsonDumps matches Python json.dumps(ensure_ascii=False)", () => {
  const value = { a: [1, 2.5, 1e21, "é\n\x01\u2028", null, true, {}], b: {} };
  expect(pyJsonDumps(value)).toBe(
    '{"a": [1, 2.5, 1e+21, "é\\n\\u0001\u2028", null, true, {}], "b": {}}',
  );
});

test("pyFixed matches Python f'{x:.Nf}' (round half to even on the exact double)", () => {
  const big =
    "179769313486231570814527423731704356798070567525844996598917476803157260780028538760589558632766878171540458953514382464234321326889464182768467546703537516986049910576551282076245490090389328944075868508455133942304583236903222948165808559332123348274797826204144723168738177180919299881250404026184124858368.0";
  const cases: Array<[number, number, string]> = [
    [0.03125, 4, "0.0312"],
    [0.00015, 4, "0.0001"],
    [2.5, 0, "2"],
    [0.125, 2, "0.12"],
    [1.005, 2, "1.00"],
    [-0.00001, 4, "-0.0000"],
    [1234.5678, 4, "1234.5678"],
    [0.5, 0, "0"],
    [1.5, 0, "2"],
    [1e21, 2, "1000000000000000000000.00"],
    [0, 4, "0.0000"],
    [-0, 4, "-0.0000"],
    [12345.65, 1, "12345.6"],
    [0.45, 1, "0.5"],
    [3, 2, "3.00"],
    [123456789.12345679, 4, "123456789.1235"],
    [5e-324, 4, "0.0000"],
    [Number.MAX_VALUE, 1, big],
    [-2.5, 0, "-2"],
    [0.0625, 3, "0.062"],
    [1999.95, 1, "2000.0"],
    [Number.NaN, 4, "nan"],
    [Number.POSITIVE_INFINITY, 4, "inf"],
    [Number.NEGATIVE_INFINITY, 2, "-inf"],
  ];
  for (const [x, digits, want] of cases) expect(pyFixed(x, digits)).toBe(want);
});
