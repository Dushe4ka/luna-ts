import { dlopen, ptr } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, dirname, extname, parse, resolve } from "node:path";
import { canonicalPath } from "@luna/core";
import type { Hono } from "hono";
import { type ExpectedSource, sourceIdentity } from "../plugins/archive.ts";
import { check } from "../plugins/store.ts";
import type { ServerState } from "./app.ts";
import { authorizeSource } from "./auth.ts";
import { isChatSession } from "./runtime.ts";
import { absolute, trustError } from "./trust.ts";

type Source = Pick<ExpectedSource, "path" | "kind">;
type Snapshot = Pick<ExpectedSource, "path" | "identity">;
type Selection = {
  sessionId: string;
  source: Source;
  snapshot: Snapshot;
  expires: number;
  current: () => boolean;
};

const selections = new Map<string, Selection>();
const TTL_MS = 5 * 60_000;

function validSource(value: unknown): value is Source {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const { path, kind } = value as Partial<Source>;
  if (
    typeof path !== "string" ||
    path.length > 4096 ||
    !absolute(path) ||
    /^[\\/]{2}/.test(path) ||
    path !== resolve(path) ||
    path === parse(path).root ||
    /[:\p{Cc}\p{Cf}]/u.test(path.slice(parse(path).root.length)) ||
    /[\\<>?"|*]/.test(basename(path))
  )
    return false;
  if (kind === "folder") return true;
  if (kind === "zip") return extname(path).toLowerCase() === ".zip";
  const catalog = basename(path).toLowerCase() === "catalog.json";
  return kind === "catalog"
    ? catalog
    : kind === "mcp" && !catalog && extname(path).toLowerCase() === ".json";
}

// Как в T7, lstat на Windows не распознаёт все reparse points.
const win32 =
  process.platform === "win32"
    ? dlopen("kernel32.dll", { GetFileAttributesW: { args: ["ptr"], returns: "u32" } })
    : null;

function localStat(path: string) {
  if (win32) {
    const name = Buffer.from(`${path}\0`, "utf16le");
    const attrs = win32.symbols.GetFileAttributesW(ptr(name));
    if (attrs === 0xffffffff) throw new Error();
    if (attrs & 0x400) return;
  }
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isSymbolicLink()) return stat;
}

/** Проверяем сверху вниз, пока исходное имя ещё не раскрыто через realpath. */
function sourceStat(path: string) {
  const parents: string[] = [];
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) parents.push(dir);
  for (const dir of parents.reverse()) {
    if (localStat(dir)?.isDirectory()) continue;
    if (
      process.platform === "darwin" &&
      ["/tmp", "/var", "/etc"].includes(dir) &&
      canonicalPath(dir) === `/private${dir}`
    )
      continue;
    return;
  }
  return localStat(path);
}

/** Только метаданные корня. Состав, содержимое и лимиты распаковки проверяет stage. */
function inspect({ path, kind }: Source): Snapshot | 400 | 409 | 413 {
  try {
    const stat = sourceStat(path);
    if (!stat) return 400;
    if (kind === "folder" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) return 400;
    if (
      (kind === "zip" && stat.size > 64n * 1024n * 1024n) ||
      ((kind === "mcp" || kind === "catalog") && stat.size > 1024n * 1024n)
    )
      return 413;
    const real = canonicalPath(path);
    if (!validSource({ path: real, kind })) return 400;
    return {
      path: real,
      identity: sourceIdentity(stat),
    };
  } catch {
    return 409;
  }
}

export function registerPluginSource(app: Hono, state: ServerState): void {
  app.post("/sessions/:id/plugins/local-source", async (c) => {
    const active = authorizeSource(state, c.req.header("x-luna-source-secret"));
    if (!active) return c.json({ error: "forbidden" }, 403);
    const source: unknown = await c.req.json().catch(() => null);
    if (!validSource(source)) return c.json({ error: "invalid_source" }, 400);
    const sessionId = c.req.param("id");
    const session = state.log.info(sessionId);
    if (!session || !isChatSession(session) || state.runtimes.deleting.has(sessionId))
      return c.json({ error: "not_found" }, 404);
    const { workdir, created } = session;
    if (!active() || trustError(state.trustCheck, workdir))
      return c.json({ error: "forbidden" }, 403);
    const snapshot = inspect(source);
    if (typeof snapshot === "number")
      return c.json({ error: "Выберите источник заново" }, snapshot);

    const now = Date.now();
    for (const [ticket, item] of selections) if (item.expires <= now) selections.delete(ticket);
    if (selections.size >= 256) return c.json({ error: "too_many_sources" }, 429);
    const ticket = randomUUID();
    selections.set(ticket, {
      sessionId,
      source,
      snapshot,
      expires: now + TTL_MS,
      current: () => {
        if (!active() || state.runtimes.deleting.has(sessionId)) return false;
        const info = state.log.info(sessionId);
        return (
          info?.workdir === workdir &&
          info.created === created &&
          isChatSession(info) &&
          !trustError(state.trustCheck, workdir)
        );
      },
    });
    c.header("Cache-Control", "no-store");
    return c.json({ ticket });
  });
}

function unchanged(item: Selection, consumed = false): boolean {
  if ((!consumed && item.expires <= Date.now()) || !item.current()) return false;
  const actual = inspect(item.source);
  return (
    typeof actual !== "number" &&
    actual.path === item.snapshot.path &&
    actual.identity === item.snapshot.identity
  );
}

/** Гасит билет один раз. Читатель вызывает verify перед чтением и после него. */
export function consumeCheckedSource(
  sessionId: string,
  ticket: string,
): (ExpectedSource & { verify: () => void }) | undefined {
  const item = selections.get(ticket);
  if (!item || item.sessionId !== sessionId) return;
  selections.delete(ticket);
  if (!unchanged(item)) return;
  return {
    path: item.snapshot.path,
    identity: item.snapshot.identity,
    kind: item.source.kind,
    verify: () => check(unchanged(item, true), 409),
  };
}

export function consumeSource(sessionId: string, ticket: string): Source | undefined {
  const selected = consumeCheckedSource(sessionId, ticket);
  if (selected) return { path: selected.path, kind: selected.kind };
}
