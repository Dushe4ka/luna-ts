import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsPath, EventLog } from "@luna/core";
import { userMessage } from "@luna/protocol";
import { positiveDays } from "../src/cli/sessions.ts";
import { type CliDeps, main, type ServerAddress } from "../src/cli.ts";

let tmp: string;
let work: AbsPath;
let db: string;
let stdout: string[];
let stderr: string[];
let deps: CliDeps;
let servers: Array<{ stop(force?: boolean): unknown }>;

const out = () => stdout.join("");
const err = () => stderr.join("");

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "кли-sessions-")));
  work = join(tmp, "work") as AbsPath;
  mkdirSync(work);
  db = join(tmp, "cfg", "luna", "luna.db");
  stdout = [];
  stderr = [];
  servers = [];
  deps = {
    env: {
      HOME: join(tmp, "home"),
      XDG_CONFIG_HOME: join(tmp, "cfg"),
      XDG_STATE_HOME: join(tmp, "state"),
      LUNA_DB: db,
    },
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: work,
    isTty: false,
    // по умолчанию сервера нет: настоящий `server.json` не читается
    liveServer: () => null,
  };
  mkdirSync(join(tmp, "cfg", "luna"), { recursive: true });
});
afterEach(() => {
  for (const s of servers) s.stop(true);
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Python `_log_session`: сессия с одной записью пользователя. */
function logSession(
  title: string,
  opts: { parentId?: string; meta?: Record<string, unknown>; updated?: number } = {},
): string {
  const log = new EventLog(db);
  try {
    const sid = log.create(work, {
      title,
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      ...(opts.meta ? { meta: opts.meta } : {}),
    });
    log.append(sid, "user", { message: userMessage(title) });
    return sid;
  } finally {
    log.close();
    if (opts.updated !== undefined) setUpdated(opts.updated);
  }
}

function setUpdated(updated: number, id?: string): void {
  const conn = new Database(db);
  try {
    if (id === undefined) {
      conn
        .query(
          "UPDATE sessions SET updated = ? WHERE id = (SELECT id FROM sessions ORDER BY rowid DESC LIMIT 1)",
        )
        .run(updated);
    } else {
      conn.query("UPDATE sessions SET updated = ? WHERE id = ?").run(updated, id);
    }
  } finally {
    conn.close();
  }
}

function exists(id: string): boolean {
  const log = new EventLog(db);
  try {
    return log.info(id) !== null;
  } finally {
    log.close();
  }
}

/** Поддельный сервер: `/agents`, `/sessions` и `DELETE /sessions/:id` по сценарию. */
function fakeServer(opts: {
  agents?: Record<string, unknown>;
  sessions?: Array<Record<string, unknown>>;
  deleteStatus?: number;
}): { address: ServerAddress; deleted: string[] } {
  const deleted: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== "Bearer t")
        return new Response(null, { status: 401 });
      if (req.method === "GET" && url.pathname === "/agents") {
        return Response.json(opts.agents ?? { runs: [], tasks: [] });
      }
      if (req.method === "GET" && url.pathname === "/sessions") {
        return Response.json({ sessions: opts.sessions ?? [] });
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/sessions/")) {
        const status = opts.deleteStatus ?? 200;
        if (status === 200) {
          deleted.push(decodeURIComponent(url.pathname.slice("/sessions/".length)));
          return Response.json({ deleted: true });
        }
        return Response.json({ error: "session_busy" }, { status });
      }
      return new Response(null, { status: 404 });
    },
  });
  servers.push(server);
  return { address: { url: `http://127.0.0.1:${server.port}`, token: "t" }, deleted };
}

