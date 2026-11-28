import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  FakeProvider,
  type ModelEvent,
  type ModelRequest,
  ProjectIndex,
  type Provider,
  runArgv,
  toAbsPath,
  undoStateDir,
} from "@luna/core";
import { assistantMessage, emptyUsage } from "@luna/protocol";
import { type CliDeps, main, VERSION } from "../src/cli.ts";
import { PROVIDERS } from "../src/config/providers.ts";

const HAS_GIT = Bun.which("git") !== null;
let dir: string;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;
let db: string;

const trustDir = (path: string) => {
  const index = new ProjectIndex(db);
  index.trust(path as AbsPath);
  index.close();
};

// каталог состояния Luna — вне проекта (внутри него undo выключается)
let stateHome: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "кли-"));
  stateHome = mkdtempSync(join(tmpdir(), "кли-state-"));
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  stdout = [];
  stderr = [];
  db = join(dir, "cfg", "luna", "luna.db");
  trustDir(dir);
  deps = {
    isTty: false,
    ask: () => Promise.reject(new Error("a trusted folder must not be asked about")),
    env: {
      LUNA_DB: db,
      XDG_CONFIG_HOME: join(dir, "cfg"),
      XDG_STATE_HOME: stateHome,
      DEEPSEEK_API_KEY: "test-key",
      ANTHROPIC_API_KEY: "test-key",
    },
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: dir,
    makeProvider: () =>
      new FakeProvider([
        FakeProvider.call("read_file", { file_path: "README.md" }),
        FakeProvider.text("Это демо."),
      ]),
  };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(stateHome, { recursive: true, force: true });
});

