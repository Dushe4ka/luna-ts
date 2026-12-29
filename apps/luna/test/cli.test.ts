import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import {
  chmodSync,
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
  EventLog,
  FakeProvider,
  LspPool,
  type ModelEvent,
  type ModelRequest,
  makeTitle,
  ProjectIndex,
  type Provider,
  runArgv,
  SlotGate,
  toAbsPath,
  undoStateDir,
} from "@luna/core";
import { assistantMessage, emptyUsage } from "@luna/protocol";
import { type CliDeps, main, render, VERSION } from "../src/cli.ts";
import { setProjectAccess } from "../src/config/config.ts";
import { PROVIDERS } from "../src/config/providers.ts";
import { existingAction, initPrompt } from "../src/extensions/initgen.ts";
import { createApp, type LunaApp, shutdown } from "../src/server/app.ts";
import { keyFingerprint } from "../src/server/auth.ts";
import { decideFromChannel } from "../src/server/channel-decisions.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { makeTrustCheck } from "../src/server/trust.ts";
import { dbPath as appDbPath } from "../src/store.ts";
import { makeApp, type Served, serve, until } from "./support/server.ts";
import { bunScript } from "./support/shellcmd.ts";

const HAS_GIT = Bun.which("git") !== null;
let dir: string;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;
let db: string;
/** Серверы, которые `luna run` получил в этом тесте; закрываются в `afterEach`. */
let servers: Served[];
let connects = 0;
/** Журнал сервера в этом процессе (`could not prepare a turn…`) — не в вывод тестов. */
let serverLog: Mock<typeof console.error>[];

/**
 * Вместо `ensureRunning`: настоящий сервер протокола v1 в этом процессе на `127.0.0.1:0`, с
 * окружением этого запуска и `deps.makeProvider` вместо настроенного провайдера.
 */
const connectWith =
  (
    opts: {
      keys?: Record<string, string>;
      env?: (env: CliDeps["env"]) => CliDeps["env"];
      extra?: { dbPath?: string; stateDir?: string };
    } = {},
  ) =>
  async (clientEnv: CliDeps["env"]) => {
    connects++;
    const env = opts.env ? opts.env(clientEnv) : clientEnv;
    const app = createApp({
      token: "t",
      env,
      trustCheck: makeTrustCheck(env),
      build: makeSessionBuild({
        env,
        providerFactory: (runtime) => {
          const make = deps.makeProvider;
          if (make === undefined) throw new Error("the test gives no provider");
          return make(runtime.config().provider, null);
        },
      }),
    });
    const served = serve(app);
    servers.push(served);
    return {
      url: served.base,
      token: "t",
      ...(opts.keys ? { keys: opts.keys } : {}),
      ...opts.extra,
    };
  };
