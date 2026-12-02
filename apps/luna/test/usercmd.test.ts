/**
 * Пользовательские команды `.luna/commands/*.md` (порт `PY/tests/test_usercmd.py`) и их
 * граница безопасности: доверие к папке, `$ARGUMENTS` без исполнения, `` !`cmd` `` без
 * секретов, с таймаутом и ограничением вывода.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expandUserCommand,
  loadUserCommands,
  MAX_COMMAND_BYTES,
  SHELL_CAP,
  type UserCommand,
} from "../src/commands/usercmd.ts";
import { bunScript } from "./support/shellcmd.ts";

type Env = Record<string, string | undefined>;

let tmp: string;
let project: string;
let env: Env;

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "команды-")));
  project = join(tmp, "проект");
  mkdirSync(project);
  env = { HOME: join(tmp, "home"), XDG_CONFIG_HOME: join(tmp, "home", ".config") };
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const projectDir = () => {
  const d = join(project, ".luna", "commands");
  mkdirSync(d, { recursive: true });
  return d;
};
const userDir = () => {
  const d = join(tmp, "home", ".config", "luna", "commands");
  mkdirSync(d, { recursive: true });
  return d;
};
const load = (trusted = true) => loadUserCommands(project, { env, trusted });
const cmd = (body: string): UserCommand => ({ name: "x", description: "", body });
const isPosix = process.platform !== "win32";

describe("ported from test_usercmd.py", () => {
  test("test_load_reads_project_commands", () => {
    writeFileSync(
      join(projectDir(), "review.md"),
      "---\ndescription: review a diff\n---\nReview: $ARGUMENTS\n",
    );
    const cmds = load();
    expect(cmds.has("review")).toBe(true);
    expect(cmds.get("review")?.description).toBe("review a diff");
    expect(cmds.get("review")?.body.trim()).toBe("Review: $ARGUMENTS");
  });

  test("test_project_overrides_user", () => {
    writeFileSync(join(userDir(), "x.md"), "user version");
    writeFileSync(join(projectDir(), "x.md"), "project version");
    expect(load().get("x")?.body.trim()).toBe("project version");
  });

  test("test_malformed_frontmatter_is_skipped_gracefully", () => {
    writeFileSync(join(projectDir(), "ok.md"), "plain body, no frontmatter");
    const cmds = load();
    expect(cmds.get("ok")?.body.trim()).toBe("plain body, no frontmatter");
    expect(cmds.get("ok")?.description).toBe("");
  });

  test("test_load_skips_undecodable_files_gracefully", () => {
    const d = projectDir();
    writeFileSync(
      join(d, "bad.md"),
      Buffer.from([0xff, 0xfe, 0x00, 0x01, ...Buffer.from("binary")]),
    );
    writeFileSync(join(d, "ok.md"), "fine");
    const cmds = load();
    expect(cmds.has("bad")).toBe(false);
    expect(cmds.get("ok")?.body.trim()).toBe("fine");
  });

  test("test_expand_substitutes_arguments", async () => {
    expect(await expandUserCommand(cmd("do: $ARGUMENTS"), "the thing", project)).toBe(
      "do: the thing",
    );
  });

  test("test_expand_runs_shell_injection", async () => {
    const run = bunScript(tmp, "hi", "console.log('hi')");
    expect(await expandUserCommand(cmd(`say: !\`${run}\``), "", project)).toContain("hi");
  });

  test("test_expand_leaves_file_mentions_for_the_caller", async () => {
    expect(await expandUserCommand(cmd("look at @f.py"), "", project)).toBe("look at @f.py");
  });
});

describe("loading", () => {
  test("an untrusted folder loads no commands at all", () => {
    writeFileSync(join(projectDir(), "p.md"), "!`touch pwned`");
    writeFileSync(join(userDir(), "u.md"), "user");
    expect(load(false).size).toBe(0);
    expect(load(true).size).toBe(2);
  });

  test("YAML frontmatter: quotes, CRLF; only *.md; name is the stem", () => {
    const d = projectDir();
    writeFileSync(join(d, "q.md"), "---\r\ndescription: 'quoted: yes'\r\n---\r\nbody\r\n");
    writeFileSync(join(d, "a.b.md"), "dots");
    writeFileSync(join(d, "notes.txt"), "not a command");
    mkdirSync(join(d, "dir.md"));
    const cmds = load();
    expect(cmds.get("q")?.description).toBe("quoted: yes");
    expect(cmds.get("q")?.body).toBe("body\n");
    expect(cmds.get("a.b")?.body).toBe("dots");
    expect([...cmds.keys()].sort()).toEqual(["a.b", "q"]);
  });

  test("a non-string description is its source text, as Python's line parser read it", () => {
    const d = projectDir();
    writeFileSync(join(d, "n.md"), "---\ndescription: 42\n---\nx");
    writeFileSync(join(d, "y.md"), "---\ndescription: yes\n---\nx");
    writeFileSync(join(d, "f.md"), "---\ndescription: 1.50\n---\nx");
    writeFileSync(join(d, "e.md"), "---\ndescription:\n---\nx");
    const cmds = load();
    expect(cmds.get("n")?.description).toBe("42");
    expect(cmds.get("y")?.description).toBe("yes");
    expect(cmds.get("f")?.description).toBe("1.50");
    expect(cmds.get("e")?.description).toBe("");
  });

  test("a closed block with invalid YAML is still stripped from the body", () => {
    writeFileSync(join(projectDir(), "bad.md"), "---\ndescription: [oops\n---\nbody here\n");
    const cmd = load().get("bad");
    // как построчный разбор Python (`_frontmatter` даёт `[oops`)
    expect(cmd?.description).toBe("[oops");
    expect(cmd?.body).toBe("body here\n");
  });

  test("an oversized file is skipped (bounded read)", () => {
    writeFileSync(join(projectDir(), "big.md"), "x".repeat(MAX_COMMAND_BYTES + 1));
    expect(load().has("big")).toBe(false);
  });

  test.skipIf(!isPosix)("a project command linking outside the project is skipped", () => {
    const outside = join(tmp, "secret.md");
    writeFileSync(outside, "outside");
    const d = projectDir();
    symlinkSync(outside, join(d, "leak.md"));
    writeFileSync(join(d, "inner-target.md"), "inner");
    symlinkSync(join(d, "inner-target.md"), join(d, "inner.md"));
    const cmds = load();
    expect(cmds.has("leak")).toBe(false);
    expect(cmds.get("inner")?.body).toBe("inner");
  });
});

describe("expansion is a security boundary", () => {
  const ATTACKS = ["`touch x`", "$(touch x)", "!`touch x`", "'; touch x; '", '"; touch x; "'];

  for (const attack of ATTACKS) {
    test(`the argument is text, never executed: ${attack}`, async () => {
      const body = 'plain $ARGUMENTS and shell !`echo "[$ARGUMENTS]"` and !`echo $ARGUMENTS`';
      const out = await expandUserCommand(cmd(body), attack, project);
      expect(existsSync(join(project, "x"))).toBe(false);
      // в тексте аргумент как есть, в команду он приходит данными
      expect(out.startsWith(`plain ${attack} and shell [${attack}]`)).toBe(true);
    });
  }

  test("a shell command gets no secrets from the environment", async () => {
    const saved = process.env.LUNA_TEST_API_KEY;
    process.env.LUNA_TEST_API_KEY = "sk-secret";
    try {
      const out = await expandUserCommand(cmd("key=[!`echo $LUNA_TEST_API_KEY`]"), "", project);
      expect(out).toBe("key=[]");
    } finally {
      if (saved === undefined) delete process.env.LUNA_TEST_API_KEY;
      else process.env.LUNA_TEST_API_KEY = saved;
    }
  });

  test("a slow shell command times out to an empty string", async () => {
    const slow = bunScript(tmp, "slow", "setTimeout(() => console.log('late'), 10000)");
    const started = Date.now();
    const out = await expandUserCommand(cmd(`a!\`${slow}\`b`), "", project, { timeoutMs: 300 });
    expect(out).toBe("ab");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("shell output is stripped and capped; stderr is dropped", async () => {
    const loud = bunScript(
      tmp,
      "loud",
      `console.error("noise"); process.stdout.write("  " + "y".repeat(${SHELL_CAP * 3}) + "\\n")`,
    );
    const out = await expandUserCommand(cmd(`!\`${loud}\``), "", project);
    expect(out).toBe("y".repeat(SHELL_CAP));
  });

  test("an argument the environment cannot hold (NUL) gives empty shell output, no error", async () => {
    const out = await expandUserCommand(
      cmd('a[!`echo "$ARGUMENTS"`]b $ARGUMENTS'),
      "x\0y",
      project,
    );
    expect(out).toBe("a[]b x\0y");
  });

  test("a shell that cannot start gives empty output", async () => {
    const out = await expandUserCommand(cmd("a[!`echo hi`]b"), "", join(project, "missing"));
    expect(out).toBe("a[]b");
  });

  test("the shell runs in the project folder", async () => {
    const pwd = bunScript(tmp, "pwd", "console.log(process.cwd())");
    const out = await expandUserCommand(cmd(`!\`${pwd}\``), "", project);
    expect(realpathSync.native(out)).toBe(project);
  });
});