describe("luna CLI", () => {
  test("--version", async () => {
    expect(await main(["--version"], deps)).toBe(0);
    expect(stdout.join("")).toBe(`luna ${VERSION}\n`);
  });

  test("run --json prints one wire event per line", async () => {
    expect(await main(["run", "--json", "о чём проект?"], deps)).toBe(0);
    const events = stdout
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events[0].event).toBe("turn_started");
    expect(events.some((e) => e.event === "tool_finished" && e.ok)).toBe(true);
    expect(events.at(-1).event).toBe("turn_done");
  });

  test("run in text mode streams the answer to stdout, tools to stderr", async () => {
    expect(await main(["run", "о чём?"], deps)).toBe(0);
    expect(stdout.join("")).toBe("Это демо.\n");
    expect(stderr.join("")).toContain("read_file README.md");
  });

  test("errors give exit code 1", async () => {
    deps.makeProvider = () => new FakeProvider([[new Error("boom")]]);
    expect(await main(["run", "x"], deps)).toBe(1);
  });

  test("unknown command and missing prompt", async () => {
    expect(await main(["fly"], deps)).toBe(2);
    expect(await main(["run"], deps)).toBe(2);
  });

  test("unknown or malformed flags give exit 2, not a crash", async () => {
    expect(await main(["run", "--bogus", "x"], deps)).toBe(2);
    expect(await main(["run", "x", "--model"], deps)).toBe(2);
    expect(await main(["run", "--json=x", "x"], deps)).toBe(2);
    expect(stderr.join("")).toContain("usage:");
  });

  test("inherited Object property is not a provider", async () => {
    expect(await main(["run", "--provider", "constructor", "x"], deps)).toBe(2);
  });

  test("malformed credentials.toml reports file and line, never the secret", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "credentials.toml"), '[deepseek]\napi_key = "sk-SECRET123\n');
    const { makeProvider: _unused, ...real } = deps;
    real.env = {
      LUNA_DB: db,
      XDG_CONFIG_HOME: join(dir, "cfg"),
      XDG_STATE_HOME: stateHome,
    };
    expect(await main(["run", "--provider", "deepseek", "x"], real)).toBe(1);
    const all = stderr.join("") + stdout.join("");
    expect(all).not.toContain("SECRET123");
    expect(all).toContain("credentials.toml");
    expect(all).toMatch(/line \d+/);
  });

  test("provider and model come from config.toml", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "config.toml"), '[model]\nprovider = "deepseek"\nname = "m1"\n');
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    let name = "";
    deps.makeProvider = (n) => {
      name = n;
      return fake;
    };
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(name).toBe("deepseek");
    expect(fake.requests[0]?.model).toBe("m1");
  });

  test("--provider other than the configured one drops the configured model", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "config.toml"),
      '[model]\nprovider = "anthropic"\nname = "claude-sonnet-5"\n',
    );
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "--provider", "deepseek", "x"], deps)).toBe(0);
    expect(fake.requests[0]?.model).not.toBe("claude-sonnet-5");
    expect(fake.requests[0]?.model).toBe(PROVIDERS.deepseek?.defaultModel);
  });

  test("--provider equal to the configured one keeps the configured model", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "config.toml"),
      '[model]\nprovider = "anthropic"\nname = "claude-sonnet-5"\n',
    );
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "--provider", "anthropic", "x"], deps)).toBe(0);
    expect(fake.requests[0]?.model).toBe("claude-sonnet-5");
  });

  test("--provider with --model uses the given model", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "config.toml"),
      '[model]\nprovider = "anthropic"\nname = "claude-sonnet-5"\n',
    );
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "--provider", "deepseek", "--model", "m9", "x"], deps)).toBe(0);
    expect(fake.requests[0]?.model).toBe("m9");
  });

  test("an unknown provider exits 2 and lists the 16 presets", async () => {
    expect(await main(["run", "--provider", "nope", "hi"], deps)).toBe(2);
    const text = stderr.join("");
    expect(text).toContain("anthropic");
    expect(text).toContain("cerebras");
  });

  test("a missing key prints the key hint and exits 1 without a request", async () => {
    let made = false;
    let fetched = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetched++;
      return Promise.reject(new Error("no network in tests"));
    }) as unknown as typeof fetch;
    try {
      deps.env = {
        LUNA_DB: db,
        XDG_CONFIG_HOME: join(dir, "cfg"),
        XDG_STATE_HOME: stateHome,
      };
      deps.makeProvider = () => {
        made = true;
        return new FakeProvider([]);
      };
      expect(await main(["run", "--provider", "anthropic", "x"], deps)).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(made).toBe(false);
    expect(fetched).toBe(0);
    const text = stderr.join("");
    expect(text).toContain("luna setup");
    expect(text).toContain("console.anthropic.com");
  });

  test("a custom provider from .luna.toml is accepted", async () => {
    writeFileSync(
      join(dir, ".luna.toml"),
      '[provider.custom.local]\nbase_url = "http://localhost:9/v1"\n',
    );
    let name = "";
    deps.makeProvider = (n) => {
      name = n;
      return new FakeProvider([FakeProvider.text("ok")]);
    };
    expect(await main(["run", "--provider", "local", "x"], deps)).toBe(0);
    expect(name).toBe("local");
  });

  test("the usage line shows tokens and cost", async () => {
    deps.makeProvider = () =>
      new FakeProvider([
        [
          { type: "text_delta", text: "ok" },
          { type: "usage", usage: { ...emptyUsage(), input: 1000, output: 100 } },
          { type: "stop", reason: "end" },
        ],
      ]);
    expect(await main(["run", "--model", "claude-sonnet-4", "x"], deps)).toBe(0);
    const text = stderr.join("");
    expect(text).toContain("claude-sonnet-4");
    expect(text).toContain("1.0k in / 100 out");
    expect(text).toContain("$");
  });

  test("no usage line with --json", async () => {
    expect(await main(["run", "--json", "x"], deps)).toBe(0);
    expect(stderr.join("")).not.toContain(" in / ");
  });

  test("Ctrl+C exits 130", async () => {
    const interrupting: Provider = {
      name: "interrupting",
      stream(request: ModelRequest) {
        process.emit("SIGINT");
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(request.signal.reason),
          }),
        } as AsyncGenerator<ModelEvent>;
      },
    };
    deps.makeProvider = () => interrupting;
    expect(await main(["run", "x"], deps)).toBe(130);
    expect(stderr.join("")).toContain("cancelled");
  });
});

