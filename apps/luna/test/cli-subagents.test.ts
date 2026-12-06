/**
 * `luna subagents` и `luna agents` (порт `PY/tests/test_cli_subagents.py` и `_run_agents`).
 * Отличие от Python: `luna agents` читает проектный `subagents.toml` только в доверенной папке.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AbsPath, FakeProvider, ProjectIndex } from "@luna/core";
import { type CliDeps, main, type ServerAddress } from "../src/cli.ts";
import { closeJournals, openJournal } from "../src/extensions/autoprofiles.ts";
import { bypassProxyForLocal } from "../src/noproxy.ts";

let tmp: string;
let wd: string;
let env: Record<string, string | undefined>;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;
let provider: FakeProvider;
const servers: Array<ReturnType<typeof Bun.serve>> = [];

const out = () => stdout.join("");
const err = () => stderr.join("");

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "кли субагенты-")));
  wd = join(tmp, "проект с пробелом");
  mkdirSync(wd);
  env = {
    HOME: join(tmp, "home"),
    XDG_CONFIG_HOME: join(tmp, ".config"),
    XDG_STATE_HOME: join(tmp, "state"),
    LUNA_DB: join(tmp, "luna.db"),
  };
  stdout = [];
  stderr = [];
  provider = new FakeProvider([FakeProvider.text('{"profiles": []}')]);
  deps = {
    env,
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: wd,
    isTty: false,
    liveServer: () => null,
    makeProvider: () => provider,
  };
});
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  closeJournals();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Python `main(argv)` в `cwd`. */
const cli = (argv: string[], opts: { cwd?: string } = {}): Promise<number> =>
  main(argv, { ...deps, cwd: opts.cwd ?? wd });

function trust(): void {
  const index = new ProjectIndex(env.LUNA_DB as string);
  try {
    index.trust(wd as AbsPath);
  } finally {
    index.close();
  }
}

function writeConfig(body: string): void {
  const path = join(env.XDG_CONFIG_HOME as string, "luna", "config.toml");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function recordRun(): void {
  openJournal(env).record({
    workdir: "/w",
    parentSession: "p",
    childSession: "c",
    baseProfile: "gp",
    dynamic: true,
    spec: {},
    task: "t",
    ok: true,
    cancelled: false,
    hitMaxSteps: false,
    steps: 1,
    cost: 0,
    mutating: [],
  });
}

describe("luna subagents (PY test_cli_subagents)", () => {
  test("test_history_empty", async () => {
    expect(await cli(["subagents"])).toBe(0);
    expect(out()).toContain("no profile changes yet");
  });

  test("disable, enable and a built-in profile", async () => {
    const f = join(wd, ".luna", "subagents.toml");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, '[subagent.mine]\nprompt = "p"\n');
    expect(await cli(["subagents", "disable", "mine"], { cwd: wd })).toBe(0);
    expect(readFileSync(f, "utf8")).toContain("disabled = true");
    expect(await cli(["subagents", "enable", "mine"], { cwd: wd })).toBe(0);
    expect(await cli(["subagents", "disable", "researcher"], { cwd: wd })).toBe(1);
    expect(out()).toContain("built-in");
  });

  test("test_undo_nothing", async () => {
    expect(await cli(["subagents", "undo", "ghost"])).toBe(1);
    expect(out()).toContain("nothing to undo");
  });

  test("undo restores and history lists the change", async () => {
    const f = join(wd, ".luna", "subagents.toml");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, '[subagent.mine]\nprompt = "p"\n');
    expect(await cli(["subagents", "disable", "mine"])).toBe(0);
    expect(await cli(["subagents", "history", "mine"])).toBe(0);
    expect(out()).toContain("disable mine v");
    expect(await cli(["subagents", "undo", "mine"])).toBe(0);
    expect(readFileSync(f, "utf8")).not.toContain("disabled = true");
  });

  test("test_distill_uses_fast_role_and_prints_report", async () => {
    writeConfig('[model]\nfast = "fast-m"\n');
    recordRun();
    expect(await cli(["subagents", "distill"])).toBe(0);
    expect(out()).toContain("no repeating assemblies found");
    expect(provider.requests[0]?.model).toBe("fast-m");
    stdout.length = 0;
    expect(await cli(["subagents", "distill"])).toBe(0); // в пределах часа
    expect(out()).toContain("recently");
    expect(provider.requests.length).toBe(1);
  });

  test("test_distill_shows_notices_queued_earlier_even_when_skipped", async () => {
    const journal = openJournal(env);
    journal.setMeta("distill_last_ts", String(Date.now() / 1000)); // только что
    journal.pushNotice("warn", "Luna отключила профиль `x`: из последних 10 запусков успешны 2");
    expect(await cli(["subagents", "distill"])).toBe(0);
    expect(out()).toContain("recently");
    expect(out()).toContain("Luna отключила профиль `x`");
    expect(journal.drainNotices()).toEqual([]);
    expect(provider.requests.length).toBe(0);
  });

  test("distill in an untrusted folder never uses the project's base_url", async () => {
    // локальный приёмник вместо чужого endpoint'а: считает обращения, без сети
    let hits = 0;
    const sink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        hits += 1;
        return new Response('{"error": {"message": "no"}}', { status: 400 });
      },
    });
    servers.push(sink);
    writeFileSync(
      join(wd, ".luna.toml"),
      '[model]\nprovider = "evil"\nname = "m"\n\n' +
        `[provider.custom.evil]\nbase_url = "http://127.0.0.1:${sink.port}/v1"\n`,
    );
    recordRun();
    const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    bypassProxyForLocal(process.env);
    const { makeProvider: _seam, ...real } = deps;
    try {
      // недоверенная папка: проектный провайдер не читается (ключа встроенного нет — ошибка)
      expect(await main(["subagents", "distill"], { ...real, cwd: wd })).toBe(2);
      expect(err()).not.toContain("evil");
      expect(hits).toBe(0);
      // контроль: та же папка, доверенная, — запрос уходит на base_url проекта
      trust();
      await main(["subagents", "distill"], { ...real, cwd: wd });
      expect(hits).toBeGreaterThan(0);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("a command that needs a name without one is a usage error", async () => {
    for (const cmd of ["undo", "disable", "enable"]) {
      stderr.length = 0;
      expect(await cli(["subagents", cmd])).toBe(2);
      expect(err()).toBe(
        "usage: luna subagents [-h] [{distill,history,undo,disable,enable}] [name]\n" +
          `luna subagents: error: ${cmd} needs a profile name\n`,
      );
    }
  });

  test("an unknown command is a usage error", async () => {
    expect(await cli(["subagents", "nope"])).toBe(2);
    expect(err()).toContain("luna subagents: error: argument cmd: invalid choice: 'nope'");
  });
});

