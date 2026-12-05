/**
 * `luna sessions [list|rm <id>|prune [--days N]]` для текущей папки (порт `_run_sessions`
 * из `PY/luna/cli.py`).
 *
 * Удаление не трогает сессию с живым ходом. Если локальный сервер запущен (его `server.json`
 * и живой pid) и пишет в ту же базу, удаление идёт через него: сервер знает, какие ходы и
 * фоновые задачи идут, отказывает `409` и сбрасывает свой runtime удалённой сессии. Сервера
 * нет (или он не отвечает) — удаление прямо в журнале: ходов тогда некому вести. Сервер ради
 * `sessions` не запускается (как у Python).
 */
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { LunaClient, ServerError } from "@luna/client";
import {
  type AbsPath,
  conversations,
  descendants,
  EventLog,
  isConversation,
  processAlive,
  pyRepr,
  pyStr,
  realpathLoose,
  toAbsPath,
} from "@luna/core";
import type { CliDeps, ServerAddress } from "../cli.ts";
import { readTokenFile } from "../server/auth.ts";
import { dbPath as appDbPath } from "../store.ts";
import { ArgTypeError, type GroupSpec, parseGroup, usageExit } from "./args.ts";

type Env = Record<string, string | undefined>;

/** Python `float()`: знак, `_` между цифрами, экспонента, `inf`/`infinity`/`nan`. */
const FLOAT =
  /^[+-]?(?:\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:[eE][+-]?\d+(?:_\d+)*)?$/;
const NON_FINITE = /^[+-]?(?:inf|infinity|nan)$/i;

/** Python `_positive_days`. */
export function positiveDays(value: string): number {
  const s = value.trim();
  let days: number;
  if (NON_FINITE.test(s)) days = Number.NaN;
  else if (FLOAT.test(s)) days = Number(s.replaceAll("_", ""));
  else throw new ArgTypeError(`invalid number of days: ${pyRepr(value)}`);
  if (!Number.isFinite(days) || days <= 0) {
    throw new ArgTypeError("--days must be a finite number greater than 0");
  }
  return days;
}

const SESSIONS: GroupSpec = {
  prog: "luna sessions",
  usage: "usage: luna sessions [-h] {list,rm,prune} ...",
  defaultSub: "list",
  subs: {
    list: { prog: "luna sessions list", usage: "usage: luna sessions list [-h]" },
    rm: {
      prog: "luna sessions rm",
      usage: "usage: luna sessions rm [-h] session_id",
      required: ["session_id"],
    },
    prune: {
      prog: "luna sessions prune",
      usage: "usage: luna sessions prune [-h] [--days DAYS]",
      options: { "--days": { kind: "value", convert: positiveDays } },
    },
  },
};

/** Python `_live_server`: работающий сервер из `server.json` (живой pid) или `null`. */
export function liveServer(env: Env): ServerAddress | null {
  const info = readTokenFile(env);
  if (info === null || typeof info.pid !== "number" || !processAlive(info.pid)) return null;
  return {
    url: `http://127.0.0.1:${info.port}`,
    token: info.token,
    ...(info.dbPath !== undefined ? { dbPath: info.dbPath } : {}),
    ...(info.stateDir !== undefined ? { stateDir: info.stateDir } : {}),
  };
}

/**
 * Сервер, через который удалять: живой и с той же базой. Сервер с другой `luna.db`
 * (`LUNA_DB` у них разный) этих сессий не ведёт — им удалять нечего.
 */
function serverFor(deps: CliDeps): ServerAddress | null {
  const server = (deps.liveServer ?? liveServer)(deps.env);
  if (server === null) return null;
  if (server.dbPath !== undefined && !sameFile(server.dbPath, appDbPath(deps.env))) return null;
  return server;
}

/** Канонический путь: `realpath`, для несуществующего — с раскрытыми ссылками родителей. */
function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return realpathLoose(resolve(path));
  }
}

/**
 * Один ли это файл базы (`/tmp` и `/private/tmp` — один). Сомнение — «один»: тогда решает
 * сервер, а прямое удаление в обход живого хода не случится.
 */
function sameFile(a: string, b: string): boolean {
  try {
    if (canonical(a) === canonical(b)) return true;
    const sa = statSync(a, { throwIfNoEntry: false });
    const sb = statSync(b, { throwIfNoEntry: false });
    if (sa !== undefined && sb !== undefined) return sa.dev === sb.dev && sa.ino === sb.ino;
    return false;
  } catch {
    return true;
  }
}