const REFUSED = "Luna не запущена: папка не отмечена как доверенная.";
const NO_TTY = "luna: this folder is not trusted yet; open it once with `luna` and confirm";

describe("folder trust", () => {
  let work: string;
  let made: number;
  let asked: string[];

  beforeEach(() => {
    work = join(dir, "чужой проект");
    mkdirSync(work);
    made = 0;
    asked = [];
    deps.cwd = work;
    deps.makeProvider = () => {
      made++;
      return new FakeProvider([FakeProvider.text("ok")]);
    };
  });

  const answer = (reply: string) => (question: string) => {
    asked.push(question);
    return Promise.resolve(reply);
  };
  const trusted = (path: string) => {
    const index = new ProjectIndex(db);
    try {
      return index.isTrusted(path as AbsPath);
    } finally {
      index.close();
    }
  };

  test("an untrusted folder without a TTY exits 1 and makes no provider call", async () => {
    let fetched = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetched++;
      return Promise.reject(new Error("no network in tests"));
    }) as unknown as typeof fetch;
    try {
      expect(await main(["run", "hi"], deps)).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(stderr.join("")).toBe(`${NO_TTY}\n`);
    expect(made).toBe(0);
    expect(fetched).toBe(0);
    expect(trusted(work)).toBe(false);
  });

  test("project files of an untrusted folder are never read", async () => {
    writeFileSync(join(work, ".luna.toml"), "[model\nprovider = = 1\n");
    mkdirSync(join(work, ".luna"));
    writeFileSync(join(work, ".luna", "permissions.toml"), "[permissions\n");
    expect(await main(["run", "hi"], deps)).toBe(1);
    expect(stderr.join("")).toBe(`${NO_TTY}\n`);
    deps.isTty = true;
    deps.ask = answer("n");
    stderr.length = 0;
    expect(await main(["run", "hi"], deps)).toBe(1);
    expect(stderr.join("")).toBe(`${REFUSED}\n`);
    expect(made).toBe(0);
  });

  for (const reply of ["y", "Y", "yes", "д", "да", " Да "]) {
    test(`answer ${JSON.stringify(reply)} trusts the folder and runs`, async () => {
      deps.isTty = true;
      deps.ask = answer(reply);
      expect(await main(["run", "hi"], deps)).toBe(0);
      expect(asked).toEqual([
        `Доверять папке ${toAbsPath(work)}? Luna сможет читать и менять файлы в ней. [y/N] `,
      ]);
      expect(trusted(work)).toBe(true);
      expect(made).toBe(1);
      // второй запуск не спрашивает
      deps.ask = () => Promise.reject(new Error("asked twice"));
      expect(await main(["run", "hi"], deps)).toBe(0);
    });
  }

  for (const reply of ["", "n", "нет", "maybe"]) {
    test(`answer ${JSON.stringify(reply)} refuses and records nothing`, async () => {
      deps.isTty = true;
      deps.ask = answer(reply);
      expect(await main(["run", "hi"], deps)).toBe(1);
      expect(stderr.join("")).toContain(REFUSED);
      expect(trusted(work)).toBe(false);
      expect(made).toBe(0);
    });
  }

  test("Ctrl+C or EOF at the question is a refusal", async () => {
    deps.isTty = true;
    deps.ask = () => Promise.reject(new Error("interrupted"));
    expect(await main(["run", "hi"], deps)).toBe(1);
    expect(stderr.join("")).toContain(REFUSED);
    expect(trusted(work)).toBe(false);
    expect(made).toBe(0);
  });

  test("a trust that cannot be saved is reported and refused", async () => {
    const broken = join(dir, "broken.db");
    writeFileSync(broken, "this is not sqlite ".repeat(100));
    deps.env = { ...deps.env, LUNA_DB: broken };
    deps.isTty = true;
    deps.ask = answer("y");
    expect(await main(["run", "hi"], deps)).toBe(1);
    expect(stderr.join("")).toContain("Не удалось сохранить доверие");
    expect(stderr.join("")).toContain(broken);
    // причина ошибки базы видна пользователю
    expect(stderr.join("")).toMatch(/недоступна\. \(cannot save folder trust: .+\)\n$/);
    expect(made).toBe(0);
  });

  // симлинк на Windows требует прав администратора или режима разработчика
  test.if(process.platform !== "win32")(
    "a symlinked cwd asks about the real folder and trusts it",
    async () => {
      const link = join(dir, "ссылка");
      symlinkSync(work, link);
      deps.cwd = link;
      deps.isTty = true;
      deps.ask = answer("y");
      expect(await main(["run", "hi"], deps)).toBe(0);
      expect(asked[0]).toContain(`папке ${toAbsPath(work)}?`);
      expect(asked[0]).not.toContain("ссылка");
      expect(trusted(work)).toBe(true);
      deps.cwd = work;
      deps.ask = () => Promise.reject(new Error("asked twice"));
      expect(await main(["run", "hi"], deps)).toBe(0);
    },
  );

  test("a usage error is reported before the trust question", async () => {
    deps.isTty = true;
    deps.ask = answer("y");
    expect(await main(["run", "--bogus", "x"], deps)).toBe(2);
    expect(asked).toEqual([]);
  });
});

