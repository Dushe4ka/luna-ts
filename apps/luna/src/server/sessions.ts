/**
 * Маршруты сессий поверх журнала событий ядра: список, создание, переименование, удаление (порт
 * `PY/luna/server/sessions.py`).
 */
import { existsSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
  type AbsPath,
  conversations,
  descendants,
  isConversation,
  ProjectIndex,
  parseAccess,
  type SessionInfo,
  toAbsPath,
} from "@luna/core";
import type { Hono } from "hono";
import { captureReviewBase, type TaskTree } from "../review/git.ts";
import { dbPath } from "../store.ts";
import type { ServerState } from "./app.ts";
import { ensurePersonal, insideReal, personalDir, personalKey } from "./personal.ts";
import { forNewSession } from "./profiles.ts";
import { gitError, taskTree, treeForPath } from "./review.ts";
import type { RuntimeRegistry } from "./runtime.ts";
import { INTERRUPTED, sessionTitle } from "./status.ts";
import { trustError } from "./trust.ts";

const MONTHS = [
  "янв",
  "фев",
  "мар",
  "апр",
  "май",
  "июн",
  "июл",
  "авг",
  "сен",
  "окт",
  "ноя",
  "дек",
] as const;
const WEEKDAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"] as const;

export type SessionGroup = "today" | "yesterday" | "week" | "older";

const nowSeconds = () => Date.now() / 1000;