async function withClient<T>(server: ServerAddress, use: (c: LunaClient) => Promise<T>) {
  const client = new LunaClient({ baseUrl: server.url, token: server.token });
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

const ACTIVE = new Set(["queued", "running", "waiting"]);

/** Python `_has_active_work`: идёт ли на сервере ход или фоновая задача сессии из `ids`. */
async function hasActiveWork(server: ServerAddress, ids: ReadonlySet<string>): Promise<boolean> {
  let agents: Record<string, unknown>;
  try {
    agents = await withClient(server, (c) => c.agents());
  } catch (err) {
    if (err instanceof ServerError) return false; // недоступен: удаление ниже это покажет
    throw err;
  }
  const items = [agents.runs, agents.tasks].flatMap((list) => (Array.isArray(list) ? list : []));
  return items.some((item) => {
    if (typeof item !== "object" || item === null) return false;
    const { session_id: sid, status } = item as Record<string, unknown>;
    return typeof sid === "string" && ids.has(sid) && ACTIVE.has(String(status));
  });
}

/**
 * Python `_delete_conversation`: удалить разговор с его запусками субагентов и фоновых задач
 * (ветки — отдельные разговоры, остаются). `"busy"` — сервер отказал: идёт ход или задача.
 */
async function deleteConversation(
  log: EventLog,
  sessionId: string,
  deps: CliDeps,
): Promise<"deleted" | "busy"> {
  const children = descendants(log, sessionId);
  const server = serverFor(deps);
  let done = false;
  if (server !== null) {
    if (await hasActiveWork(server, new Set([sessionId, ...children]))) return "busy";
    try {
      await withClient(server, (c) => c.deleteSession(sessionId));
      done = true;
    } catch (err) {
      if (!(err instanceof ServerError)) throw err;
      if (err.status === 409) return "busy";
      if (err.status !== undefined) throw err;
      // сервер не отвечает: удалить прямо в журнале
    }
  }
  if (!done) log.delete(sessionId); // каскадом — запуски субагентов и фоновых задач
  return "deleted";
}

/** Python `_running_ids`: id сессий папки, которые сервер называет идущими. */
async function runningIds(workdir: AbsPath, deps: CliDeps): Promise<Set<string>> {
  const server = serverFor(deps);
  if (server === null) return new Set();
  try {
    const rows = await withClient(server, (c) => c.listSessions(workdir));
    return new Set(rows.filter((r) => r.running === true).map((r) => String(r.id)));
  } catch (err) {
    if (err instanceof ServerError) return new Set();
    throw err;
  }
}

export async function runSessions(argv: string[], deps: CliDeps): Promise<number> {
  let parsed: ReturnType<typeof parseGroup>;
  try {
    parsed = parseGroup(SESSIONS, argv);
  } catch (err) {
    const code = usageExit(err, deps);
    if (code === null) throw err;
    return code;
  }
  const log = new EventLog(appDbPath(deps.env));
  try {
    const workdir = toAbsPath(resolve(deps.cwd));
    if (parsed.cmd === "list") {
      for (const info of conversations(log, workdir)) {
        deps.out(`${info.id}  ${info.title || "(untitled)"}\n`);
      }
      return 0;
    }
    if (parsed.cmd === "rm") {
      const sessionId = parsed.args.session_id as string;
      const info = log.info(sessionId);
      if (info === null) {
        deps.err(`luna: no session ${sessionId}\n`);
        return 2;
      }
      if (!isConversation(info)) {
        deps.err(
          `luna: ${sessionId} is a subagent/background run of ${pyStr(info.parentId)}; ` +
            "delete that session instead\n",
        );
        return 2;
      }
      if ((await deleteConversation(log, sessionId, deps)) === "busy") {
        deps.err(`luna: ${sessionId} is running; stop it first\n`);
        return 1;
      }
      deps.out(`deleted ${sessionId}\n`);
      return 0;
    }
    const days = (parsed.options["--days"] as number | undefined) ?? 30;
    const cutoff = Date.now() / 1000 - days * 86400;
    const running = await runningIds(workdir, deps);
    let removed = 0;
    for (const info of log.list(workdir, 1_000_000)) {
      if (!isConversation(info) || info.updated >= cutoff || running.has(info.id)) continue;
      if ((await deleteConversation(log, info.id, deps)) === "deleted") {
        removed++;
        deps.out(`removed ${info.id}  ${info.title || "(untitled)"}\n`);
      }
    }
    deps.out(`pruned ${removed} session(s)\n`);
    return 0;
  } catch (err) {
    if (!(err instanceof ServerError)) throw err;
    deps.err(`luna: ${err.message}\n`);
    return 1;
  } finally {
    log.close();
  }
}