describe("luna sessions (PY test_cli)", () => {
  test("list shows conversations and forks but not children", async () => {
    const top = logSession("keep me");
    const fork = logSession("a fork", { parentId: top, meta: { kind: "fork" } });
    const child = logSession("sub run", { parentId: top });
    expect(await main(["sessions"], deps)).toBe(0);
    expect(out()).toContain(`${top}  keep me\n`);
    expect(out()).toContain(`${fork}  a fork\n`);
    expect(out()).not.toContain(child);
    stdout.length = 0;
    expect(await main(["sessions", "list"], deps)).toBe(0);
    expect(out()).toContain(top);
  });

  test("rm removes the conversation and its children but not forks", async () => {
    const top = logSession("top");
    const child = logSession("child", { parentId: top });
    const fork = logSession("fork", { parentId: top, meta: { kind: "fork" } });
    expect(await main(["sessions", "rm", child], deps)).toBe(2);
    expect(err()).toBe(
      `luna: ${child} is a subagent/background run of ${top}; delete that session instead\n`,
    );
    expect(await main(["sessions", "rm", top], deps)).toBe(0);
    expect(out()).toBe(`deleted ${top}\n`);
    expect(exists(top)).toBe(false);
    expect(exists(child)).toBe(false);
    expect(exists(fork)).toBe(true);
    stderr.length = 0;
    expect(await main(["sessions", "rm", "nope"], deps)).toBe(2);
    expect(err()).toBe("luna: no session nope\n");
  });

  test("rm goes through a live server and respects busy", async () => {
    const sid = logSession("busy one");
    const { address } = fakeServer({ deleteStatus: 409 });
    deps.liveServer = () => address;
    expect(await main(["sessions", "rm", sid], deps)).toBe(1);
    expect(err()).toBe(`luna: ${sid} is running; stop it first\n`);
    expect(exists(sid)).toBe(true);
  });

  test("rm through an idle live server deletes there, not in the journal", async () => {
    const sid = logSession("idle");
    const fake = fakeServer({});
    deps.liveServer = () => fake.address;
    expect(await main(["sessions", "rm", sid], deps)).toBe(0);
    expect(fake.deleted).toEqual([sid]);
    // удалял сервер (поддельный ничего не удалил): CLI журнал не трогал
    expect(exists(sid)).toBe(true);
  });

  test("rm refuses when a descendant runs on the live server", async () => {
    const top = logSession("top");
    const child = logSession("child", { parentId: top });
    const fake = fakeServer({
      agents: { runs: [], tasks: [{ session_id: child, status: "running" }] },
    });
    deps.liveServer = () => fake.address;
    expect(await main(["sessions", "rm", top], deps)).toBe(1);
    expect(fake.deleted).toEqual([]);
    expect(exists(top)).toBe(true);
    expect(exists(child)).toBe(true);
  });

  test("a background run of the session also counts as active work", async () => {
    const top = logSession("top");
    const fake = fakeServer({
      agents: { runs: [{ session_id: top, status: "queued" }], tasks: [] },
    });
    deps.liveServer = () => fake.address;
    expect(await main(["sessions", "rm", top], deps)).toBe(1);
    expect(fake.deleted).toEqual([]);
  });

  test("an unreachable server falls back to the journal", async () => {
    const sid = logSession("gone");
    const fake = fakeServer({});
    servers.pop()?.stop(true);
    deps.liveServer = () => fake.address;
    expect(await main(["sessions", "rm", sid], deps)).toBe(0);
    expect(exists(sid)).toBe(false);
    // Windows отвечает на закрытый порт не сразу (повторы SYN)
  }, 20_000);

  test("a server on another database is not asked", async () => {
    const sid = logSession("mine");
    const fake = fakeServer({ deleteStatus: 409 });
    deps.liveServer = () => ({ ...fake.address, dbPath: join(tmp, "other.db") });
    expect(await main(["sessions", "rm", sid], deps)).toBe(0);
    expect(exists(sid)).toBe(false);
  });

  test("the same database through a symlinked path still goes through the server", async () => {
    const sid = logSession("busy via link");
    const link = join(tmp, "cfg-link");
    // `junction` — каталог-ссылка без прав администратора на Windows; на POSIX тип не важен
    symlinkSync(join(tmp, "cfg"), link, "junction");
    const fake = fakeServer({ deleteStatus: 409 });
    deps.liveServer = () => ({ ...fake.address, dbPath: join(link, "luna", "luna.db") });
    expect(await main(["sessions", "rm", sid], deps)).toBe(1);
    expect(err()).toBe(`luna: ${sid} is running; stop it first\n`);
    expect(exists(sid)).toBe(true);
  });

  test("prune removes old conversations and their children", async () => {
    const fresh = logSession("fresh");
    const old = logSession("old one", { updated: 0 });
    const oldChild = logSession("its child", { parentId: old, updated: 0 });
    expect(await main(["sessions", "prune", "--days", "30"], deps)).toBe(0);
    expect(out()).toBe(`removed ${old}  old one\npruned 1 session(s)\n`);
    expect(exists(old)).toBe(false);
    expect(exists(oldChild)).toBe(false);
    expect(exists(fresh)).toBe(true);
  });

  test("prune skips sessions the live server reports as running", async () => {
    const running = logSession("running", { updated: 0 });
    const fake = fakeServer({ sessions: [{ id: running, running: true }] });
    deps.liveServer = () => fake.address;
    expect(await main(["sessions", "prune", "--days", "1"], deps)).toBe(0);
    expect(exists(running)).toBe(true);
    expect(out()).toBe("pruned 0 session(s)\n");
  });

  for (const days of ["-1", "0", "nan", "inf", "-inf", "abc"]) {
    test(`prune rejects --days ${days}`, async () => {
      const sid = logSession("precious", { updated: 0 });
      expect(await main(["sessions", "prune", "--days", days], deps)).toBe(2);
      expect(err()).toContain("--days");
      expect(err()).toStartWith("usage: luna sessions prune [-h] [--days DAYS]\n");
      expect(exists(sid)).toBe(true);
    });
  }

  test("usage errors carry Python's argparse text", async () => {
    const cases: Array<[string[], string]> = [
      [
        ["sessions", "bogus"],
        "usage: luna sessions [-h] {list,rm,prune} ...\nluna sessions: error: argument cmd: " +
          "invalid choice: 'bogus' (choose from 'list', 'rm', 'prune')\n",
      ],
      [
        ["sessions", "rm"],
        "usage: luna sessions rm [-h] session_id\n" +
          "luna sessions rm: error: the following arguments are required: session_id\n",
      ],
      [
        ["sessions", "prune", "--days", "0"],
        "usage: luna sessions prune [-h] [--days DAYS]\nluna sessions prune: error: argument " +
          "--days: --days must be a finite number greater than 0\n",
      ],
      [
        ["sessions", "prune", "--days", "abc"],
        "usage: luna sessions prune [-h] [--days DAYS]\nluna sessions prune: error: argument " +
          "--days: invalid number of days: 'abc'\n",
      ],
      [
        ["sessions", "prune", "--days"],
        "usage: luna sessions prune [-h] [--days DAYS]\n" +
          "luna sessions prune: error: argument --days: expected one argument\n",
      ],
      [
        ["sessions", "prune", "--days", "1", "extra"],
        "usage: luna sessions [-h] {list,rm,prune} ...\n" +
          "luna sessions: error: unrecognized arguments: extra\n",
      ],
    ];
    for (const [argv, text] of cases) {
      stderr.length = 0;
      expect(await main(argv, deps)).toBe(2);
      expect(err()).toBe(text);
    }
  });

  test("positiveDays parses like Python float", () => {
    expect(positiveDays("1.5")).toBe(1.5);
    expect(positiveDays(" 1_0 ")).toBe(10);
    expect(positiveDays("1e1")).toBe(10);
    expect(positiveDays("--days=2".slice(7))).toBe(2);
    expect(() => positiveDays("Infinity")).toThrow("finite");
    expect(() => positiveDays("0x10")).toThrow("invalid number of days: '0x10'");
  });

  test("--days=N and a unique prefix work like argparse", async () => {
    logSession("old", { updated: 0 });
    expect(await main(["sessions", "prune", "--days=1"], deps)).toBe(0);
    expect(out()).toContain("pruned 1 session(s)");
    stdout.length = 0;
    logSession("old2", { updated: 0 });
    expect(await main(["sessions", "prune", "--da", "1"], deps)).toBe(0);
    expect(out()).toContain("pruned 1 session(s)");
  });
});
