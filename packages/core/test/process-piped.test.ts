import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import {
  escapeCmdArgument,
  escapeCmdCommand,
  type PipedProcess,
  processAlive,
  resolveWindowsCommand,
  spawnPiped,
  toAbsPath,
  windowsCommandLine,
} from "@luna/core";

const cwd = toAbsPath(realpathSync.native(mkdtempSync(join(tmpdir(), "пайп-"))));
afterAll(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));

const BUN = process.execPath;
const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT };

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return await new Response(stream).text();
}

async function readLine(proc: PipedProcess): Promise<string> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let text = "";
  try {
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text;
}

describe("spawnPiped", () => {
  test("stdin → stdout round trip, stderr captured, exit code", async () => {
    const script =
      "process.stderr.write('ошибка\\n');" +
      "for await (const c of process.stdin) { process.stdout.write(String(c).toUpperCase()); }";
    const p = spawnPiped([BUN, "-e", script], { cwd, env });
    try {
      expect(p.pid).toBeGreaterThan(0);
      await p.write("привет\n");
      expect(await readLine(p)).toBe("ПРИВЕТ\n");
      p.kill();
      const out = await p.exited;
      expect(out.exitCode === null || out.exitCode !== 0).toBe(true);
      expect(p.stderrText()).toContain("ошибка");
    } finally {
      p.kill();
    }
  });

  test("normal exit resolves exited with the code; stdout ends", async () => {
    const p = spawnPiped([BUN, "-e", "console.log('done'); process.exit(3)"], { cwd, env });
    expect(await readAll(p.stdout)).toBe("done\n");
    expect(await p.exited).toEqual({ exitCode: 3 });
  });

  test("stderr keeps only the last maxStderr characters", async () => {
    const p = spawnPiped([BUN, "-e", "process.stderr.write('a'.repeat(5000) + 'КОНЕЦ')"], {
      cwd,
      env,
      maxStderr: 100,
    });
    await p.exited;
    expect(p.stderrText().length).toBe(100);
    expect(p.stderrText().endsWith("КОНЕЦ")).toBe(true);
  });

  test("a missing command does not throw: exited has exitCode null and the reason", async () => {
    const p = spawnPiped([join(cwd, "нет-такой-команды")], { cwd, env });
    const out = await p.exited;
    expect(out.exitCode).toBeNull();
    expect(p.stderrText()).toContain("failed to start");
    expect(await readAll(p.stdout)).toBe("");
    await expect(p.write("x")).rejects.toThrow();
    p.kill();
    p.kill();
  });

  test("kill() stops the whole tree and is idempotent", async () => {
    const script =
      "const { spawn } = require('node:child_process');" +
      "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
      "console.log(c.pid); setInterval(() => {}, 1000);";
    const p = spawnPiped([BUN, "-e", script], { cwd, env });
    const grandchild = Number((await readLine(p)).trim());
    expect(processAlive(grandchild)).toBe(true);
    p.kill();
    p.kill();
    await p.exited;
    for (let i = 0; i < 50 && processAlive(grandchild); i++) await Bun.sleep(100);
    expect(processAlive(grandchild)).toBe(false);
  });

  test("the child gets exactly the given environment", async () => {
    const p = spawnPiped(
      [BUN, "-e", "console.log(JSON.stringify(process.env.LUNA_SECRET ?? null))"],
      {
        cwd,
        env: { ...env, LUNA_SECRET: undefined },
      },
    );
    expect(await readAll(p.stdout)).toBe("null\n");
  });
});

// Аргументы с метасимволами cmd: каждый должен дойти буквально.
const TRICKY = [
  "a b",
  '"q"',
  "x&echo PWNED",
  "100%",
  "^caret",
  "(par)",
  "a|b",
  "<in>",
  "!bang!",
  "back\\",
  'mix\\"q',
];