/** Номер локального календарного дня (Python `date.fromtimestamp(ts).toordinal()`). */
function localDay(ts: number): number {
  const d = new Date(ts * 1000);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * Группа по локальному календарному дню: today / yesterday / week / older. Календарные
 * дни, а не окна по 24 часа: вчерашние 23:59 — «yesterday», даже две минуты назад. Время из
 * будущего (сбитые часы) — «today».
 */
export function sessionGroup(updated: number, now: number = nowSeconds()): SessionGroup {
  const days = localDay(now) - localDay(updated);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return "week";
  return "older";
}

/**
 * Короткая метка под группу сессии: "11м"/"3ч" сегодня, "14:02" вчера, "вт" на этой
 * неделе, "25 сен" раньше. Месяцы — из своей таблицы, не из локали процесса.
 */
export function relativeTime(updated: number, now: number = nowSeconds()): string {
  const group = sessionGroup(updated, now);
  const when = new Date(updated * 1000);
  switch (group) {
    case "today": {
      const delta = Math.max(0, now - updated);
      if (delta < 60) return "сейчас";
      if (delta < 3600) return `${Math.floor(delta / 60)}м`;
      return `${Math.floor(delta / 3600)}ч`;
    }
    case "yesterday":
      return `${pad2(when.getHours())}:${pad2(when.getMinutes())}`;
    case "week":
      // Python `weekday()`: понедельник — 0
      return WEEKDAYS[(when.getDay() + 6) % 7] as string;
    case "older":
      return `${when.getDate()} ${MONTHS[when.getMonth()]}`;
  }
}

/**
 * Идёт ли `sessionId`, удаляется или создаётся ли его runtime, есть ли у него живые фоновые
 * задачи.
 */
function busy(registry: RuntimeRegistry, sessionId: string): boolean {
  if (
    registry.running(sessionId) ||
    registry.deleting.has(sessionId) ||
    registry.isLoading(sessionId)
  ) {
    return true;
  }
  const runtime = registry.peek(sessionId);
  return runtime !== null && (runtime.lock.locked || runtime.hasLiveTasks);
}

/** Тело запроса как JSON-объект или `null`. */
export async function jsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Необязательное имя из тела: `null` — не задано, `undefined` — не той формы. */
function optionalName(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Путь как ключ сравнения папок. */
const norm = (path: string): string => toAbsPath(resolve(path));

/** Поля папки материалов беседы «Личного» для строки списка. */
function materialsFields(path: string | undefined): {
  materials: string | null;
  materials_exists: boolean;
} {
  return { materials: path ?? null, materials_exists: path !== undefined && existsSync(path) };
}

/** `GET/POST /sessions`, `PATCH/DELETE /sessions/{id}`. */
export function sessionRoutes(app: Hono, state: ServerState): void {
  /**
   * Сессии папки, новые первыми, со статусом задачи. Дочерние запуски субагентов и фоновых
   * задач и сессии, в которые ещё ничего не написали, пропускаются (как `-c` и выбор сессии
   * в CLI). `all=1` — задачи всех доверенных папок с `workdir`, включая новые worktree.
   */
  app.get("/sessions", (c) => {
    const all = c.req.query("all") === "1";
    const workdir = c.req.query("workdir");
    let infos: SessionInfo[];
    if (all) {
      infos = state.status.visible();
    } else {
      const error = trustError(state.trustCheck, workdir);
      if (error !== null) return error;
      const resolved = workdir ? toAbsPath(resolve(workdir)) : undefined;
      infos = conversations(state.log, resolved);
    }
    const saved = state.runtimes.store.statuses();
    const now = nowSeconds();
    const personal = personalKey(state.env);
    const materialsBy = state.runtimes.store.allMaterials();
    const sessions = infos.map((info) => {
      const tree = taskTree(info);
      const running = state.runtimes.running(info.id);
      const fields = saved.get(info.id) ?? null;
      const status = state.status.statusOf(info.id, fields);
      return {
        id: info.id,
        ...(all ? { workdir: info.workdir } : {}),
        ...(tree ? { projectRoot: tree.projectRoot } : {}),
        title: sessionTitle(info),
        created: info.created,
        updated: info.updated,
        group: sessionGroup(info.updated, now),
        relative_time: relativeTime(info.updated, now),
        running,
        background: running && !state.manager.hasListeners(info.id),
        status,
        ...(all && status === "idle" && fields?.error === INTERRUPTED ? { interrupted: true } : {}),
        ...(all && status === "error"
          ? { error: fields?.error || state.manager.get(info.id)?.error || "" }
          : {}),
        // действующий уровень: сессии, иначе папки из конфига
        ...(all ? { access: fields?.access ?? state.status.accessOf(info.workdir) } : {}),
        ...(norm(info.workdir) === personal ? materialsFields(materialsBy.get(info.id)) : {}),
      };
    });
    return c.json({ sessions });
  });

  /**
   * Пустая сессия в папке. Необязательные `provider`, `model` (непустые строки), `access`
   * (`ask` / `edits` / `auto` / `full`) и старое `yolo` (bool, `true` = `auto`; `access`
   * главнее) — настройки новой сессии от клиента (`luna run --provider/--model/--access`):
   * они закрепляются в состоянии сессии, как `/model` и `/access`. `full` требует
   * `confirm_full: true` (клиент спросил человека), иначе `400 confirm_full_required`.
   */
  app.post("/sessions", async (c) => {
    const body = await jsonObject(c.req.raw);
    if (body === null) return c.json({ error: "bad_request" }, 400);
    const personal = body.personal === true;
    const isolated = body.isolated === true;
    if (
      (body.isolated !== undefined && typeof body.isolated !== "boolean") ||
      (isolated && (personal || typeof body.workdir !== "string" || !body.workdir))
    ) {
      return c.json({ error: "bad_request" }, 400);
    }
    if (body.personal !== undefined && typeof body.personal !== "boolean") {
      return c.json({ error: "bad_request" }, 400);
    }
    // «Личное»: `workdir` из тела игнорируется, папка берётся из настроек сервера
    if (!personal) {
      const error = trustError(state.trustCheck, body.workdir);
      if (error !== null) return error;
    }
    const provider = optionalName(body.provider);
    const model = optionalName(body.model);
    const yolo = body.yolo ?? false;
    const confirmFull = body.confirm_full ?? false;
    const access =
      body.access === undefined || body.access === null ? null : parseAccess(body.access);
    if (
      provider === undefined ||
      model === undefined ||
      typeof yolo !== "boolean" ||
      typeof confirmFull !== "boolean" ||
      (access === null && body.access !== undefined && body.access !== null)
    ) {
      return c.json({ error: "bad_request" }, 400);
    }
    if (access === "full" && !confirmFull) {
      return c.json({ error: "confirm_full_required" }, 400);
    }
    let workdir: AbsPath;
    if (personal) {
      try {
        const index = new ProjectIndex(dbPath(state.env));
        try {
          const root = ensurePersonal(state.env, index);
          workdir = root.workdir;
          if (root.changed) state.status.publish({ event: "projects_changed" });
        } finally {
          index.close();
        }
      } catch (err) {
        return c.json({ error: "personal_failed", detail: String(err) }, 500);
      }
    } else {
      const raw = typeof body.workdir === "string" && body.workdir ? body.workdir : ".";
      workdir = toAbsPath(resolve(raw));
    }
    let tree: TaskTree | undefined = personal ? undefined : treeForPath(state.log, workdir);
    if (
      body.profile !== undefined &&
      (provider !== null || model !== null || access !== null || yolo)
    )
      return c.json({ error: "profile_invalid" }, 400);
    const leadProfile =
      body.profile === undefined
        ? undefined
        : forNewSession(
            state.env,
            workdir,
            personal || workdir === personalKey(state.env) ? null : (tree?.projectRoot ?? workdir),
            body.profile,
          );
    if (leadProfile instanceof Response) return leadProfile;
    if (isolated) {
      if (tree) return gitError(new Error("unsafe_branch"));
      try {
        const git = state.reviewGit;
        tree = await git.createTaskTree(workdir, state.env);
        const denied = trustError(state.trustCheck, tree.projectRoot);
        if (denied) return denied;
        if (tree.projectRoot !== workdir || realpathSync.native(tree.workdir) !== tree.workdir) {
          return c.json({ error: "worktree_failed" }, 500);
        }
        workdir = tree.workdir as AbsPath;
      } catch (err) {
        return gitError(err, "worktree_failed");
      }
    }
    const reviewBase =
      isolated && tree
        ? { head: tree.base, branch: tree.branch, initialDirty: false }
        : await captureReviewBase(workdir, state.env).catch(() => undefined);
    if (!isolated) {
      const denied = trustError(state.trustCheck, workdir);
      if (denied) return denied;
    }
    const id = state.log.create(workdir, {
      meta: {
        ...(leadProfile ? { leadProfile } : {}),
        ...(tree ? { taskTree: tree } : {}),
        ...(reviewBase ? { reviewBase } : {}),
      },
    });
    state.runtimes.configure(id, workdir, {
      provider,
      model,
      access: access ?? (yolo ? "auto" : null),
    });
    if (tree) {
      state.status.refresh(id, true);
      return c.json({ id, workdir, projectRoot: tree.projectRoot });
    }
    return c.json(personal ? { id, workdir } : { id });
  });

  // Новые пустые чаты ещё не отображаются в /sessions?all=1.
  // Доверие проверяем по журналу даже для задач вне видимой истории.
  app.get("/sessions/:id/preview-root", (c) => {
    const info = state.log.info(c.req.param("id"));
    if (
      !info ||
      !isConversation(info) ||
      state.runtimes.deleting.has(info.id) ||
      norm(info.workdir) === personalKey(state.env)
    )
      return c.json({ error: "not_found" }, 404);
    const denied = trustError(state.trustCheck, info.workdir);
    if (denied) return denied;
    return c.json({ workdir: info.workdir });
  });

  app.patch("/sessions/:id", async (c) => {
    const id = c.req.param("id");
    const body = await jsonObject(c.req.raw);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    if (!title || [...title].length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) {
      return c.json({ error: "bad_request" }, 400);
    }
    const info = state.log.info(id);
    if (!info) return c.json({ error: "not_found" }, 404);
    const denied = trustError(state.trustCheck, info.workdir);
    if (denied) return denied;
    if (state.runtimes.deleting.has(id)) return c.json({ error: "session_busy" }, 409);
    state.log.setTitle(id, title);
    state.status.refresh(id);
    return c.json({ ok: true });
  });

  /**
   * Удалить сессию с её запусками субагентов и фоновых задач. Отказ, пока сессия или такой
   * потомок идёт или держит фоновые задачи (удаление каскадное, живой потомок потерял бы
   * журнал). Пока они удаляются, runtime для них не создаётся, и ход в сессии, чей журнал
   * сейчас исчезнет, не начнётся.
   */
  app.delete("/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const session = state.log.info(sessionId);
    if (session) {
      const error = trustError(state.trustCheck, session.workdir);
      if (error !== null) return error;
    }
    const files = c.req.query("files") ?? "keep";
    if (files !== "keep" && files !== "delete") return c.json({ error: "bad_request" }, 400);
    const materials = state.runtimes.store.materials(sessionId);
    const registry = state.runtimes;
    const ids = [sessionId, ...descendants(state.log, sessionId)];
    if (
      (session && state.reviewing.has(session.workdir)) ||
      ids.some((sid) => busy(registry, sid))
    ) {
      return c.json({ error: "session_busy" }, 409);
    }
    for (const sid of ids) registry.deleting.add(sid);
    let deleted: boolean;
    try {
      for (const sid of ids) await registry.drop(sid);
      deleted = state.log.delete(sessionId);
    } finally {
      for (const sid of ids) registry.deleting.delete(sid);
    }
    if (deleted) {
      state.materialJobs.cancelSessions(ids);
      state.status.removed(sessionId);
    }
    // файлы только после удаления сессии и только внутри папки «Личного»
    let filesDeleted = false;
    if (deleted && files === "delete" && materials !== null && existsSync(materials)) {
      if (insideReal(personalDir(state.env), materials)) {
        try {
          rmSync(materials, { recursive: true, force: true });
          filesDeleted = true;
        } catch {
          // папку не удалось убрать: сессия уже удалена, клиент увидит files_deleted: false
        }
      }
    }
    return c.json({ deleted, ...(materials !== null ? { files_deleted: filesDeleted } : {}) });
  });
}
