/**
 * `luna` без аргументов, `luna --resume ID` и `luna --continue` открывают TUI (перенос
 * `PY/tests/test_cli_tui_entry.py`). Сам рендерер подменён (`deps.tuiLaunch`): тесты проверяют
 * проверки до запуска, выбор сессии и то, что получает `LunaApp`. Сервер — в этом процессе на
 * `127.0.0.1:0` (`createApp` + `FakeProvider`), без сети.
 */
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, ProjectIndex, toAbsPath } from "@luna/core";
import { type CliDeps, main } from "../src/cli.ts";
import type { TuiLaunch } from "../src/tui/run.tsx";
import { makeApp, type Served, seed, serve } from "./support/server.ts";

let dir: string;
let project: string;
let db: string;
let stdout: string[];
let stderr: string[];
let servers: Served[];
let launches: TuiLaunch[];
let deps: CliDeps;
let quiet: Mock<typeof console.error>[];

// запуск TUI дописывает локальные хосты в NO_PROXY процесса: вернуть, чтобы не утекали
let savedNoProxy: [string | undefined, string | undefined];

beforeEach(() => {
  savedNoProxy = [process.env.NO_PROXY, process.env.no_proxy];
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "тюи-вход-")));
  project = join(dir, "проект");
  mkdirSync(project);
  db = join(dir, "cfg", "luna", "luna.db");
  stdout = [];
  stderr = [];
  servers = [];
  launches = [];
  quiet = [
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
  ];
  const index = new ProjectIndex(db);
  try {
    index.trust(toAbsPath(project));
  } finally {
    index.close();
  }
  deps = {
    isTty: true,
    ask: () => Promise.reject(new Error("a trusted folder must not be asked about")),
    env: {
      HOME: join(dir, "home"),
      LUNA_DB: db,
      XDG_CONFIG_HOME: join(dir, "cfg"),
      XDG_STATE_HOME: join(dir, "state"),
      ANTHROPIC_API_KEY: "test-key",
      DEEPSEEK_API_KEY: "test-key",
    },
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: project,
    connect: async (env) => {
      const served = serve(makeApp(env));
      servers.push(served);
      return { url: served.base, token: "t" };
    },
    detectDark: async () => false,
    tuiLaunch: async (launch) => {
      launches.push(launch);
      return 0;
    },
  };
});

