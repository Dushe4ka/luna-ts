/** Версии одного чата имеют общий chatId. parentId связывает разные чаты. */
import { descendants, isConversation, type SessionInfo } from "@luna/core";
import { ChatThread } from "@luna/protocol";
import type { ServerState } from "./app.ts";
import { taskTree } from "./review.ts";
import { trustError } from "./trust.ts";

const DAY_MS = 86_400_000;
const RETENTION_MS = 30 * DAY_MS;

/** Публичная схема отсекает служебные поля журнала. */
export function sessionThread(info: SessionInfo): ChatThread | undefined {
  if (info.meta.thread === undefined) return;
  return ChatThread.safeParse(info.meta.thread).data;
}

export function expired(thread: ChatThread | undefined, now = Date.now()): boolean {
  return thread?.deletedAt !== undefined && now - thread.deletedAt >= RETENTION_MS;
}

/** updated хранится в секундах. Черновик может содержать скопированные вопросы. */
function staleEdit(info: SessionInfo, thread: ChatThread | undefined, now: number): boolean {
  return (
    info.meta.kind === "fork" &&
    !info.meta.forkStatePending &&
    thread?.editPending === true &&
    thread.editParentId !== undefined &&
    thread.chatId !== info.id &&
    thread.rootId !== info.id &&
    info.updated * 1000 < now - DAY_MS
  );
}

function busy(state: ServerState, id: string): boolean {
  const registry = state.runtimes;
  const runtime = registry.peek(id);
  return (
    registry.running(id) ||
    registry.deleting.has(id) ||
    registry.isLoading(id) ||
    registry.finishing.has(id) ||
    (runtime !== null &&
      (runtime.lock.locked ||
        runtime.building ||
        runtime.hasLiveTasks ||
        runtime.session.pendingApprovals().length > 0))
  );
}

type Change = "trash" | "restore" | "delete" | "expire" | { title: string };

function conflict(error: string, detail?: string) {
  return Response.json({ error, detail }, { status: 409 });
}

/**
 * Один снимок под блокировкой записи, включая проверку состава группы. Предел выдачи
 * desktop здесь неприменим: первая версия может быть старше всех видимых чатов.
 */
function changeGroup(
  state: ServerState,
  target: SessionInfo,
  change: Change,
  active?: ReadonlyMap<string, number>,
) {
  const { log } = state;
  const thread = sessionThread(target);
  if (target.meta.thread !== undefined && !thread) return conflict("invalid_thread");
  const chat = thread?.chatId ?? target.id;
  const root = thread?.rootId ?? target.id;
  const branch = chat !== root;
  const versions: SessionInfo[] = [];
  const branches: SessionInfo[] = [];
  const chats = log.list(target.workdir, -1).filter(isConversation);
  for (const item of chats) {
    const other = sessionThread(item);
    if ((other?.rootId ?? item.id) !== root) continue;
    if ((other?.chatId ?? item.id) === chat) versions.push(item);
    else branches.push(item);
  }
  if (change === "delete" && branch)
    return conflict("branch_trash_required", "Переместите ветку в корзину.");
  if ((change === "trash" || change === "restore" || change === "expire") && !branch)
    return Response.json({ error: "not_a_branch" }, { status: 400 });
  if (versions.some((item) => item.meta.forkStatePending || state.runtimes.deleting.has(item.id)))
    return conflict("session_busy");

  const ids = versions.map((item) => item.id);
  const moved: string[] = [];
  if (typeof change === "object") {
    if (thread?.deletedAt !== undefined)
      return Response.json({ error: "not_found" }, { status: 404 });
    for (const item of versions) {
      log.setTitle(item.id, change.title);
      if (item.meta.forkAutoTitle !== undefined) log.setMeta(item.id, { forkAutoTitle: undefined });
    }
    return { versions, ids, moved, shared: false };
  }

  const now = Date.now();
  if (change === "expire") {
    if (!versions.every((item) => expired(sessionThread(item), now)))
      return conflict("session_busy");
  } else if (versions.some((item) => expired(sessionThread(item), now))) {
    return Response.json({ error: "branch_expired" }, { status: 410 });
  }
  for (const item of versions) ids.push(...descendants(log, item.id));
  if (state.reviewing.has(target.workdir) || ids.some((id) => active?.has(id) || busy(state, id)))
    return conflict("session_busy");

  // Ветки, в том числе в корзине, могут ссылаться на общую папку «Личного».
  // У старого /fork нет thread, но есть прямая связь через parent_id.
  let shared = false;
  if (change === "delete" || change === "expire") {
    const doomed = new Set(ids);
    shared =
      branches.length > 0 ||
      chats.some(
        (item) => item.parentId !== null && doomed.has(item.parentId) && !doomed.has(item.id),
      );
    // Без последней записи taskTree пропадёт проверка доверия по исходному
    // проекту. Сохраняем связь только в той же копии с тем же slotProjectRoot.
    const tree = versions.map(taskTree).find(Boolean);
    if (tree) {
      for (const item of branches) {
        if (item.meta.slotProjectRoot !== tree.projectRoot || taskTree(item)) continue;
        log.setMeta(item.id, { taskTree: tree });
        moved.push(item.id);
      }
    }
  }
  for (const item of versions) {
    if (change === "delete" || change === "expire") {
      // Ядро само удаляет запуски и отвязывает независимые форки.
      log.delete(item.id);
    } else {
      const next = { ...(item.meta.thread as ChatThread) };
      if (change === "restore") delete next.deletedAt;
      else next.deletedAt ??= now; // повтор запроса не продлевает срок
      log.setMeta(item.id, { thread: next });
    }
  }
  return { versions, ids, moved, shared };
}