const connect = connectWith();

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
  servers = [];
  connects = 0;
  serverLog = [
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
  ];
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
    connect,
    makeProvider: () =>
      new FakeProvider([
        FakeProvider.call("read_file", { file_path: "README.md" }),
        FakeProvider.text("Это демо."),
      ]),
  };
});
afterEach(async () => {
  for (const served of servers) await served.close();
  for (const spy of serverLog) spy.mockRestore();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } finally {
    rmSync(stateHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("luna CLI", () => {
  test("--no-server ограничивает оба запроса хода своим пределом проекта", async () => {
    writeFileSync(join(dir, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
    const acquire = spyOn(SlotGate.prototype, "acquire");
    try {
      expect(await main(["run", "--no-server", "о чём проект?"], deps)).toBe(0);
      expect(connects).toBe(0);
      expect(acquire).toHaveBeenCalledTimes(2);
      for (const [, , scope] of acquire.mock.calls) expect(scope?.limit).toBe(1);
    } finally {
      acquire.mockRestore();
    }
  });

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

  test("luna acp: extra arguments are a usage error", async () => {
    expect(await main(["acp", "extra"], deps)).toBe(2);
    expect(stderr.join("")).toBe("luna acp: unexpected arguments\n");
  });

  test("luna acp refuses a terminal stdout (Python `_stdout_is_a_stream`)", async () => {
    const { runAcp, stdoutIsPipe } = await import("../src/acp/run.ts");
    expect(stdoutIsPipe({ isTTY: true })).toBe(false);
    expect(stdoutIsPipe({ isTTY: false })).toBe(true);
    expect(stdoutIsPipe({})).toBe(true);
    expect(await runAcp([], deps, { isTTY: true })).toBe(2);
    expect(stderr.join("")).toBe(
      "luna acp: stdin and stdout must be pipes; this command is launched by an editor\n",
    );
  });

  test("luna acp sends console.log/info/debug to stderr (R10)", async () => {
    const { redirectConsole } = await import("../src/acp/run.ts");
    const saved = {
      log: console.log,
      info: console.info,
      debug: console.debug,
      error: console.error,
    };
    const seen: unknown[][] = [];
    try {
      console.error = (...args: unknown[]) => {
        seen.push(args);
      };
      redirectConsole();
      console.log("л", 1);
      console.info("и");
      console.debug("д");
      expect(seen).toEqual([["л", 1], ["и"], ["д"]]);
    } finally {
      Object.assign(console, saved);
    }
  });

  test("luna acp: a database that cannot open is `luna acp: …` and exit 1", async () => {
    const { runAcp } = await import("../src/acp/run.ts");
    const saved = { log: console.log, info: console.info, debug: console.debug };
    try {
      // каталог вместо файла базы
      const code = await runAcp(
        [],
        { ...deps, env: { ...deps.env, LUNA_DB: dir } },
        {
          isTTY: false,
        },
      );
      expect(code).toBe(1);
      expect(stderr.join("")).toStartWith("luna acp: ");
      expect(stderr.join("")).not.toContain("    at ");
    } finally {
      Object.assign(console, saved);
    }
  });

  test("luna acp: a signal before the connection exists ends the run with its code", async () => {
    const { runAcp } = await import("../src/acp/run.ts");
    const saved = { log: console.log, info: console.info, debug: console.debug };
    const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
    const before = signals.map((sig) => process.listenerCount(sig));
    const exits: number[] = [];
    try {
      const code = await runAcp(
        [],
        deps,
        { isTTY: false },
        {
          exit: (c) => exits.push(c),
          beforeConnect: () => {
            expect(signals.map((sig) => process.listenerCount(sig))).toEqual(
              before.map((n) => n + 1),
            );
            process.emit("SIGHUP");
          },
        },
      );
      expect(code).toBe(129);
      expect(exits).toEqual([]); // один сигнал — штатная остановка, без принудительного выхода
      expect(signals.map((sig) => process.listenerCount(sig))).toEqual(before);
    } finally {
      Object.assign(console, saved);
    }
  });

  test("luna acp: a second signal forces exit with its code", async () => {
    const { trapSignals } = await import("../src/acp/run.ts");
    const first: string[] = [];
    const exits: number[] = [];
    const trap = trapSignals(
      (sig) => first.push(sig),
      (c) => exits.push(c),
    );
    try {
      process.emit("SIGTERM");
      expect(trap.caught).toBe("SIGTERM");
      expect(first).toEqual(["SIGTERM"]);
      expect(exits).toEqual([]);
      process.emit("SIGINT"); // остановка зависла — пользователь жмёт Ctrl+C ещё раз
      expect(exits).toEqual([130]);
      expect(trap.caught).toBe("SIGTERM");
      expect(first).toEqual(["SIGTERM"]);
    } finally {
      trap.remove();
    }
  });

  test("usage lists luna acp", async () => {
    expect(await main(["fly"], deps)).toBe(2);
    expect(stderr.join("")).toContain("luna acp\n");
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

  describe("prices from the OpenRouter cache", () => {
    /** Ход с usage 1000/100 от провайдера с ключом `name` (у FakeProvider ключ `fake`). */
    const usageTurn = (name?: string) => () => {
      const provider = new FakeProvider([
        [
          { type: "text_delta", text: "ok" },
          { type: "usage", usage: { ...emptyUsage(), input: 1000, output: 100 } },
          { type: "stop", reason: "end" },
        ],
      ]);
      if (name !== undefined) Object.defineProperty(provider, "name", { value: name });
      return provider;
    };
    const writeCache = (daysOld: number) => {
      const fetchedAt = new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000).toISOString();
      mkdirSync(join(dir, "cfg", "luna"), { recursive: true });
      writeFileSync(
        join(dir, "cfg", "luna", "models-cache.json"),
        JSON.stringify({
          version: 1,
          fetched_at: fetchedAt,
          models: { "anthropic/claude-sonnet-4": { input: 30, output: 150 } },
        }),
      );
      return fetchedAt.slice(0, 10);
    };
    const runModel = (model: string, ...extra: string[]) =>
      main(["run", "--provider", "anthropic", "--model", model, ...extra, "x"], deps);

    test("a fresh cache wins over models.toml, no mark", async () => {
      writeCache(1);
      deps.makeProvider = usageTurn("anthropic");
      expect(await runModel("claude-sonnet-4")).toBe(0);
      const text = stderr.join("");
      expect(text).toContain("· claude-sonnet-4 · 1.0k in / 100 out · $0.0450\n");
      expect(text).not.toContain("outdated");
    });

    test("the agent in process uses the cache too (--no-server)", async () => {
      writeCache(1);
      deps.makeProvider = usageTurn("anthropic");
      expect(await runModel("claude-sonnet-4", "--no-server")).toBe(0);
      expect(stderr.join("")).toContain("· claude-sonnet-4 · 1.0k in / 100 out · $0.0450\n");
    });

    test("--no-server closes the language-server pool after the turn", async () => {
      writeCache(1);
      deps.makeProvider = usageTurn("anthropic");
      const close = spyOn(LspPool.prototype, "closeAll");
      try {
        expect(await runModel("claude-sonnet-4", "--no-server")).toBe(0);
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        close.mockRestore();
      }
    });

    test("a cache older than a month marks the cost as possibly outdated", async () => {
      const day = writeCache(40);
      deps.makeProvider = usageTurn("anthropic");
      expect(await runModel("claude-sonnet-4")).toBe(0);
      expect(stderr.join("")).toContain(
        `· claude-sonnet-4 · 1.0k in / 100 out · $0.0450 (prices from ${day} may be outdated: ` +
          "run luna models update)\n",
      );
    });

    test("a stale cache without the model: models.toml price, no mark", async () => {
      writeCache(40);
      deps.makeProvider = usageTurn("anthropic");
      expect(await runModel("claude-opus-4-1")).toBe(0);
      const text = stderr.join("");
      expect(text).toContain("· claude-opus-4-1 · 1.0k in / 100 out · $0.0225\n");
      expect(text).not.toContain("outdated");
    });

    test("[model.pricing] wins over the cache and is never marked", async () => {
      writeCache(40);
      writeFileSync(
        join(dir, "cfg", "luna", "config.toml"),
        '[model.pricing."claude-sonnet-4"]\ninput = 1.0\noutput = 2.0\n',
      );
      deps.makeProvider = usageTurn("anthropic");
      expect(await runModel("claude-sonnet-4")).toBe(0);
      const text = stderr.join("");
      expect(text).toContain("· claude-sonnet-4 · 1.0k in / 100 out · $0.0012\n");
      expect(text).not.toContain("outdated");
    });

    test("a custom provider never uses the cache", async () => {
      writeCache(40);
      writeFileSync(
        join(dir, ".luna.toml"),
        '[provider.custom.local]\nbase_url = "http://localhost:9/v1"\n',
      );
      deps.makeProvider = usageTurn("local");
      expect(
        await main(["run", "--provider", "local", "--model", "claude-sonnet-4", "x"], deps),
      ).toBe(0);
      const text = stderr.join("");
      expect(text).toContain("· claude-sonnet-4 · 1.0k in / 100 out · $0.0045\n");
      expect(text).not.toContain("outdated");
    });

    for (const path of [[], ["--no-server"]]) {
      test(`the mark follows the model that ran the turn after a role switch${path.length ? " (--no-server)" : ""}`, async () => {
        const day = writeCache(40);
        // основная модель без цены и без зрения; картинка уводит ход на роль vision,
        // чья цена — из устаревшего кэша
        writeFileSync(
          join(dir, "cfg", "luna", "config.toml"),
          '[model]\nvision = "claude-sonnet-4"\n',
        );
        writeFileSync(join(dir, "pic.png"), "\x89PNG\r\n\x1a\n");
        deps.makeProvider = usageTurn("anthropic");
        const argv = ["run", ...path, "--provider", "anthropic", "--model", "text-only-model"];
        expect(await main([...argv, "look at @pic.png"], deps)).toBe(0);
        expect(stderr.join("")).toContain(
          `· text-only-model · 1.0k in / 100 out · $0.0450 (prices from ${day} may be outdated: ` +
            "run luna models update)\n",
        );
      });
    }

    test("the shown cost is the one the agent counted (turn_done), not a local recount", async () => {
      writeCache(1);
      // агент на сервере считает для провайдера `fake` (кэш не для него): $0.0045 по
      // models.toml, хотя локальный кэш для anthropic дал бы $0.0450
      deps.makeProvider = usageTurn();
      expect(await runModel("claude-sonnet-4")).toBe(0);
      expect(stderr.join("")).toContain("· claude-sonnet-4 · 1.0k in / 100 out · $0.0045\n");
    });
  });

  test("no usage line with --json", async () => {
    expect(await main(["run", "--json", "x"], deps)).toBe(0);
    expect(stderr.join("")).not.toContain(" in / ");
  });

  test("text mode shows a compaction like Python", () => {
    render({ event: "compacted", summary: "s", removed: 7 }, deps);
    expect(stderr.join("")).toBe("compacted 7 messages into a summary\n");
    expect(stdout).toEqual([]);
  });

  test("a workdir other than . is reported as ignored", async () => {
    deps.makeProvider = () => new FakeProvider([FakeProvider.text("ok")]);
    deps.env.LUNA_WORKDIR = "elsewhere";
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(stderr.join("")).toContain(
      "warning: luna run ignores the workdir 'elsewhere' ([agent] workdir / LUNA_WORKDIR)",
    );
  });

  test("the default workdir gives no warning", async () => {
    deps.makeProvider = () => new FakeProvider([FakeProvider.text("ok")]);
    deps.env.LUNA_WORKDIR = ".";
    expect(await main(["run", "x"], deps)).toBe(0);
    writeFileSync(join(dir, ".luna.toml"), '[agent]\nworkdir = "."\n');
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(stderr.join("")).not.toContain("ignores the workdir");
  });

  /**
   * Провайдер, который шлёт процессу `signal` и ждёт отмены хода: через сервер отмена
   * асинхронна (`POST /cancel`), в процессе — сразу.
   */
  const interrupting = (signal: NodeJS.Signals): Provider => ({
    name: "interrupting",
    async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
      process.emit(signal);
      await new Promise<never>((_, reject) => {
        const fail = () => reject(request.signal.reason);
        if (request.signal.aborted) fail();
        else request.signal.addEventListener("abort", fail, { once: true });
      });
    },
  });

  for (const path of [[], ["--no-server"]]) {
    const how = path.length ? " (--no-server)" : "";
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ] as const) {
      test(`${signal} cancels the turn and exits ${code}${how}`, async () => {
        deps.makeProvider = () => interrupting(signal);
        expect(await main(["run", ...path, "x"], deps)).toBe(code);
        expect(stderr.join("")).toContain("cancelled");
        expect(process.listenerCount(signal)).toBe(0);
      });
    }
  }
});

describe("luna init (PY test_initgen)", () => {
  const lastUserText = (provider: FakeProvider): string => {
    const messages = provider.requests[0]?.messages ?? [];
    return JSON.stringify(messages.at(-1));
  };

  test("existing_action: create without AGENTS.md, update with it", () => {
    expect(existingAction(dir)).toBe("create");
    writeFileSync(join(dir, "AGENTS.md"), "# x\n");
    expect(existingAction(dir)).toBe("update");
  });

  test("the init prompt mentions AGENTS.md and the build/test commands", () => {
    const p = initPrompt(dir);
    expect(p).toContain("AGENTS.md");
    expect(p.toLowerCase()).toContain("build");
  });

  test("init runs one agent turn with the init prompt", async () => {
    const provider = new FakeProvider([FakeProvider.text("wrote AGENTS.md")]);
    deps.makeProvider = () => provider;
    expect(await main(["init"], deps)).toBe(0);
    expect(lastUserText(provider)).toContain("and create an AGENTS.md at its root");
  });

  test("init revises an existing AGENTS.md, also without the server", async () => {
    writeFileSync(join(dir, "AGENTS.md"), "# old\n");
    const provider = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => provider;
    expect(await main(["init", "--no-server"], deps)).toBe(0);
    expect(lastUserText(provider)).toContain("revise the existing an AGENTS.md");
    expect(connects).toBe(0);
  });

  test("init takes no prompt", async () => {
    expect(await main(["init", "write it"], deps)).toBe(2);
    expect(stderr.join("")).toContain("usage:");
    expect(connects).toBe(0);
  });

  test("init in an untrusted folder exits 1 without a turn", async () => {
    const work = join(dir, "untrusted");
    mkdirSync(work);
    deps.cwd = work;
    expect(await main(["init"], deps)).toBe(1);
    expect(stderr.join("")).toBe(`${NO_TTY}\n`);
    expect(connects).toBe(0);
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
    expect(connects).toBe(0);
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
    expect(connects).toBe(0);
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
      expect(connects).toBe(0);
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
    // 22 запуска с журналом /undo: на Windows CI бывает больше 5 с по умолчанию
  }, 60_000);

  test.skipIf(!HAS_GIT)(
    "in git mode a pruned session loses its shadow ref",
    async () => {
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
          const r = await runArgv(["git", ...args], {
            cwd: toAbsPath(dir),
            timeoutMs: 30_000,
            env: process.env,
          });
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
      // git init/commit и два запуска с git-журналом: на Windows CI близко к 5 с по умолчанию
    },
    60_000,
  );
});

describe("--access", () => {
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "кли-снаружи-"));
  });
  afterEach(() => rmSync(outside, { recursive: true, force: true }));
  /** Модель пишет файл вне проекта по абсолютному пути. */
  const writeOutside = () =>
    new FakeProvider([
      assistantMessage([
        {
          type: "tool_call" as const,
          id: "c1",
          name: "write_file",
          args: { file_path: join(outside, "out.txt"), content: "1" },
          extra: {},
        },
      ]),
      FakeProvider.text("done"),
    ]);
  const finished = () =>
    stdout
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "tool_finished");

  for (const path of [["--no-server"], []]) {
    const how = path.length ? " (--no-server)" : " (server)";
    test(`--access full пишет вне проекта${how}`, async () => {
      deps.makeProvider = writeOutside;
      expect(await main(["run", "--json", "--access", "full", ...path, "x"], deps)).toBe(0);
      expect(readFileSync(join(outside, "out.txt"), "utf8")).toBe("1");
    });

    test(`--yes без --access — вне проекта нельзя${how}`, async () => {
      deps.makeProvider = writeOutside;
      expect(await main(["run", "--json", "--yes", ...path, "x"], deps)).toBe(0);
      expect(existsSync(join(outside, "out.txt"))).toBe(false);
      expect(finished()[0]?.detail).toContain("outside the project");
    });

    test(`full папки из пользовательского конфига действует в luna run${how}`, async () => {
      // cwd процесса — не папка проекта: ключ [access.projects] — папка проекта
      expect(process.cwd()).not.toBe(dir);
      setProjectAccess(dir, "full", deps.env);
      deps.makeProvider = writeOutside;
      expect(await main(["run", "--json", ...path, "x"], deps)).toBe(0);
      expect(readFileSync(join(outside, "out.txt"), "utf8")).toBe("1");
    });
  }

  test("--access главнее --yes", async () => {
    deps.makeProvider = () =>
      new FakeProvider([
        assistantMessage([
          {
            type: "tool_call" as const,
            id: "c1",
            name: "write_file",
            args: { file_path: "ok.txt", content: "1" },
            extra: {},
          },
        ]),
        FakeProvider.text("done"),
      ]);
    expect(await main(["run", "--json", "--yes", "--access", "ask", "x"], deps)).toBe(0);
    expect(existsSync(join(dir, "ok.txt"))).toBe(false);
    expect(finished()[0]?.detail).toContain("needs approval");
  });

  test("неизвестный уровень — ошибка и код 2", async () => {
    expect(await main(["run", "--access", "всё", "x"], deps)).toBe(2);
    expect(stderr.join("")).toContain("luna: --access must be one of ask, auto, full");
  });

  test("в терминале --access full спрашивает; «нет» — ничего не делается", async () => {
    const asked: string[] = [];
    let made = false;
    deps.isTty = true;
    deps.ask = (q) => {
      asked.push(q);
      return Promise.resolve("n");
    };
    deps.makeProvider = () => {
      made = true;
      return writeOutside();
    };
    expect(await main(["run", "--json", "--access", "full", "--no-server", "x"], deps)).toBe(1);
    expect(asked[0]).toContain("Полный доступ: Luna сможет менять любые файлы");
    expect(asked[0]).toContain("вне проекта");
    expect(asked[0]).toContain("[y/N]");
    expect(made).toBe(false);
  });

  test("в терминале --access full с «да» работает", async () => {
    deps.isTty = true;
    deps.ask = () => Promise.resolve("y");
    deps.makeProvider = writeOutside;
    expect(await main(["run", "--json", "--access", "full", "--no-server", "x"], deps)).toBe(0);
    expect(readFileSync(join(outside, "out.txt"), "utf8")).toBe("1");
  });
});