afterEach(async () => {
  for (const [name, value] of [
    ["NO_PROXY", savedNoProxy[0]],
    ["no_proxy", savedNoProxy[1]],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const served of servers) await served.close();
  for (const spy of quiet) spy.mockRestore();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Сессия с сообщением пользователя в журнале `db` (как у прошлого разговора). */
function seeded(title: string, workdir = project): string {
  const log = new EventLog(db);
  try {
    return seed(log, workdir, title);
  } finally {
    log.close();
  }
}

const errText = () => stderr.join("");

describe("luna opens the TUI", () => {
  test("with no arguments in a terminal: a fresh session in the absolute project folder", async () => {
    expect(await main([], deps)).toBe(0);
    expect(launches).toHaveLength(1);
    const props = launches[0]?.props;
    expect(props?.workdir).toBe(project);
    expect(typeof props?.sessionId).toBe("string");
    expect(props?.sessionId).not.toBe("");
    // сессия создана на сервере, а не придумана клиентом
    const log = new EventLog(db);
    try {
      expect(log.info(props?.sessionId ?? "")?.workdir).toBe(toAbsPath(project));
    } finally {
      log.close();
    }
    expect(errText()).toBe("");
  });

  test("passes the theme, motion and the measured terminal background", async () => {
    deps.env.LUNA_THEME = "daymoon";
    deps.env.NO_MOTION = "1";
    expect(await main([], deps)).toBe(0);
    const props = launches[0]?.props;
    expect(props?.themeChoice).toBe("daymoon");
    expect(props?.darkTerminal).toBe(false);
    expect(props?.provider).toBe("anthropic");
    expect(props?.env.NO_MOTION).toBe("1");
  });

  test("a dark measured background reaches the app with the theme left on auto", async () => {
    deps.detectDark = async () => true;
    expect(await main([], deps)).toBe(0);
    expect(launches[0]?.props.darkTerminal).toBe(true);
    expect(launches[0]?.props.themeChoice).toBe("auto");
  });

  test("--provider and --model reach the session and the status bar", async () => {
    expect(await main(["--provider", "deepseek", "--model", "deepseek-chat"], deps)).toBe(0);
    const props = launches[0]?.props;
    expect(props?.provider).toBe("deepseek");
    expect(props?.model).toBe("deepseek-chat");
  });

  test("the exit code of the TUI is the exit code of luna (Ctrl+C twice is 130)", async () => {
    deps.tuiLaunch = async () => 130;
    expect(await main([], deps)).toBe(130);
  });
});

describe("checks before the TUI", () => {
  test("without a terminal: a hint about luna run and exit 2", async () => {
    deps.isTty = false;
    expect(await main([], deps)).toBe(2);
    expect(errText()).toBe('luna: the TUI needs a terminal; use luna run "…"\n');
    expect(launches).toHaveLength(0);
  });

  test("an untrusted folder the user refuses: exit 1 and no TUI", async () => {
    const other = join(dir, "чужая");
    mkdirSync(other);
    deps.cwd = other;
    deps.ask = async () => "n";
    expect(await main([], deps)).toBe(1);
    expect(launches).toHaveLength(0);
    expect(servers).toHaveLength(0);
  });

  test("an unknown provider: luna: <message>, exit 2, the server is not started", async () => {
    expect(await main(["--provider", "nope"], deps)).toBe(2);
    expect(errText()).toMatch(/^luna: Unknown provider/);
    expect(launches).toHaveLength(0);
    expect(servers).toHaveLength(0);
  });

  test("a missing API key: luna: <message>, exit 2", async () => {
    delete deps.env.ANTHROPIC_API_KEY;
    expect(await main(["--provider", "anthropic"], deps)).toBe(2);
    expect(errText()).toMatch(/^luna: .*ANTHROPIC_API_KEY/);
    expect(launches).toHaveLength(0);
  });

  test("a stray argument or both --resume and --continue: usage and exit 2", async () => {
    expect(await main(["--resume", "x", "--continue"], deps)).toBe(2);
    expect(errText()).toContain("luna [--resume ID | --continue]");
    expect(await main(["--bogus"], deps)).toBe(2);
    expect(launches).toHaveLength(0);
  });

  test("-h and --help: usage on stdout, exit 0, no TUI and no server", async () => {
    for (const flag of ["-h", "--help"]) {
      stdout.length = 0;
      expect(await main([flag], deps)).toBe(0);
      expect(stdout.join("")).toStartWith("usage: luna [--resume ID | --continue]");
      expect(stdout.join("")).toContain("luna run [--json]");
      expect(stdout.join("")).toContain("ask · Запрашивать разрешение");
      expect(stdout.join("")).toContain("auto · Подтверждать за меня");
      expect(stdout.join("")).toContain("full · Полный доступ");
      expect(stdout.join("")).not.toContain("edits");
    }
    expect(errText()).toBe("");
    expect(launches).toHaveLength(0);
    expect(servers).toHaveLength(0);
  });
});

describe("--resume and --continue", () => {
  test("--resume <id> opens that session", async () => {
    const id = seeded("старый разговор");
    expect(await main(["--resume", id], deps)).toBe(0);
    expect(launches[0]?.props.sessionId).toBe(id);
  });

  test("--resume <n> picks the n-th session of the folder, newest first", async () => {
    const older = seeded("первый");
    await Bun.sleep(5);
    const newer = seeded("второй");
    expect(await main(["--resume", "1"], deps)).toBe(0);
    expect(await main(["--resume", "2"], deps)).toBe(0);
    expect(launches.map((l) => l.props.sessionId)).toEqual([newer, older]);
  });

  test("--resume of an unknown session: exit 2, no TUI", async () => {
    expect(await main(["--resume", "deadbeefcafe"], deps)).toBe(2);
    expect(errText()).toBe("luna: no session 'deadbeefcafe' in this directory\n");
    expect(launches).toHaveLength(0);
    expect(servers).toHaveLength(0);
  });

  test("--resume of a session from another folder is refused", async () => {
    const elsewhere = join(dir, "другая");
    mkdirSync(elsewhere);
    const id = seeded("чужой", elsewhere);
    expect(await main(["--resume", id], deps)).toBe(2);
    expect(launches).toHaveLength(0);
  });

  test("--continue opens the latest session of the folder", async () => {
    seeded("первый");
    await Bun.sleep(5);
    const newer = seeded("второй");
    expect(await main(["--continue"], deps)).toBe(0);
    expect(launches[0]?.props.sessionId).toBe(newer);
    expect(await main(["-c"], deps)).toBe(0);
    expect(launches[1]?.props.sessionId).toBe(newer);
  });

  test("--continue without sessions: exit 2, no TUI", async () => {
    expect(await main(["--continue"], deps)).toBe(2);
    expect(errText()).toBe("luna: no previous session for this directory\n");
    expect(launches).toHaveLength(0);
  });
});

describe("--access", () => {
  /** Уровень сессии на сервере, как его видит TUI. */
  const accessSeen = (): Promise<unknown> =>
    new Promise((done) => {
      deps.tuiLaunch = async (launch) => {
        launches.push(launch);
        const state = await launch.props.client.state(launch.props.sessionId, project);
        done(state.access);
        return 0;
      };
    });

  test("--access edits — уровень новой сессии", async () => {
    const seen = accessSeen();
    expect(await main(["--access", "edits"], deps)).toBe(0);
    expect(await seen).toBe("edits");
  });

  test("--continue --access auto меняет уровень продолжаемой сессии", async () => {
    const id = seeded("прошлый разговор");
    const seen = accessSeen();
    expect(await main(["--continue", "--access", "auto"], deps)).toBe(0);
    expect(launches[0]?.props.sessionId).toBe(id);
    expect(await seen).toBe("auto");
  });

  test("неизвестный уровень — ошибка и код 2, TUI не открывается", async () => {
    expect(await main(["--access", "всё"], deps)).toBe(2);
    expect(errText()).toContain("luna: --access must be one of ask, auto, full");
    expect(launches).toHaveLength(0);
  });

  test("--access full спрашивает: «нет» — код 1, «да» — full", async () => {
    const asked: string[] = [];
    deps.ask = async (q) => {
      asked.push(q);
      return "n";
    };
    expect(await main(["--access", "full"], deps)).toBe(1);
    expect(asked[0]).toContain("Полный доступ: Luna сможет менять любые файлы");
    expect(asked[0]).toContain("вне проекта");
    expect(launches).toHaveLength(0);
    deps.ask = async () => "y";
    const seen = accessSeen();
    expect(await main(["--access", "full"], deps)).toBe(0);
    expect(await seen).toBe("full");
  });
});