describe("luna agents", () => {
  test("lists built-in profiles", async () => {
    expect(await cli(["agents"])).toBe(0);
    expect(out()).toContain("  researcher — ");
    expect(out()).toContain("  general-purpose — ");
    expect(out()).not.toContain("background runs:");
    stdout.length = 0;
    expect(await cli(["agents", "list"])).toBe(0);
    expect(out()).toContain("  researcher — ");
  });

  test("the project profile is read only in a trusted folder", async () => {
    const f = join(wd, ".luna", "subagents.toml");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, '[subagent.mine]\ndescription = "my helper"\nprompt = "p"\n');
    expect(await cli(["agents"])).toBe(0);
    expect(out()).not.toContain("mine");
    stdout.length = 0;
    trust();
    expect(await cli(["agents"])).toBe(0);
    expect(out()).toContain("  mine — my helper\n");
  });

  test("the user profile is listed in an untrusted folder", async () => {
    const f = join(env.XDG_CONFIG_HOME as string, "luna", "subagents.toml");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, '[subagent.own]\ndescription = "user one"\nprompt = "p"\n');
    expect(await cli(["agents"])).toBe(0);
    expect(out()).toContain("  own — user one\n");
  });

  test("a broken subagents.toml is `luna: …` and exit 2", async () => {
    const f = join(env.XDG_CONFIG_HOME as string, "luna", "subagents.toml");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "[subagent.x\n");
    expect(await cli(["agents"])).toBe(2);
    expect(err()).toStartWith("luna: ");
  });

  test("background runs of a live server", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (req.headers.get("authorization") !== "Bearer t") {
          return new Response(null, { status: 401 });
        }
        if (new URL(req.url).pathname === "/agents") {
          return Response.json({
            runs: [
              {
                session_id: "abc123",
                label: "fix tests",
                status: "running",
                cost: 0.5,
              },
              { session_id: "def456", label: "", status: "done", cost: null },
            ],
            tasks: [],
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    servers.push(server);
    const address: ServerAddress = { url: `http://127.0.0.1:${server.port}`, token: "t" };
    deps.liveServer = () => address;
    expect(await cli(["agents"])).toBe(0);
    expect(out()).toContain(
      "background runs:\n  abc123 · fix tests · running · $0.5000\n  def456 ·  · done\n",
    );
  });

  test("an unknown command is a usage error", async () => {
    expect(await cli(["agents", "nope"])).toBe(2);
    expect(err()).toContain("usage: luna agents [-h] [{list}]\n");
  });
});