/** Все проверки и изменения журнала завершаются до первого await. */
export async function changeChat(
  state: ServerState,
  id: string,
  change: Change | "discardEdit",
  active?: ReadonlyMap<string, number>,
) {
  const result = state.log.transaction(() => {
    const info = state.log.info(id);
    if (!info || !isConversation(info) || info.meta.kind === "subagent")
      return Response.json({ error: "not_found" }, { status: 404 });
    const denied = trustError(state.trustCheck, info.workdir);
    if (denied) return denied;
    if (change !== "discardEdit") return changeGroup(state, info, change, active);

    // После ожидания другой группы вопрос уже могли принять. Перечитываем под
    // блокировкой и удаляем ровно одну запись, без обхода версий по chatId.
    if (
      !staleEdit(info, sessionThread(info), Date.now()) ||
      active?.has(id) ||
      busy(state, id) ||
      state.reviewing.has(info.workdir) ||
      state.log.children(id).length
    )
      return conflict("session_busy");
    state.log.delete(id);
    return { versions: [info], ids: [id], moved: [], shared: false };
  });
  if (result instanceof Response) return result;
  const { versions, ids } = result;
  const removed = change === "delete" || change === "expire" || change === "discardEdit";
  if (removed) state.status.blockReplay(ids);
  if (removed || change === "trash") {
    const registry = state.runtimes;
    for (const sid of ids) registry.deleting.add(sid);
    try {
      state.materialJobs.cancelSessions(ids);
      state.ocr.cancelSessions(ids);
      // Даже при ошибке закрытия одного бандла остальные версии выгружаются.
      const closed = await Promise.allSettled(ids.map((sid) => registry.drop(sid)));
      if (closed.some((item) => item.status === "rejected"))
        console.warn("luna server: could not close all deleted session runtimes");
    } finally {
      for (const sid of ids) registry.deleting.delete(sid);
    }
  }
  // EventLog.delete внутри внешней транзакции откладывает уборку файлов.
  if (change === "delete") cleanMaterials(state);
  for (const item of versions) {
    if (sessionThread(item)?.editPending) continue;
    if (removed) state.status.removed(item.id);
    else state.status.refresh(item.id);
  }
  for (const sid of result.moved) state.status.refresh(sid);
  return { shared: result.shared };
}

function cleanMaterials(state: ServerState): void {
  try {
    state.materials.sweepFiles();
  } catch {
    // Периодическая уборка MaterialJobs повторит попытку.
    console.warn("luna server: could not clean up deleted materials");
  }
}

/** Ленивая очистка. Занятые и недоверенные группы проверим при следующем запросе. */
export async function purgeBranches(
  state: ServerState,
  active?: ReadonlyMap<string, number>,
): Promise<void> {
  const checked = new Set<string>();
  let removed = false;
  const now = Date.now();
  for (const info of state.log.list(undefined, -1)) {
    const thread = sessionThread(info);
    if (!thread) continue;
    const discard = staleEdit(info, thread, now);
    if (!discard) {
      if (!expired(thread, now) || checked.has(thread.chatId)) continue;
      checked.add(thread.chatId);
    }
    const result = await changeChat(state, info.id, discard ? "discardEdit" : "expire", active);
    if (!(result instanceof Response)) removed = true;
  }
  if (removed) cleanMaterials(state);
}
