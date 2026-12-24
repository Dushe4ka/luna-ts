/** Разветвление и редактирование чата по видимому ходу без запуска агента. */
import {
  type EventRecord,
  MaterialStoreError,
  makeTitle,
  type SessionInfo,
  toAbsPath,
} from "@luna/core";
import {
  type ChatThread,
  type ConversationFork,
  type Material,
  MaterialReading,
} from "@luna/protocol";
import type { Hono } from "hono";
import { LunaConfigError } from "../config/credentials.ts";
import { readBinding } from "../profiles/binding.ts";
import type { ServerState } from "./app.ts";
import { isChatSession, runtimeFor } from "./runtime.ts";
import { sessionThread } from "./session-threads.ts";
import { jsonObject } from "./sessions.ts";
import { attachmentReadGuard } from "./sources.ts";
import { absolute, trustError } from "./trust.ts";
import { historyEntries } from "./turns.ts";

type Mode = "branch" | "edit";

function lineage(info: SessionInfo): ChatThread | null {
  if (info.meta.thread === undefined) return { rootId: info.id, chatId: info.id };
  const thread = sessionThread(info);
  return thread && thread.deletedAt === undefined && !thread.editPending ? thread : null;
}

/** Компакция сокращает контекст модели, но не историю, которую видит пользователь. */
function forkPoint(records: EventRecord[], turnId: string, mode: Mode) {
  const starts = records.filter((r) => r.type === "turn_started" && r.payload.turn_id === turnId);
  const start = starts[0];
  if (!start || starts.length !== 1) return null;
  // Не ищем окончание за началом следующего хода даже в повреждённом журнале.
  const end = records.find(
    ({ seq, type }) =>
      seq > start.seq &&
      (type === "turn_started" ||
        type === "turn_done" ||
        type === "turn_error" ||
        type === "cancelled"),
  );
  if (mode === "branch" && (end?.type !== "turn_done" || end.payload.turn_id !== turnId))
    return null;

  // Учитываем и более поздние /undo и /redo, не разбирая будущие сообщения.
  const messages = historyEntries(
    records.filter(
      ({ type, seq }) =>
        type === "rewound" ||
        type === "restored" ||
        ((type === "turn_started" || type === "user") && (!end || seq < end.seq)),
    ),
    true,
  ).filter((item) => item.role === "user");
  const editIndex = messages.findIndex((item) => item.turnId === turnId);
  const selected = messages[editIndex];
  if (!selected) return null;
  const first = messages[0];
  const question = first?.content.trim() || first?.materials?.[0]?.displayName || "";
  return {
    atSeq: mode === "branch" && end ? end.seq : start.seq - 1,
    editIndex,
    first: makeTitle(question.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")),
    drafts: mode === "edit" ? (selected.materials ?? []) : [],
  };
}

function hasInput(record: EventRecord): boolean {
  const { materials, sources } = record.payload;
  return (
    (Array.isArray(materials) && materials.length > 0) ||
    (Array.isArray(sources) && sources.some((s) => s?.ref?.origin?.kind === "material"))
  );
}

function copyDrafts(state: ServerState, id: string, childId: string, drafts: Material[]) {
  const ids = drafts.map((card) => {
    if (card.sessionId !== id || card.kind !== "input" || card.status !== "ready")
      throw new MaterialStoreError(409, "material_not_ready");
    return card.id;
  });
  return state.materials.copyDraftsForEdit(id, childId, ids).map((item, index) => {
    const reading = MaterialReading.safeParse(drafts[index]?.reading).data;
    return reading ? { ...item, reading } : item;
  });
}

const busy = () => Response.json({ error: "session_busy" }, { status: 409 });

/** POST /sessions/:id/fork. Клиент передаёт только ID хода, границу задаёт журнал. */
export function registerForks(app: Hono, state: ServerState): void {
  app.post("/sessions/:id/fork", async (c) => {
    const body = await jsonObject(c.req.raw);
    if (!body) return c.json({ error: "bad_request" }, 400);
    const { workdir, turnId, mode } = body;
    const title = typeof body.title === "string" ? body.title.trim() : undefined;
    if (
      typeof turnId !== "string" ||
      !turnId.trim() ||
      (mode !== "branch" && mode !== "edit") ||
      (body.title !== undefined &&
        (!title || [...title].length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)))
    )
      return c.json({ error: "bad_request" }, 400);
    const denied = trustError(state.trustCheck, workdir);
    if (denied) return denied;
    if (typeof workdir !== "string" || !absolute(workdir) || workdir.includes("\0"))
      return c.json({ error: "bad_request" }, 400);

    const id = c.req.param("id");
    const { log, runtimes } = state;
    // runtimeFor сам создаёт отсутствующий ID. Для форка нужен существующий чат.
    const info = log.info(id);
    if (!info || !isChatSession(info) || !lineage(info)) return c.json({ error: "not_found" }, 404);
    if (info.workdir !== toAbsPath(workdir)) return c.json({ error: "workdir_mismatch" }, 400);
    const forbidden = trustError(state.trustCheck, info.workdir);
    if (forbidden) return forbidden;
    if (runtimes.isLoading(id) || runtimes.deleting.has(id) || info.meta.forkStatePending)
      return busy();
    let expectedProfile: string | null;
    try {
      expectedProfile = readBinding(info.meta)?.reviewId ?? null;
    } catch {
      return c.json({ error: "profile_blocked" }, 409);
    }
    const runtime = await runtimeFor(runtimes, id, workdir);
    if (runtime instanceof Response) return runtime;
    const unavailable = () =>
      runtimes.peek(id) !== runtime ||
      runtimes.deleting.has(id) ||
      runtimes.running(id) ||
      runtimes.finishing.has(id) ||
      state.reviewing.has(runtime.workdir) ||
      runtime.building ||
      runtime.hasLiveTasks ||
      runtime.session.pendingApprovals().length > 0;
    if (runtime.lock.locked || unavailable()) return busy();
    return runtime.lock.run(async () => {
      if (unavailable()) return busy();
      const records = runtime.session.records();
      const point = forkPoint(records, turnId, mode);
      if (!point) return c.json({ error: "turn_not_found" }, 404);
      const { atSeq, drafts, editIndex, first } = point;
      const hasInputs = drafts.length > 0 || records.some((r) => r.seq <= atSeq && hasInput(r));
      if (hasInputs) {
        const allowed = await attachmentReadGuard(state, id);
        if (!allowed?.()) return c.json({ error: "denied" }, 403);
        // Черновики могут попасть в следующий запрос к модели. Проверяем
        // исходные байты так же, как при выдаче вложения клиенту.
        for (const card of drafts) {
          if (!state.materials.isAcceptedInput(id, card.id))
            return c.json({ error: "material_not_ready" }, 409);
          const content = state.materials.content(id, card.id);
          const valid = await state.materialJobs.reader
            .verify(content, c.req.raw.signal)
            .catch(() => false);
          if (!valid) return c.json({ error: "material_not_ready" }, 409);
        }
        if (drafts.length && !allowed()) return c.json({ error: "denied" }, 403);
      }
      if (unavailable()) return busy();
      const parent = log.info(id);
      const base = parent && lineage(parent);
      if (!parent || !base || !isChatSession(parent) || parent.workdir !== runtime.workdir)
        return c.json({ error: "not_found" }, 404);
      const revoked = trustError(state.trustCheck, parent.workdir);
      if (revoked) return revoked;
      const name = title ?? (mode === "branch" ? first : parent.title);
      const threadFor = (childId: string): ChatThread =>
        mode === "branch"
          ? { rootId: base.rootId, chatId: childId, parentId: id, forkTurnId: turnId }
          : { ...base, editParentId: id, editTurnId: turnId, editIndex, editPending: true };
      let materials: Material[] = [];
      try {
        if ((runtime.binding()?.reviewId ?? null) !== expectedProfile)
          return c.json({ error: "profile_conflict" }, 409);
        const child = await runtime.fork(atSeq, (session) => {
          const saved = log.info(session.id);
          if (!saved || (readBinding(saved.meta)?.reviewId ?? null) !== expectedProfile)
            throw new LunaConfigError("Изменился профиль чата.");
          log.setMeta(session.id, {
            thread: threadFor(session.id),
            ...(mode === "branch" && !title ? { forkAutoTitle: name } : {}),
          });
          if (name !== parent.title) log.setTitle(session.id, name);
          if (drafts.length) materials = copyDrafts(state, id, session.id, drafts);
        });
        state.status.refresh(child.id, true);
        return c.json({
          id: child.id,
          expectedProfile,
          thread: threadFor(child.id),
          ...(name ? { title: name } : {}),
          ...(materials.length ? { materials } : {}),
        } satisfies ConversationFork);
      } catch (err) {
        if (err instanceof MaterialStoreError) return c.json({ error: err.code }, err.status);
        if (err instanceof LunaConfigError) return c.json({ error: "profile_blocked" }, 409);
        return c.json({ error: "fork_failed" }, 500);
      }
    });
  });
}
