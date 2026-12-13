import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { AbsPath, EventLog, SessionInfo } from "@luna/core";
import { ReviewAction, ReviewQuery } from "@luna/protocol";
import type { Hono } from "hono";
import { userOffline } from "../config/config.ts";
import type { ReviewBase, TaskTree } from "../review/git.ts";
import type { ServerState } from "./app.ts";
import { type TrustCheck, trustError } from "./trust.ts";

/** Только метаданные сервера, привязанные к реальному пути этой сессии. */
export function taskTree(info: SessionInfo | null): TaskTree | undefined {
  if (!info) return undefined;
  const tree = info.meta.taskTree as TaskTree | undefined;
  return tree?.workdir === info.workdir && typeof tree.projectRoot === "string" ? tree : undefined;
}

/** Проверка ветки распространяется и на другие сессии в той же рабочей копии. */
export function treeForPath(log: EventLog, path: AbsPath): TaskTree | undefined {
  return log.list(path, -1).map(taskTree).find(Boolean);
}

/** Храним связь в журнале, а решение о доверии каждый раз запрашиваем у исходного проекта. */
export function withTaskTrust(check: TrustCheck | null, log: EventLog): TrustCheck | null {
  if (!check) return null;
  return Object.assign(
    (path: string) => {
      try {
        // Сначала ищем сохранённый путь без раскрытия симлинков. Иначе подмена
        // worktree теряет связь с проектом ещё до проверки доверия.
        const key = resolve(path) as AbsPath;
        const tree = treeForPath(log, key);
        if (!tree) return check(path);
        return realpathSync.native(key) === key && check(tree.projectRoot);
      } catch {
        return false;
      }
    },
    { close: () => check.close?.() },
  );
}

const errors = new Map<string, number>([
  ["review_base_missing", 409],
  ["review_diverged", 409],
  ["invalid_commit", 400],
  ["not_git", 400],
  ["offline_pr", 403],
  ["git_failed", 500],
  ["review_changed", 409],
  ["staged_conflict", 409],
  ["session_busy", 409],
  ["gh_unavailable", 503],
  ["pr_failed_after_push", 502],
  ["no_changes", 409],
  ["unsafe_branch", 409],
  ["worktree_failed", 500],
]);

export function gitError(err: unknown, fallback = "git_failed"): Response {
  const error = err instanceof Error && errors.has(err.message) ? err.message : fallback;
  return Response.json({ error }, { status: errors.get(error) ?? 500 });
}

export function reviewRoutes(app: Hono, state: ServerState): void {
  app.on(["GET", "POST"], "/sessions/:id/review", async (c) => {
    const post = c.req.method === "POST";
    const params = new URL(c.req.url).searchParams;
    let query: ReviewQuery | undefined;
    if (params.size) {
      const values = Object.fromEntries(params);
      const parsed = ReviewQuery.safeParse({
        ...values,
        ...(values.offset !== undefined && /^\d+$/.test(values.offset)
          ? { offset: Number(values.offset) }
          : {}),
      });
      if (post || params.size !== Object.keys(values).length || !parsed.success)
        return c.json({ error: "bad_request" }, 400);
      query = parsed.data;
    }
    const input = post ? ReviewAction.safeParse(await c.req.raw.json().catch(() => null)) : null;
    if (input && !input.success) return c.json({ error: "bad_request" }, 400);
    const id = c.req.param("id");
    const info = state.log.info(id);
    if (!info) return c.json({ error: "not_found" }, 404);
    const { workdir } = info;
    const denied = trustError(state.trustCheck, workdir);
    if (denied) return denied;
    const tree = taskTree(info) ?? treeForPath(state.log, workdir);
    const registry = state.runtimes;
    if (input) {
      if (input.data.action === "pr" && userOffline(state.env))
        return c.json({ error: "offline_pr" }, 403);
      // Проверка и захват без await: две сессии могут писать в один индекс Git.
      if (
        state.reviewing.has(workdir) ||
        registry.deleting.has(id) ||
        registry.isLoading(id) ||
        registry.running(id) ||
        registry
          .all()
          .some(
            (r) =>
              r.workdir === workdir &&
              (registry.running(r.id) ||
                registry.finishing.has(r.id) ||
                r.lock.locked ||
                r.hasLiveTasks),
          )
      ) {
        return c.json({ error: "session_busy" }, 409);
      }
      state.reviewing.set(workdir, tree?.projectRoot ?? workdir);
    }
    try {
      const git = state.reviewGit;
      const review = input
        ? await git.performReview(workdir, state.env, input.data, tree)
        : await git.readReview(
            workdir,
            state.env,
            tree,
            query,
            info.meta.reviewBase as ReviewBase | undefined,
          );
      return c.json(review.canPr && userOffline(state.env) ? { ...review, canPr: false } : review);
    } catch (err) {
      return gitError(err);
    } finally {
      if (input) state.reviewing.delete(workdir);
    }
  });
}