describe("permission rules and --yes", () => {
  const call = (id: string, file_path: string, content: string) => ({
    type: "tool_call" as const,
    id,
    name: "write_file",
    args: { file_path, content },
    extra: {},
  });
  const writeBoth = () =>
    new FakeProvider([
      assistantMessage([
        call("c1", "ok.txt", "1"),
        call("c2", "secret.txt", "2"),
        call("c3", "ask.txt", "3"),
      ]),
      FakeProvider.text("done"),
    ]);
  const rules = (text: string) => {
    mkdirSync(join(dir, ".luna"), { recursive: true });
    writeFileSync(join(dir, ".luna", "permissions.toml"), text);
  };
  const finished = () =>
    stdout
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "tool_finished")
      .sort((a, b) => a.call_id.localeCompare(b.call_id));

  test("without --yes a write is rejected with the rerun hint", async () => {
    deps.makeProvider = writeBoth;
    expect(await main(["run", "--json", "x"], deps)).toBe(0);
    expect(existsSync(join(dir, "ok.txt"))).toBe(false);
    expect(finished()[0]?.detail).toContain(
      "write_file needs approval; rerun with --yes to allow changes",
    );
  });

  test("--yes skips approval but not deny or ask rules", async () => {
    rules('[permissions]\ndeny = ["write_file:secret.txt"]\nask = ["write:ask.txt"]\n');
    deps.makeProvider = writeBoth;
    expect(await main(["run", "--json", "--yes", "x"], deps)).toBe(0);
    expect(readFileSync(join(dir, "ok.txt"), "utf8")).toBe("1");
    expect(existsSync(join(dir, "secret.txt"))).toBe(false);
    expect(existsSync(join(dir, "ask.txt"))).toBe(false);
    const [ok, secret, ask] = finished();
    expect(ok?.ok).toBe(true);
    expect(secret?.detail).toContain("blocked by a Luna permission rule");
    expect(ask?.detail).toContain("needs approval; rerun with --yes");
  });

  test("user config rules apply and agent.yolo works like --yes", async () => {
    const cfg = join(dir, "cfg", "luna");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(
      join(cfg, "config.toml"),
      '[agent]\nyolo = true\n\n[permissions]\ndeny = ["write_file:secret.txt"]\n',
    );
    deps.makeProvider = writeBoth;
    expect(await main(["run", "--json", "x"], deps)).toBe(0);
    expect(existsSync(join(dir, "ok.txt"))).toBe(true);
    expect(existsSync(join(dir, "secret.txt"))).toBe(false);
    expect(existsSync(join(dir, "ask.txt"))).toBe(true);
  });

  test("a broken permissions.toml fails closed with exit 1", async () => {
    rules("[permissions\n");
    let made = false;
    deps.makeProvider = () => {
      made = true;
      return new FakeProvider([]);
    };
    expect(await main(["run", "--yes", "x"], deps)).toBe(1);
    expect(stderr.join("")).toContain("error: ");
    expect(stderr.join("")).toContain("permissions.toml");
    expect(made).toBe(false);
  });

  test("undo is off, with one warning, when the state dir is inside the project", async () => {
    deps.env = { ...deps.env, XDG_STATE_HOME: join(dir, "state-in-project") };
    deps.makeProvider = writeBoth;
    expect(await main(["run", "--json", "--yes", "x"], deps)).toBe(0);
    const notices = stdout
      .map((line) => JSON.parse(line) as { event: string; text?: string })
      .filter((e) => e.event === "notice" && e.text?.startsWith("undo is off"));
    expect(notices).toHaveLength(1);
    expect(existsSync(join(dir, "ok.txt"))).toBe(true);
    expect(existsSync(join(dir, "state-in-project"))).toBe(false);
  });

  test("writes are journalled for /undo", async () => {
    deps.makeProvider = writeBoth;
    expect(await main(["run", "--json", "--yes", "x"], deps)).toBe(0);
    const undoDir = join(undoStateDir(dir, join(stateHome, "luna")), "sessions");
    const sessions = readdirSync(undoDir);
    expect(sessions.length).toBe(1);
    expect(existsSync(join(dir, ".luna", "undo"))).toBe(false);
    const journal = readFileSync(join(undoDir, sessions[0] as string, "journal.json"));
    expect(journal.toString()).toContain("ok.txt");
  });

  test("each run prunes undo journals beyond the last 20 sessions", async () => {
    const undoDir = join(undoStateDir(dir, join(stateHome, "luna")), "sessions");
    let first = "";
    for (let i = 0; i < 22; i++) {
      deps.makeProvider = writeBoth;
      stdout = [];
      expect(await main(["run", "--json", "--yes", "x"], deps)).toBe(0);
      if (i === 0) {
        first = readdirSync(undoDir)[0] as string;
        // старейший журнал — гарантированно первый, даже при одинаковых mtime
        const hourAgo = Date.now() / 1000 - 3600;
        utimesSync(join(undoDir, first, "journal.json"), hourAgo, hourAgo);
      }
    }
    const left = readdirSync(undoDir);
    // 20 прежних сессий + текущая, её gc не трогает
    expect(left.length).toBe(21);
    expect(left).not.toContain(first);
  });

  test.skipIf(!HAS_GIT)("in git mode a pruned session loses its shadow ref", async () => {
    // git журнала (внутри main) и git теста не видят глобальный конфиг пользователя
    writeFileSync(join(dir, "gitconfig"), "");
    const isolated: Record<string, string> = {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    };
    const saved = Object.keys(isolated).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, isolated);
    try {
      const git = async (...args: string[]) => {
        const r = await runArgv(["git", ...args], { cwd: toAbsPath(dir), timeoutMs: 30_000 });
        if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}`);
        return r.output;
      };
      await git("init", "-q");
      await git("add", "README.md");
      await git("commit", "-qm", "init");
      const state = undoStateDir(dir, join(stateHome, "luna"));
      const undoDir = join(state, "sessions");
      const refs = async () =>
        (
          await git(
            `--git-dir=${join(state, "git")}`,
            "for-each-ref",
            "--format=%(refname)",
            "refs/luna/undo/",
          )
        )
          .split("\n")
          .filter(Boolean);
      deps.makeProvider = writeBoth;
      expect(await main(["run", "--json", "--yes", "x"], deps)).toBe(0);
      const old = readdirSync(undoDir)[0] as string;
      expect(await refs()).toEqual([`refs/luna/undo/${old}`]);
      // старше 7 дней — удаляется при следующем запуске
      const weekAgo = Date.now() / 1000 - 8 * 86400;
      utimesSync(join(undoDir, old, "journal.json"), weekAgo, weekAgo);
      deps.makeProvider = writeBoth;
      expect(await main(["run", "--json", "--yes", "x"], deps)).toBe(0);
      const left = readdirSync(undoDir);
      expect(left).toHaveLength(1);
      expect(left).not.toContain(old);
      expect(await refs()).toEqual([`refs/luna/undo/${left[0]}`]);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