describe("luna run through the server", () => {
  const writeOne = () =>
    new FakeProvider([
      FakeProvider.call("write_file", { file_path: "ok.txt", content: "1" }),
      FakeProvider.text("done"),
    ]);
  const answers = (...replies: string[]) => {
    const asked: string[] = [];
    deps.isTty = true;
    deps.ask = (question) => {
      asked.push(question);
      const next = replies.shift();
      return next === undefined ? Promise.reject(new Error("EOF")) : Promise.resolve(next);
    };
    return asked;
  };
  const events = () =>
    stdout
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  test("a turn goes through the server; the shared server keeps running", async () => {
    expect(await main(["run", "о чём?"], deps)).toBe(0);
    expect(connects).toBe(1);
    expect(stdout.join("")).toBe("Это демо.\n");
    const health = await servers[0]?.fetch("/health");
    expect(health?.status).toBe(200);
  });

  test("the provider and model resolved by this client are the ones the turn uses", async () => {
    deps.env.LUNA_MODEL = "m-from-this-shell";
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    // сервер запущен другим клиентом, без LUNA_MODEL
    deps.connect = connectWith({ env: ({ LUNA_MODEL: _drop, ...rest }) => rest });
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(fake.requests[0]?.model).toBe("m-from-this-shell");
    expect(stderr.join("")).toContain("· m-from-this-shell ·");
  });

  for (const [what, keys, warned] of [
    ["the same key", { DEEPSEEK_API_KEY: keyFingerprint("test-key") }, false],
    ["a different key", { DEEPSEEK_API_KEY: keyFingerprint("other-key") }, true],
    ["no key", {}, true],
    ["an old server.json without keys", undefined, false],
  ] as const) {
    test(`a running server with ${what} ${warned ? "is" : "is not"} reported`, async () => {
      deps.makeProvider = () => new FakeProvider([FakeProvider.text("ok")]);
      deps.connect = connectWith(keys ? { keys } : {});
      expect(await main(["run", "--provider", "deepseek", "x"], deps)).toBe(0);
      const warning = stderr.join("").includes("different DEEPSEEK_API_KEY");
      expect(warning).toBe(warned);
      expect(stderr.join("")).not.toContain("test-key");
    });
  }

  test("a server whose key comes from credentials.toml is not reported", async () => {
    // сервер без ключа в окружении берёт его из credentials.toml — тот же, что у клиента
    deps.env.DEEPSEEK_API_KEY = "from-file";
    mkdirSync(join(dir, "cfg", "luna"), { recursive: true });
    writeFileSync(
      join(dir, "cfg", "luna", "credentials.toml"),
      '[deepseek]\napi_key = "from-file"\n',
    );
    deps.makeProvider = () => new FakeProvider([FakeProvider.text("ok")]);
    deps.connect = connectWith({ keys: {} });
    expect(await main(["run", "--provider", "deepseek", "x"], deps)).toBe(0);
    expect(stderr.join("")).not.toContain("different DEEPSEEK_API_KEY");
  });

  test("a server whose environment key differs from this shell's file key is reported", async () => {
    delete deps.env.DEEPSEEK_API_KEY;
    mkdirSync(join(dir, "cfg", "luna"), { recursive: true });
    writeFileSync(
      join(dir, "cfg", "luna", "credentials.toml"),
      '[deepseek]\napi_key = "from-file"\n',
    );
    deps.makeProvider = () => new FakeProvider([FakeProvider.text("ok")]);
    deps.connect = connectWith({ keys: { DEEPSEEK_API_KEY: keyFingerprint("server-env") } });
    expect(await main(["run", "--provider", "deepseek", "x"], deps)).toBe(0);
    expect(stderr.join("")).toContain("different DEEPSEEK_API_KEY");
    expect(stderr.join("")).not.toContain("from-file");
  });

  for (const [what, field] of [
    ["database", "dbPath"],
    ["state dir", "stateDir"],
  ] as const) {
    test(`a running server with another ${what} is reported`, async () => {
      deps.makeProvider = () => new FakeProvider([FakeProvider.text("ok")]);
      deps.connect = connectWith({ extra: { [field]: join(dir, "elsewhere") } });
      expect(await main(["run", "x"], deps)).toBe(0);
      expect(stderr.join("")).toContain(`the running Luna server uses another ${what}`);
    });
  }

  test("a running server with the same database and state dir is not reported", async () => {
    deps.makeProvider = () => new FakeProvider([FakeProvider.text("ok")]);
    deps.connect = connectWith({ extra: { dbPath: db, stateDir: join(stateHome, "luna") } });
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(stderr.join("")).not.toContain("the running Luna server uses another");
  });

  test("a connection lost after a signal still exits with the signal's code", async () => {
    const app = createApp({
      token: "t",
      env: deps.env,
      trustCheck: () => true,
      build: makeSessionBuild({
        env: deps.env,
        providerFactory: () => ({
          name: "dropping",
          async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
            process.emit("SIGTERM");
            // сервер падает целиком: ни отмена, ни поток хода не доходят
            listener.stop(true);
            // ход держится до отмены при `shutdown`, иначе тот не закроет базу (EBUSY на Windows)
            await new Promise((_, reject) => {
              request.signal.addEventListener("abort", () => reject(request.signal.reason), {
                once: true,
              });
            });
          },
        }),
      }),
    });
    const listener = Bun.serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    deps.connect = async () => ({ url: `http://127.0.0.1:${listener.port}`, token: "t" });
    try {
      expect(await main(["run", "x"], deps)).toBe(143);
    } finally {
      listener.stop(true);
      await shutdown(app);
    }
  });

  /** Провайдер, который ждёт отмены хода (или `ms`, после чего отвечает текстом). */
  const waiting = (ms = 60_000): Provider => ({
    name: "waiting",
    async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
      const aborted = Promise.withResolvers<void>();
      request.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      if (request.signal.aborted) aborted.resolve();
      const timedOut = await Promise.race([
        aborted.promise.then(() => false),
        Bun.sleep(ms).then(() => true),
      ]);
      if (!timedOut) throw request.signal.reason;
      yield* new FakeProvider([FakeProvider.text("late")]).stream(request);
    },
  });

  /**
   * Сервер в этом процессе за прослойкой: она записывает ответы `/cancel` и может оборвать
   * поток хода сразу после `turn_started` (поток кончается без последнего события).
   */
  const proxied = (opts: {
    provider: Provider;
    cut?: boolean;
    signalOnPrepare?: NodeJS.Signals;
  }) => {
    const cancels: boolean[] = [];
    let app: LunaApp;
    app = createApp({
      token: "t",
      env: deps.env,
      trustCheck: () => true,
      build: makeSessionBuild({ env: deps.env, providerFactory: () => opts.provider }),
      turnDeps: {
        beforeTurn: async () => {
          if (opts.signalOnPrepare === undefined) return;
          // Сигнал до запуска. Ждём подтверждения отмены подготовки от сервера.
          process.emit(opts.signalOnPrepare);
          await until(() => cancels.length > 0);
        },
      },
    });
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const resp = await app.fetch(request);
        if (path.endsWith("/cancel")) {
          cancels.push(((await resp.clone().json()) as { cancelled: boolean }).cancelled);
        }
        if (!opts.cut || !path.endsWith("/messages") || request.method !== "POST") return resp;
        const reader = (resp.body as ReadableStream<Uint8Array>).getReader();
        let seen = "";
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) return controller.close();
            controller.enqueue(value);
            seen += new TextDecoder().decode(value);
            if (seen.includes("turn_started")) {
              await reader.cancel();
              controller.close();
            }
          },
        });
        return new Response(body, { headers: resp.headers });
      },
    });
    deps.connect = async () => ({ url: `http://127.0.0.1:${listener.port}`, token: "t" });
    return {
      cancels,
      get app() {
        return app;
      },
      async close() {
        try {
          await shutdown(app);
        } finally {
          await listener.stop(true);
        }
      },
    };
  };

  test("a stream that ends without its final event cancels the turn on the server", async () => {
    const server = proxied({ provider: waiting(), cut: true });
    try {
      expect(await main(["run", "x"], deps)).toBe(1);
      expect(stderr.join("")).toContain("connection to the Luna server dropped");
      expect(server.cancels).toEqual([true]);
      const [run] = server.app.state.manager.list();
      await server.app.state.manager.wait(run?.sessionId as string);
      expect(server.app.state.manager.get(run?.sessionId as string)?.status).toBe("cancelled");
    } finally {
      await server.close();
    }
  });

  test("a signal while the turn is being prepared still cancels it, with the signal's code", async () => {
    const server = proxied({ provider: waiting(3000), signalOnPrepare: "SIGINT" });
    try {
      expect(await main(["run", "x"], deps)).toBe(130);
      // Сервер принял первую отмену. Запускать ход для повторной отмены не нужно.
      expect(server.cancels).toEqual([true]);
      expect(server.app.state.manager.list()).toHaveLength(0);
      expect(stderr.join("")).toContain("cancelled");
    } finally {
      await server.close();
    }
  });

  for (const path of [[], ["--no-server"]]) {
    test(`the session title is make_title of the prompt line${path.length ? " (--no-server)" : ""}`, async () => {
      const prompt = `  fix   the\n\tbug ${"x".repeat(100)}`;
      expect(await main(["run", ...path, prompt], deps)).toBe(0);
      const log = new EventLog(appDbPath(deps.env));
      try {
        const titles = log.list(undefined, 10).map((i) => i.title);
        expect(titles).toEqual([makeTitle(prompt)]);
        expect(titles[0]).toBe(`fix the bug ${"x".repeat(60)}…`);
      } finally {
        log.close();
      }
    });
  }

  for (const path of [[], ["--no-server"]]) {
    test(`@name of a project subagent asks to delegate${path.length ? " (--no-server)" : ""}`, async () => {
      mkdirSync(join(dir, ".luna"), { recursive: true });
      writeFileSync(join(dir, ".luna", "subagents.toml"), '[subagent.fresh]\ndescription = "d"\n');
      const fake = new FakeProvider([FakeProvider.text("ok")]);
      deps.makeProvider = () => fake;
      expect(await main(["run", ...path, "@fresh look around"], deps)).toBe(0);
      const sent = fake.requests[0]?.messages.at(-1)?.content ?? [];
      expect(sent.map((b) => (b.type === "text" ? b.text : "")).join("")).toBe(
        "Delegate this to the 'fresh' subagent using the task tool: look around",
      );
    });
  }

  test("--no-server runs the turn in this process", async () => {
    expect(await main(["run", "--no-server", "о чём?"], deps)).toBe(0);
    expect(connects).toBe(0);
    expect(stdout.join("")).toBe("Это демо.\n");
  });

  test("a server that cannot start is a readable error with exit 1", async () => {
    deps.connect = () => Promise.reject(new Error("no port"));
    expect(await main(["run", "x"], deps)).toBe(1);
    expect(stderr.join("")).toBe("luna: cannot start the local server: no port\n");
  });

  test("a server that refuses the session is reported with exit 1", async () => {
    deps.connect = async () => {
      const served = serve(
        createApp({
          token: "t",
          env: deps.env,
          trustCheck: () => false,
          build: makeSessionBuild({ env: deps.env }),
        }),
      );
      servers.push(served);
      return { url: served.base, token: "t" };
    };
    expect(await main(["run", "x"], deps)).toBe(1);
    expect(stderr.join("")).toContain("luna: ");
    expect(stderr.join("")).toContain("workdir_not_trusted");
  });

  test("--json output has no approval_needed and no server index", async () => {
    deps.makeProvider = writeOne;
    expect(await main(["run", "--json", "x"], deps)).toBe(0);
    const all = events();
    expect(all.some((e) => e.event === "approval_needed")).toBe(false);
    expect(all.some((e) => "index" in e)).toBe(false);
  });

  test("on a terminal y approves the write", async () => {
    deps.makeProvider = writeOne;
    const asked = answers("y");
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(readFileSync(join(dir, "ok.txt"), "utf8")).toBe("1");
    expect(asked).toEqual(["[Enter] approve · [e] edit · [a] always · [n] reject > "]);
    expect(stderr.join("")).toContain("write_file wants to run\n┃ write ok.txt\n");
  });

  test("on a terminal n rejects with the reason given", async () => {
    deps.makeProvider = writeOne;
    answers("n", "не тот файл");
    expect(await main(["run", "--json", "x"], deps)).toBe(0);
    expect(existsSync(join(dir, "ok.txt"))).toBe(false);
    const done = events().find((e) => e.event === "tool_finished");
    expect(done?.detail).toContain("не тот файл");
  });

  test("on a terminal a approves and saves the rule", async () => {
    deps.makeProvider = writeOne;
    answers("a", "");
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(existsSync(join(dir, "ok.txt"))).toBe(true);
    expect(readFileSync(join(dir, ".luna", "permissions.toml"), "utf8")).toContain("write_file");
  });

  test("on a terminal e replaces the command", async () => {
    deps.makeProvider = () =>
      new FakeProvider([
        FakeProvider.call("execute", { command: "echo first > e.txt" }),
        FakeProvider.text("ok"),
      ]);
    answers("e", "echo edited > e.txt");
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(readFileSync(join(dir, "e.txt"), "utf8").trim()).toBe("edited");
  });

  test("Ctrl+C or EOF at the approval cancels the turn with 130", async () => {
    deps.makeProvider = writeOne;
    answers();
    expect(await main(["run", "x"], deps)).toBe(130);
    expect(existsSync(join(dir, "ok.txt"))).toBe(false);
    expect(stderr.join("")).toContain("cancelled");
  });

  test("--yes on a terminal still asks about an ask rule", async () => {
    mkdirSync(join(dir, ".luna"), { recursive: true });
    writeFileSync(
      join(dir, ".luna", "permissions.toml"),
      '[permissions]\nask = ["write:ok.txt"]\n',
    );
    deps.makeProvider = writeOne;
    const asked = answers("n", "");
    expect(await main(["run", "--yes", "x"], deps)).toBe(0);
    expect(asked).toHaveLength(2);
    expect(existsSync(join(dir, "ok.txt"))).toBe(false);
  });
});

