/**
 * Маршруты сессий поверх журнала событий ядра: список, создание, переименование, удаление (порт
 * `PY/luna/server/sessions.py`).
 */
import { existsSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
  type AbsPath,
  isConversation,
  isWithinReal,
  ProjectIndex,
  parseAccess,
  type SessionInfo,
  toAbsPath,
} from "@luna/core";
import type { Hono } from "hono";
import { captureReviewBase, type TaskTree } from "../review/git.ts";
import { dbPath } from "../store.ts";
import type { ServerState } from "./app.ts";
import { isAutomationScopeId } from "./automation/scope.ts";
import {
  ensurePersonal,
  insideReal,
  PersonalDirError,
  personalDir,
  personalKey,
} from "./personal.ts";
import { forNewSession } from "./profiles.ts";
import { gitError, taskTree, treeForPath } from "./review.ts";
import { changeChat, purgeBranches, sessionThread } from "./session-threads.ts";
import { sessionTitle } from "./status.ts";
import { absolute, trustError } from "./trust.ts";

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
  // Защищаем также PATCH/DELETE и неизвестные id, для которых runtime создал бы чат.
  app.use("/sessions/:id/*", async (c, next) => {
    if (isAutomationScopeId(c.req.param("id")) && c.req.path.split("/")[3] !== "automations")
      return c.json({ error: "not_found" }, 404);
    await next();
  });
  const active = new Map<string, number>();
  app.use("/stream", async (_c, next) => {
    await purgeBranches(state, active);
    await next();
  });

  /**
   * Сессии папки, новые первыми, со статусом задачи. Дочерние запуски субагентов и фоновых
   * задач и сессии, в которые ещё ничего не написали, пропускаются (как `-c` и выбор сессии
   * в CLI). `all=1` — задачи всех доверенных папок с `workdir`, включая новые worktree.
   */
  app.get("/sessions", async (c) => {
    const all = c.req.query("all") === "1";
    const workdir = c.req.query("workdir");
    let infos: SessionInfo[];
    if (all) {
      await purgeBranches(state, active);
      infos = state.status.visible();
    } else {
      const error = trustError(state.trustCheck, workdir);
      if (error !== null) return error;
      const resolved = workdir ? toAbsPath(resolve(workdir)) : undefined;
      // В корзину можно попасть только из desktop. Фильтр предшествует лимиту.
      infos = [];
      for (const info of state.log.list(resolved, -1)) {
        const thread = sessionThread(info);
        if (
          !isConversation(info) ||
          info.meta.forkStatePending ||
          thread?.editPending ||
          thread?.deletedAt !== undefined
        )
          continue;
        if (state.log.records(info.id).some((r) => r.type === "user")) infos.push(info);
        if (infos.length === 100) break;
      }
    }
    const saved = state.runtimes.store.statuses();
    const now = nowSeconds();
    const personal = personalKey(state.env);
    const materialsBy = state.runtimes.store.allMaterials();
    const sessions = infos.map((info) => {
      const tree = taskTree(info);
      const running = state.runtimes.running(info.id);
      const fields = saved.get(info.id) ?? null;
      const row = all
        ? state.status.toRow(info, fields)
        : {
            id: info.id,
            ...(tree ? { projectRoot: tree.projectRoot } : {}),
            title: sessionTitle(info),
            status: state.status.statusOf(info.id, fields),
          };
      return {
        ...row,
        created: info.created,
        updated: info.updated,
        group: sessionGroup(info.updated, now),
        relative_time: relativeTime(info.updated, now),
        running,
        ...(all && running ? { activeRunId: state.manager.get(info.id)?.runId } : {}),
        background: running && !state.manager.hasListeners(info.id),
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
    const expectedPersonalDir = body.expected_personal_dir;
    if (
      expectedPersonalDir !== undefined &&
      (!personal ||
        typeof expectedPersonalDir !== "string" ||
        !absolute(expectedPersonalDir) ||
        expectedPersonalDir.includes("\0"))
    )
      return c.json({ error: "bad_request" }, 400);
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
          const root = ensurePersonal(state.env, index, expectedPersonalDir);
          workdir = root.workdir;
          if (root.changed) state.status.publish({ event: "projects_changed" });
        } finally {
          index.close();
        }
      } catch (err) {
        if (err instanceof PersonalDirError)
          return c.json({ error: err.code }, err.code === "personal_dir_changed" ? 409 : 403);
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

  app.post("/sessions/:id/branch-trash", async (c) => {
    const body = await jsonObject(c.req.raw);
    if (typeof body?.restore !== "boolean") return c.json({ error: "bad_request" }, 400);
    const result = await changeChat(
      state,
      c.req.param("id"),
      body.restore ? "restore" : "trash",
      active,
    );
    return result instanceof Response ? result : c.json({ ok: true });
  });

  app.patch("/sessions/:id", async (c) => {
    const id = c.req.param("id");
    const body = await jsonObject(c.req.raw);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    if (!title || [...title].length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) {
      return c.json({ error: "bad_request" }, 400);
    }
    const result = await changeChat(state, id, { title });
    return result instanceof Response ? result : c.json({ ok: true });
  });

  /** Удаление исходного чата затрагивает все версии и их запуски. */
  app.delete("/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const files = c.req.query("files") ?? "keep";
    if (files !== "keep" && files !== "delete") return c.json({ error: "bad_request" }, 400);
    if (!state.log.info(sessionId)) return c.json({ deleted: false });
    const materials = state.runtimes.store.materials(sessionId);
    const result = await changeChat(state, sessionId, "delete", active);
    if (result instanceof Response) return result;
    // файлы только после удаления сессии и только внутри папки «Личного»
    let filesDeleted = false;
    if (files === "delete" && !result.shared && materials !== null && existsSync(materials)) {
      const shared = [...state.runtimes.store.allMaterials()].some(
        ([id, path]) =>
          id !== sessionId && (isWithinReal(path, materials) || isWithinReal(materials, path)),
      );
      if (!shared && insideReal(personalDir(state.env), materials)) {
        try {
          rmSync(materials, { recursive: true, force: true });
          filesDeleted = true;
        } catch {
          // папку не удалось убрать: сессия уже удалена, клиент увидит files_deleted: false
        }
      }
    }
    return c.json({
      deleted: true,
      ...(materials !== null ? { files_deleted: filesDeleted } : {}),
    });
  });

  // Остальные маршруты сессии, включая историю, материалы и повтор SSE.
  // Не даём отложенному POST открыть сессию после чтения тела запроса, если
  // её успели убрать в корзину. Для запущенного хода дальше работает busy().
  app.use("/sessions/:id/*", async (c, next) => {
    const id = c.req.param("id");
    const info = state.log.info(id);
    // Буфер завершённого хода AgentManager может пережить удаление записей.
    if (info ? sessionThread(info)?.deletedAt !== undefined : state.manager.get(id) !== null)
      return c.json({ error: "not_found" }, 404);
    active.set(id, (active.get(id) ?? 0) + 1);
    try {
      await next();
    } finally {
      const left = (active.get(id) ?? 1) - 1;
      if (left) active.set(id, left);
      else active.delete(id);
    }
  });

  app.get("/sessions/:id/events", async (c, next) => {
    if (state.status.replayBlocked(c.req.param("id"))) return c.json({ error: "not_found" }, 404);
    await next();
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
}
