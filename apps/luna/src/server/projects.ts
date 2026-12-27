/**
 * Проекты десктоп-клиента: список доверенных папок со счётчиками задач, добавление (с
 * доверием, о котором клиент уже спросил пользователя) и удаление из списка.
 */
import { existsSync, lstatSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { type AbsPath, ProjectIndex, toAbsPath } from "@luna/core";
import type { ProjectRow } from "@luna/protocol";
import type { Hono } from "hono";
import { setStoredProjectAccess } from "../config/config.ts";
import { dbPath } from "../store.ts";
import type { ServerState } from "./app.ts";
import { personalKey, restorePersonal } from "./personal.ts";
import { taskTree } from "./review.ts";
import { absolute } from "./trust.ts";

const BUSY = new Set(["running", "queued", "waiting"]);

/** Путь как ключ сравнения: реальный путь, как у `ProjectIndex` и журнала. */
const norm = (path: string): string => toAbsPath(resolve(path));

/** Это существующая папка. */
function isDirectory(path: string, followLinks = true): boolean {
  try {
    return existsSync(path) && (followLinks ? statSync(path) : lstatSync(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Короткоживущее соединение на запись: сервер не держит его, как CLI в `trust`. */
function withIndex<T>(state: ServerState, fn: (index: ProjectIndex) => T): T {
  const index = new ProjectIndex(dbPath(state.env));
  try {
    return fn(index);
  } finally {
    index.close();
  }
}

/** Строка проекта `path` со счётчиками из снимка статусов. */
function rowOf(
  state: ServerState,
  path: string,
  snapshot = state.status.snapshot(),
  personalPath = personalKey(state.env),
): ProjectRow {
  const counts = { running: 0, queued: 0, waiting: 0, done: 0, error: 0 };
  for (const session of snapshot) {
    if (norm(session.projectRoot ?? session.workdir) !== path) continue;
    if (session.status !== "idle") counts[session.status] += 1;
  }
  const personal = path === personalPath;
  return {
    workdir: path,
    // `basename` понимает и `\`, и `/` (Windows), кириллица остаётся как есть
    name: personal ? "Личное" : basename(path) || path,
    kind: personal ? "personal" : "project",
    exists: isDirectory(path, !personal),
    counts,
  };
}

/** Идёт ли в папке работа: сессия в статусе running/queued/waiting или занятый runtime. */
function folderBusy(state: ServerState, path: string): boolean {
  if ([...state.reviewing.values()].includes(path)) return true;
  if (
    state.status
      .snapshot()
      .some((s) => norm(s.projectRoot ?? s.workdir) === path && BUSY.has(s.status))
  ) {
    return true;
  }
  return state.runtimes
    .all()
    .some(
      (r) =>
        (norm(r.workdir) === path || taskTree(state.log.info(r.id))?.projectRoot === path) &&
        (state.runtimes.running(r.id) || r.lock.locked || r.hasLiveTasks),
    );
}

/** `GET/POST/DELETE /projects`. */
export function projectRoutes(app: Hono, state: ServerState): void {
  app.get("/projects", (c) => {
    const snapshot = state.status.snapshot();
    const trusted = withIndex(state, (index) => index.list()).filter((p) => p.trusted);
    const personal = personalKey(state.env);
    const known = trusted.find((p) => p.path === personal);
    if (known && state.trustCheck?.(known.path) !== false) restorePersonal(state.env, known.path);
    const rows = trusted.map((p) => rowOf(state, p.path, snapshot, personal));
    // «Личное» — первым и только когда его папка уже доверена (с первой личной беседы)
    rows.sort((a, b) => Number(b.kind === "personal") - Number(a.kind === "personal"));
    return c.json({ projects: rows });
  });

  app.post("/projects", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const workdir = body?.workdir;
    if (typeof workdir !== "string" || !workdir || !absolute(workdir) || body?.trust !== true) {
      return c.json({ error: "bad_request" }, 400);
    }
    if (!isDirectory(workdir)) return c.json({ error: "not_a_directory" }, 400);
    const path = norm(workdir);
    try {
      withIndex(state, (index) => index.trust(path as AbsPath));
    } catch (err) {
      return c.json({ error: "trust_failed", detail: String(err) }, 500);
    }
    state.status.publish({ event: "projects_changed" });
    return c.json(rowOf(state, path));
  });

  app.delete("/projects", (c) => {
    const workdir = c.req.query("workdir");
    if (!workdir || !absolute(workdir)) return c.json({ error: "bad_request" }, 400);
    // GET and POST return the stored project ID. Following a link here could remove
    // a different trusted project on retry after the original was already forgotten.
    const requested = resolve(workdir);
    const rows = withIndex(state, (index) => index.list());
    let entry = rows.find((p) => p.path === requested);
    if (!entry) {
      // macOS aliases /var and /tmp. Resolve the parent only, never the final link.
      try {
        const key = resolve(norm(dirname(requested)), basename(requested));
        entry = rows.find((p) => p.path === key);
      } catch {
        return c.json({ error: "not_found" }, 404);
      }
    }
    if (!entry?.trusted) return c.json({ error: "not_found" }, 404);
    const path = entry.path;
    if (folderBusy(state, path)) return c.json({ error: "session_busy" }, 409);
    try {
      // full папки уходит вместе с ней: иначе повторное добавление молча вернуло бы full
      state.channels.forgetProject(path);
      setStoredProjectAccess(path, null, state.env);
      withIndex(state, (index) => index.untrustStored(path));
    } catch (err) {
      return c.json({ error: "trust_failed", detail: String(err) }, 500);
    }
    state.status.publish({ event: "projects_changed" });
    return c.json({ removed: true });
  });
}