describe("luna run on the Luna agent", () => {
  const POSIX = process.platform !== "win32";
  const project = (text: string) => writeFileSync(join(dir, ".luna.toml"), text);
  const toml = (s: string) => JSON.stringify(s);

  test("@file attaches the file to the message", async () => {
    writeFileSync(join(dir, "notes.txt"), "заметка-42\n");
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "look at @notes.txt"], deps)).toBe(0);
    const sent = JSON.stringify(fake.requests[0]?.messages);
    expect(sent).toContain("<attached: notes.txt>");
    expect(sent).toContain("заметка-42");
  });

  test("the system prompt is Luna's, with AGENTS.md", async () => {
    writeFileSync(join(dir, "AGENTS.md"), "Пиши тесты.");
    const fake = new FakeProvider([FakeProvider.text("ok")]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "x"], deps)).toBe(0);
    expect(fake.requests[0]?.system).toContain("You are Luna, a calm CLI coding companion.");
    expect(fake.requests[0]?.system).toContain("Пиши тесты.");
  });

  test("a failing verify_command gives exactly one fix-up", async () => {
    const verify = bunScript(dir, "verify", 'console.log("VERIFY-BROKEN"); process.exit(1);');
    project(
      `[agent]\nverify_command = ${toml(verify)}\nformat_command = ""\ndiagnose_command = ""\n`,
    );
    const fake = new FakeProvider([
      FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }),
      FakeProvider.text("done"),
      FakeProvider.text("tried to fix"),
    ]);
    deps.makeProvider = () => fake;
    expect(await main(["run", "--yes", "x"], deps)).toBe(0);
    expect(fake.requests).toHaveLength(3);
    const fixup = JSON.stringify(fake.requests[2]?.messages.at(-1));
    expect(fixup).toContain("The verify command");
    expect(fixup).toContain("VERIFY-BROKEN");
    const err = stderr.join("");
    expect(err).toContain("verify failed");
    expect(err).toContain("verify still failing after 1 retry");
  });

  test("pipeline notices get their level in --json", async () => {
    const verify = bunScript(dir, "verify", "process.exit(0);");
    project(
      `[agent]\nverify_command = ${toml(verify)}\nformat_command = ""\ndiagnose_command = ""\n`,
    );
    deps.makeProvider = () =>
      new FakeProvider([
        FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }),
        FakeProvider.text("done"),
      ]);
    expect(await main(["run", "--json", "--yes", "x"], deps)).toBe(0);
    const events = stdout.map(
      (l) => JSON.parse(l) as { event: string; level?: string; text?: string },
    );
    expect(events).toContainEqual({ event: "notice", level: "ok", text: "✓ verify ok" });
  });

  // В этих тестах проверяем окружение, хуки и остановку уже разрешённых команд.
  function allowTestCommand(command: string) {
    mkdirSync(join(dir, ".luna"), { recursive: true });
    writeFileSync(
      join(dir, ".luna", "permissions.toml"),
      `[permissions]\nallow = ${JSON.stringify(["execute:" + command])}\n`,
    );
  }

  test("a secret in the environment is not visible to execute", async () => {
    allowTestCommand("echo *");
    const saved = { leak: process.env.OPENAI_API_KEY, pass: process.env.LUNA_TEST_TOKEN };
    process.env.OPENAI_API_KEY = "sk-must-not-leak";
    process.env.LUNA_TEST_TOKEN = "passed-on-purpose";
    try {
      project('[execute]\npass_env = ["LUNA_TEST_TOKEN"]\n');
      deps.makeProvider = () =>
        new FakeProvider([
          FakeProvider.call("execute", {
            command: 'echo "[$OPENAI_API_KEY][$LUNA_TEST_TOKEN]" > env.txt',
          }),
          FakeProvider.text("ok"),
        ]);
      expect(await main(["run", "--yes", "x"], deps)).toBe(0);
      expect(readFileSync(join(dir, "env.txt"), "utf8").trim()).toBe("[][passed-on-purpose]");
    } finally {
      for (const [k, v] of [
        ["OPENAI_API_KEY", saved.leak],
        ["LUNA_TEST_TOKEN", saved.pass],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("project [[hooks]] run after the trust gate", async () => {
    allowTestCommand("echo *");
    project('[[hooks]]\nevent = "pre_tool"\nmatch = "execute"\ncommand = "exit 2"\n');
    deps.makeProvider = () =>
      new FakeProvider([
        FakeProvider.call("execute", { command: "echo ran > ran.txt" }),
        FakeProvider.text("ok"),
      ]);
    expect(await main(["run", "--yes", "x"], deps)).toBe(0);
    expect(existsSync(join(dir, "ran.txt"))).toBe(false);
    expect(stderr.join("")).toContain("blocked by hook");
  });

  test("a misspelt provider prefix of a role fails before any request", async () => {
    project('[model]\nfast = "opnai:gpt-5-mini"\n');
    let made = false;
    deps.makeProvider = () => {
      made = true;
      return new FakeProvider([]);
    };
    expect(await main(["run", "x"], deps)).toBe(1);
    expect(stderr.join("")).toContain("did you mean 'openai'?");
    expect(made).toBe(false);
  });

  const endings = [
    ["ok", 0],
    ["error", 1],
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const;
  for (const [ending, code] of endings) {
    const signal = ending.startsWith("SIG") ? (ending as NodeJS.Signals) : null;
    test.skipIf(!POSIX)(
      `a docker sandbox from the config is closed at exit${ending === "ok" ? "" : ` after ${ending}`}`,
      async () => {
        const bin = mkdtempSync(join(tmpdir(), "кли-bin-"));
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
          allowTestCommand("echo *");
          project('[sandbox]\nkind = "docker"\nimage = "img:3"\n');
          const fake = new FakeProvider([
            FakeProvider.call("execute", { command: "echo inside > inside.txt" }),
            ending === "error" ? [new Error("boom")] : FakeProvider.text("ok"),
          ]);
          deps.makeProvider = () =>
            signal === null
              ? fake
              : {
                  name: "signalled",
                  stream(request: ModelRequest) {
                    if (fake.requests.length === 0) return fake.stream(request);
                    process.emit(signal);
                    return {
                      [Symbol.asyncIterator]: () => ({
                        next: () => Promise.reject(request.signal.reason),
                      }),
                    } as AsyncGenerator<ModelEvent>;
                  },
                };
          // песочница через сервер живёт, пока жив runtime сессии на сервере; закрытие при
          // выходе — свойство пути в процессе
          expect(await main(["run", "--no-server", "--yes", "x"], deps)).toBe(code);
          expect(existsSync(join(dir, "inside.txt"))).toBe(true);
          const lines = readFileSync(dockerLog, "utf8").split("\n").filter(Boolean);
          expect(lines[0]).toContain("img:3 sleep infinity");
          expect(lines.at(-1)).toBe("rm -f cid123");
        } finally {
          process.env.PATH = savedPath;
          rmSync(bin, { recursive: true, force: true });
        }
      },
    );
  }
});

test("ask_user в --no-server спрашивает только в терминале и не меняет права", async () => {
  for (const isTty of [true, false]) {
    const provider = new FakeProvider([
      FakeProvider.call("ask_user", { question: "Какая ветка?", options: ["main", "dev"] }),
      FakeProvider.text("Готово"),
    ]);
    const asked: string[] = [];
    expect(
      await main(["run", "--no-server", "Проверь"], {
        ...deps,
        isTty,
        makeProvider: () => provider,
        ask: async (prompt) => {
          asked.push(prompt);
          return "2";
        },
      }),
    ).toBe(0);
    expect(provider.requests[0]?.tools.some((t) => t.name === "ask_user")).toBe(isTty);
    expect(asked.length).toBe(isTty ? 1 : 0);
    if (isTty) expect(JSON.stringify(provider.requests[1]?.messages.at(-1))).toContain("dev");
  }
});

test("ask_user · CLI через локальный обработчик передаёт только ответ или пропуск", async () => {
  const provider = new FakeProvider([
    FakeProvider.call("ask_user", { question: "Формат?", options: ["CSV"] }, "first"),
    FakeProvider.call("ask_user", { question: "Ещё?" }, "second"),
    FakeProvider.text("Итог"),
  ]);
  const env = deps.env;
  const app = createApp({
    token: "test",
    env,
    trustCheck: makeTrustCheck(env),
    build: makeSessionBuild({ env, providerFactory: () => provider }),
  });
  const responses = ["always", ""];
  try {
    const exit = await main(["run", "Тест"], {
      ...deps,
      env,
      isTty: true,
      ask: async () => responses.shift() ?? Promise.reject(Error("лишний ввод")),
      connect: async () => ({ url: "http://luna.invalid", token: "test" }),
      fetch: async (url, init) => app.request(url, init),
    });
    expect(exit).toBe(0);
    expect(responses).toHaveLength(0);
    expect(stdout.join("")).toBe("Итог\n");
    expect(stderr.join("")).toContain("Формат?");
    expect(JSON.stringify(provider.requests[1]?.messages.at(-1))).toContain("always");
    expect(JSON.stringify(provider.requests[2]?.messages.at(-1))).toContain("skipped");
  } finally {
    await shutdown(app);
  }
});

test("ask_user · ответ из Telegram освобождает CLI для следующего вопроса с тем же ID модели", async () => {
  const provider = new FakeProvider([
    FakeProvider.call("ask_user", { question: "Имя?" }, "same"),
    FakeProvider.call("ask_user", { question: "Город?" }, "same"),
    FakeProvider.text("Готово"),
  ]);
  const env = { ...deps.env, HOME: dir };
  const built: string[] = [];
  const app = makeApp(env, { built, wrap: () => provider });
  const calls: string[] = [];
  const inputs: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exit = await main(["run", "Анкета"], {
      ...deps,
      env,
      isTty: true,
      makeProvider: () => provider,
      connect: async () => ({ url: "http://luna.invalid", token: "t" }),
      fetch: async (url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/approve") || path.endsWith("/cancel")) calls.push(path);
        return app.request(url, init);
      },
      ask: async (_, signal) => {
        if (inputs.length) {
          inputs.push("город");
          return "Омск";
        }
        inputs.push("имя");
        const session = app.state.runtimes.peek(built[0] ?? "")?.session;
        const id = session?.pendingApprovals()[0];
        if (!session || !id || !signal) throw Error("Нет открытого вопроса");
        decideFromChannel(session, id, { type: "edit", args: { answers: ["Анна"] } });
        return new Promise<string>((resolve, reject) => {
          timer = setTimeout(() => resolve("запоздалый ответ"), 1000);
          signal.addEventListener(
            "abort",
            () => {
              inputs.push("закрыт");
              reject(Error("вопрос закрыт"));
            },
            { once: true },
          );
        });
      },
    });
    expect(exit).toBe(0);
    expect(inputs).toEqual(["имя", "закрыт", "город"]);
    expect(calls).toEqual([`/sessions/${built[0]}/approve`]);
    expect(stdout.join("")).toBe("Готово\n");
    expect(JSON.stringify(provider.requests[1]?.messages.at(-1))).toContain("Анна");
    expect(JSON.stringify(provider.requests[2]?.messages.at(-1))).toContain("Омск");
  } finally {
    clearTimeout(timer);
    await shutdown(app);
  }
});

test("ask_user · поздний HTTP-ответ не снимает следующий вопрос, EOF отменяет ход", async () => {
  const env = { ...deps.env, HOME: dir };
  const app = makeApp(env, {
    default: [
      FakeProvider.call("ask_user", { question: "Первый?" }),
      FakeProvider.call("ask_user", { question: "Второй?" }),
    ],
  });
  const delayed = Promise.withResolvers<void>();
  let asked = 0;
  let cancels = 0;
  let closed = false;
  try {
    const exit = await main(["run", "Тест"], {
      ...deps,
      env,
      isTty: true,
      connect: async () => ({ url: "http://luna.invalid", token: "t" }),
      fetch: async (url, init) => {
        const response = await app.request(url, init);
        if (url.endsWith("/approve")) {
          await delayed.promise;
          return Response.json({ error: "approval expired" }, { status: 404 });
        }
        if (url.endsWith("/cancel")) cancels++;
        return response;
      },
      ask: async (_, signal) => {
        if (++asked === 1) return "ответ";
        signal?.addEventListener(
          "abort",
          () => {
            closed = true;
          },
          { once: true },
        );
        delayed.resolve();
        await Bun.sleep(0);
        throw Error("EOF");
      },
    });
    expect(exit).toBe(130);
    expect(asked).toBe(2);
    expect(closed).toBe(true);
    expect(cancels).toBe(1);
    expect(stderr.join("")).not.toContain("approval not delivered");
  } finally {
    delayed.resolve();
    await shutdown(app);
  }
});

describe("ask_user · жизненный цикл ввода в SSE", () => {
  const question = (id: string) => ({
    event: "approval_needed",
    value: { action_requests: [{ call_id: id, name: "ask_user", args: { question: id } }] },
  });
  const finished = (id: string, name = "ask_user") => ({
    event: "tool_finished",
    call_id: id,
    name,
    ok: true,
    detail: "",
    duration: 0,
  });
  const done = { event: "turn_done", usage: emptyUsage(), cost: null, stop_reason: "end" };

  function stream(events: object[]) {
    const posts: string[] = [];
    deps.isTty = true;
    deps.env.HOME = dir;
    deps.connect = async () => ({ url: "http://luna.invalid", token: "test" });
    deps.fetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/sessions") return Response.json({ id: "s" });
      if (path === "/sessions/s/messages")
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
      posts.push(path);
      return Response.json({ cancelled: true });
    };
    return posts;
  }

  for (const event of ["tool_started", "tool_finished"]) {
    test(`решение другого клиента через ${event} освобождает ввод для ask_user`, async () => {
      const action = {
        call_id: "w",
        name: "write_file",
        args: { file_path: "test", content: "x" },
      };
      const posts = stream([
        { event: "approval_needed", value: { action_requests: [action] } },
        event === "tool_started"
          ? { event, ...action, args_preview: "test" }
          : { ...finished("w", action.name), ok: false },
        question("Формат?"),
        finished("Формат?"),
        done,
      ]);
      const inputs: string[] = [];
      deps.ask = (prompt, signal) =>
        new Promise<string>((resolve) => {
          inputs.push(prompt);
          signal?.addEventListener("abort", () => resolve("поздно"), { once: true });
        });
      expect(await main(["run", "Тест"], deps)).toBe(0);
      expect(inputs).toHaveLength(2);
      expect(inputs[1]).toContain("Ваш ответ");
      expect(posts).toEqual([]);
    });
  }

  test("503 при отправке ответа завершает CLI и отменяет ожидающий ход", async () => {
    const posts = stream([]);
    const fallback = deps.fetch;
    if (!fallback) throw Error("Нет подмены fetch");
    deps.ask = async () => "CSV";
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    deps.fetch = async (url, init) => {
      if (url.endsWith("/messages")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const data = `data: ${JSON.stringify(question("Формат?"))}\n\n`;
              controller.enqueue(new TextEncoder().encode(data));
              // Сервер ждёт решения. Ограничиваем ожидание при регрессии.
              timer = setTimeout(() => controller.close(), 1000);
              init.signal?.addEventListener("abort", () => {
                aborted = true;
                controller.close();
              });
            },
          }),
        );
      }
      if (url.endsWith("/approve")) {
        posts.push(new URL(url).pathname);
        return Response.json({ error: "unavailable" }, { status: 503 });
      }
      return fallback(url, init);
    };
    try {
      expect(await main(["run", "Тест"], deps)).toBe(1);
      expect(aborted).toBe(true);
      expect(posts).toEqual(["/sessions/s/approve", "/sessions/s/cancel"]);
      expect(stderr.join("")).toContain("503");
    } finally {
      clearTimeout(timer);
    }
  });

  test("чужой tool_finished не мешает вводу, запоздалый ответ не отправляется", async () => {
    const posts = stream([
      question("a"),
      question("b"),
      finished("b"),
      finished("a", "read_file"),
      finished("a"),
      done,
    ]);
    const inputs: AbortSignal[] = [];
    const states: boolean[] = [];
    deps.ask = (_, signal) =>
      new Promise<string>((resolve) => {
        if (!signal) throw Error("Нет сигнала");
        inputs.push(signal);
        signal.addEventListener("abort", () => resolve("поздно"), { once: true });
      });
    deps.out = (text) => {
      if (JSON.parse(text).event === "tool_finished") states.push(inputs[0]?.aborted ?? false);
    };
    expect(await main(["run", "--json", "Тест"], deps)).toBe(0);
    expect(inputs).toHaveLength(1);
    expect(states).toEqual([false, false, true]);
    expect(posts).toEqual([]);
  });

  for (const dropped of [false, true]) {
    test(`закрывает ввод без tool_finished при ${dropped ? "обрыве" : "завершении"} потока`, async () => {
      const posts = stream(dropped ? [question("q")] : [question("q"), done]);
      let aborted = 0;
      deps.ask = (_, signal) =>
        new Promise<string>((_, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              aborted++;
              reject(Error("ввод закрыт"));
            },
            { once: true },
          );
        });
      const before = process.listenerCount("SIGINT");
      expect(await main(["run", "Тест"], deps)).toBe(dropped ? 1 : 0);
      expect(aborted).toBe(1);
      expect(posts).toEqual(dropped ? ["/sessions/s/cancel"] : []);
      expect(process.listenerCount("SIGINT")).toBe(before);
    });
  }
});
