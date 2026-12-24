import type { SessionStatusRow } from "@luna/client";
import type { TaskFilter } from "../state/projects.ts";
import { chatId } from "../state/threads.ts";

export const RETENTION_MS = 30 * 86_400_000;

export function isBranch(task: SessionStatusRow): boolean {
  return task.thread !== undefined && task.thread.chatId !== task.thread.rootId;
}

function active(task: SessionStatusRow): boolean {
  return task.status === "running" || task.status === "queued";
}

function matches(task: SessionStatusRow, filter: TaskFilter): boolean {
  if (filter === "active") return active(task);
  return filter === "all" || task.status === "waiting";
}

interface Group {
  root: SessionStatusRow;
  branches: SessionStatusRow[];
}

/** Порядок групп — по первой видимой строке в потоке (свежие сверху). */
export function taskTree(tasks: readonly SessionStatusRow[], filter: TaskFilter, now: number) {
  const live: SessionStatusRow[] = [];
  const deleted: SessionStatusRow[] = [];
  const roots = new Map<string, SessionStatusRow>();
  for (const task of tasks) {
    const deletedAt = task.thread?.deletedAt;
    if (deletedAt !== undefined) {
      if (isBranch(task) && deletedAt + RETENTION_MS > now) deleted.push(task);
      continue;
    }
    live.push(task);
    if (!isBranch(task)) roots.set(chatId(task), task);
  }
  deleted.sort((a, b) => (b.thread?.deletedAt ?? 0) - (a.thread?.deletedAt ?? 0));

  const groups = new Map<string, Group>();
  for (const task of live) {
    if (!matches(task, filter)) continue;
    // parentId может указывать на старую версию или удалённую ветку.
    // Если исходного чата нет в снимке, ветка всё равно доступна.
    const root = roots.get(task.thread?.rootId ?? task.id) ?? task;
    let group = groups.get(root.id);
    if (!group) {
      group = { root, branches: [] };
      groups.set(root.id, group);
    }
    if (root !== task) group.branches.push(task);
  }
  return {
    live,
    deleted,
    groups: [...groups.values()],
    active: live.filter(active).length,
    waiting: live.filter((task) => task.status === "waiting").length,
  };
}