describe("Windows command resolution (pure, every OS)", () => {
  const files = new Set([
    "C:\\tools\\srv.CMD",
    "C:\\tools\\node.exe",
    "C:\\bin\\node.exe",
    "C:\\bin\\x.bat",
    "D:\\abs\\run.cmd",
  ]);
  // файловая система Windows не различает регистр
  const lower = new Set([...files].map((f) => f.toLowerCase()));
  const exists = (p: string) => lower.has(p.toLowerCase());
  const winEnv = {
    Path: "C:\\tools;C:\\bin",
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    SystemRoot: "C:\\Windows",
  };

  test("PATH × PATHEXT, first match wins, env names are case-insensitive", () => {
    expect(resolveWindowsCommand("node", winEnv, exists)).toBe("C:\\tools\\node.EXE");
    expect(resolveWindowsCommand("srv", winEnv, exists)).toBe("C:\\tools\\srv.CMD");
    expect(resolveWindowsCommand("x", winEnv, exists)).toBe("C:\\bin\\x.BAT");
    expect(resolveWindowsCommand("node.exe", winEnv, exists)).toBe("C:\\tools\\node.exe");
    expect(resolveWindowsCommand("D:\\abs\\run", winEnv, exists)).toBe("D:\\abs\\run.CMD");
    expect(resolveWindowsCommand("D:\\abs\\run.cmd", winEnv, exists)).toBe("D:\\abs\\run.cmd");
    expect(resolveWindowsCommand("ghost", winEnv, exists)).toBeNull();
  });

  test("a relative command with a directory resolves against cwd, not Luna's directory", () => {
    const proj = (p: string) => p === "C:\\proj\\bin\\x.exe" || p === "C:\\proj\\bin\\y.CMD";
    expect(resolveWindowsCommand(".\\bin\\x.exe", { PATHEXT: ".EXE" }, proj, "C:\\proj")).toBe(
      "C:\\proj\\bin\\x.exe",
    );
    expect(resolveWindowsCommand("bin/y", winEnv, proj, "C:\\proj")).toBe("C:\\proj\\bin\\y.CMD");
    // абсолютный путь не зависит от cwd, имя без каталога — только PATH
    expect(resolveWindowsCommand("D:\\abs\\run", winEnv, exists, "C:\\proj")).toBe(
      "D:\\abs\\run.CMD",
    );
    expect(resolveWindowsCommand("srv", winEnv, exists, "C:\\proj")).toBe("C:\\tools\\srv.CMD");
    // без cwd — как раньше: путь проверяется как есть
    const asIs = (p: string) => p === ".\\bin\\x.exe";
    expect(resolveWindowsCommand(".\\bin\\x.exe", { PATHEXT: ".EXE" }, asIs)).toBe(".\\bin\\x.exe");
    expect(resolveWindowsCommand(".\\bin\\x.exe", { PATHEXT: ".EXE" }, proj)).toBeNull();
    expect(
      windowsCommandLine([".\\bin\\x.exe", "a"], { PATHEXT: ".EXE" }, proj, "C:\\proj"),
    ).toEqual({ file: "C:\\proj\\bin\\x.exe", args: ["a"], verbatim: false });
  });

  test("PATHEXT defaults when missing", () => {
    expect(resolveWindowsCommand("srv", { PATH: "C:\\tools" }, exists)).toBe("C:\\tools\\srv.CMD");
  });

  test(".exe runs directly; .cmd goes through cmd.exe /d /s /c with verbatim arguments", () => {
    expect(windowsCommandLine(["node", "a b"], winEnv, exists)).toEqual({
      file: "C:\\tools\\node.EXE",
      args: ["a b"],
      verbatim: false,
    });
    const line = windowsCommandLine(["srv", ...TRICKY], winEnv, exists);
    if (line === null) throw new Error("srv must resolve");
    expect(line.file).toBe(win32.join("C:\\Windows", "System32", "cmd.exe"));
    expect(line.verbatim).toBe(true);
    expect(line.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    const shell = line.args[3] ?? "";
    expect(shell.startsWith('"') && shell.endsWith('"')).toBe(true);
    const inner = shell.slice(1, -1);
    expect(inner).toBe(
      [
        escapeCmdCommand("C:\\tools\\srv.CMD"),
        ...TRICKY.map((a) => escapeCmdArgument(a, true)),
      ].join(" "),
    );
  });

  test("an unresolved command is not run at all (no search of the current directory)", () => {
    expect(windowsCommandLine(["ghost", "a"], winEnv, exists)).toBeNull();
    // одноимённый файл в текущем каталоге не находится: ищется только PATH
    const planted = (p: string) => exists(p) || p.toLowerCase() === "ghost.exe";
    expect(resolveWindowsCommand("ghost", winEnv, planted)).toBeNull();
    expect(windowsCommandLine(["ghost"], winEnv, planted)).toBeNull();
  });

  test("cmd escaping: every metacharacter is caret-escaped, quotes and backslashes as in cross-spawn", () => {
    expect(escapeCmdCommand("C:\\Program Files\\x.cmd")).toBe("C:\\Program^ Files\\x.cmd");
    expect(escapeCmdArgument("x&echo PWNED", false)).toBe('^"x^&echo^ PWNED^"');
    expect(escapeCmdArgument("x&echo PWNED", true)).toBe('^^^"x^^^&echo^^^ PWNED^^^"');
    expect(escapeCmdArgument('"q"', false)).toBe('^"\\^"q\\^"^"');
    expect(escapeCmdArgument("100%", false)).toBe('^"100^%^"');
    expect(escapeCmdArgument("back\\", false)).toBe('^"back\\\\^"');
    expect(escapeCmdArgument('mix\\"q', false)).toBe('^"mix\\\\\\^"q^"');
    expect(escapeCmdArgument("", false)).toBe('^"^"');
    // ни один метасимвол не остаётся без «^» перед ним
    for (const arg of TRICKY) {
      const once = escapeCmdArgument(arg, false);
      expect(once.replace(/\^./g, "")).not.toMatch(/[()%!^"<>&|]/);
    }
  });
});

describe.skipIf(process.platform !== "win32")("Windows .cmd through spawnPiped", () => {
  test("a command found only in cwd is not started: `failed to start <cmd>: not found on PATH`", async () => {
    // libuv сам нашёл бы `planted.exe` в cwd; файл не программа — запуск дал бы другую ошибку
    writeFileSync(join(cwd, "planted.exe"), "not a program");
    const p = spawnPiped(["planted"], { cwd, env });
    const out = await p.exited;
    expect(out.exitCode).toBeNull();
    expect(p.stderrText()).toBe("failed to start planted: not found on PATH");
  });

  test("tricky arguments reach the program literally; no injected command runs", async () => {
    const script = join(cwd, "printargs.ts");
    writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    // cmd.exe читает .cmd в OEM-кодировке: кириллический путь скрипта в тексте файла
    // испортился бы, поэтому скрипт берётся через %~dp0 (каталог .cmd, без перекодирования)
    writeFileSync(join(cwd, "printargs.cmd"), `@"${BUN}" "%~dp0printargs.ts" %*\r\n`);
    const p = spawnPiped(["printargs", ...TRICKY], {
      cwd,
      env: { PATH: `${cwd};${process.env.PATH ?? ""}`, SYSTEMROOT: process.env.SYSTEMROOT },
    });
    const out = await readAll(p.stdout);
    await p.exited;
    const lines = out.split(/\r?\n/).filter(Boolean);
    expect(lines.map((l) => l.trim())).not.toContain("PWNED");
    expect(p.stderrText()).toBe("");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "null")).toEqual(TRICKY);
  });
});
