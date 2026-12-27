import { randomUUID } from "node:crypto";
import type { EventRecord, SessionInfo } from "@luna/core";
import type { ServerState } from "../server/app.ts";
import type { SessionRuntime } from "../server/runtime.ts";
import { sessionThread } from "../server/session-threads.ts";
import { attachmentReadGuard } from "../server/sources.ts";
import { historyEntries } from "../server/turns.ts";
import { sensitiveText } from "./attachment.ts";
import type { ChannelContext } from "./context.ts";
import { safeReply } from "./files.ts";
import type { Button } from "./menu.ts";

/** Передать шлюзу ровно один новый вопрос, без повторного разбора как команды. */
export type SubmitEdit = (sessionId: string, text: string, materialIds: string[]) => boolean;

type Proposal = {
  stamp: string;
  turnId: string;
  text: string;
  expires: number;
  allowed: () => boolean;
};

const pending = new WeakMap<ServerState, Map<string, Proposal>>();
const stale = "Сообщение или права изменились. Повторите /edit.";
const desktop = "Откройте это сообщение для правки в Luna на компьютере.";

export function hasInputs(records: EventRecord[], at: number) {
  return records.some(
    ({ seq, payload: { materials, sources } }) =>
      seq <= at &&
      ((Array.isArray(materials) && materials.length > 0) ||
        (Array.isArray(sources) && sources.some((s) => s?.ref?.origin?.kind === "material"))),
  );
}

// Номер считается от последнего завершённого диалога, с учётом /undo и /redo.
export function question(ctx: ChannelContext, arg: string) {
  const match = /^#([1-9]\d{0,5})(?:\s+|$)/.exec(arg);
  if (!match && /^#\d/.test(arg)) return;
  const number = Number(match?.[1] ?? 1);
  let index = 0;
  for (const { turnId, body, result } of ctx.state.log.dialoguePairs(ctx.sessionId)) {
    if (!turnId || !body.trim() || !result.trim() || ++index !== number) continue;
    return { turnId, number, text: arg.slice(match?.[0].length ?? 0).trim() };
  }
}

function stamp(ctx: ChannelContext, rt: SessionRuntime, seq: number) {
  const grant = ctx.routes.selected(ctx.binding)?.grant;
  if (!grant?.chatVersion || grant.session !== rt.id) return;
  const { provider, model } = rt.config();
  return JSON.stringify([
    ctx.binding,
    ctx.control,
    ctx.scope.version,
    grant.chatVersion,
    rt.id,
    rt.accessRevision,
    rt.access(),
    rt.state.plan,
    rt.binding()?.reviewId,
    provider,
    model,
    seq,
  ]);
}

function editPoint(records: EventRecord[], turn: string) {
  const starts = records.filter((r) => r.type === "turn_started" && r.payload.turn_id === turn);
  const start = starts[0];
  if (!start || starts.length !== 1) return;
  const users = historyEntries(records, true).filter((entry) => entry.role === "user");
  const editIndex = users.findIndex((u) => u.turnId === turn);
  const selected = users[editIndex];
  if (!selected) return;
  return { at: start.seq - 1, editIndex, drafts: selected.materials ?? [] };
}

export async function editMessage(
  ctx: ChannelContext,
  runtime: SessionRuntime,
  info: SessionInfo,
  submit: SubmitEdit | undefined,
  valid: () => boolean,
  respond: (text: string, buttons?: Button[]) => void,
) {
  const { state, binding, arg, sessionId: id } = ctx;
  const { log } = state;
  if (ctx.threadId || ctx.scope.project !== info.workdir)
    return respond("Для правки откройте чат проекта в основном диалоге бота.");
  if (!arg)
    return respond(
      "Отправьте /edit и новый текст последнего вопроса. Для предыдущего — /edit #2 новый текст. Исходная версия сохранится.",
    );
  if (!submit) return respond(desktop);
  const records = runtime.session.records();
  const seq = records.at(-1)?.seq;
  if (seq === undefined) return respond("Сначала дождитесь ответа в этом чате.");
  const key = stamp(ctx, runtime, seq);
  if (!key) return respond(stale);
  const tickets = pending.get(state) ?? new Map<string, Proposal>();
  const callback = /^([cx])([a-f0-9]{32})$/.exec(arg);
  if (!callback) {
    const target = question(ctx, arg);
    if (!target?.text)
      return respond(
        "Укажите номер завершённого вопроса и новый текст, например /edit #2 новый текст.",
      );
    const { text, turnId, number } = target;
    if (text.length > 2500 || sensitiveText(text) || safeReply(text) !== text)
      return respond(desktop);
    const point = editPoint(records, turnId);
    if (!point || point.drafts.some((card) => card.reading)) return respond(desktop);
    const files = point.drafts.length
      ? ` Вложения отправятся повторно (${point.drafts.length}).`
      : "";
    const now = Date.now();
    for (const [token, ticket] of tickets) {
      if (ticket.expires > now && tickets.size < 64) break;
      tickets.delete(token);
    }
    const token = randomUUID().replaceAll("-", "");
    tickets.set(token, { stamp: key, text, turnId, expires: now + 120_000, allowed: ctx.allowed });
    pending.set(state, tickets);
    return respond(
      `Отправить вопрос №${number} от конца в новой версии чата? Исходная переписка сохранится.${files}\n\n${text}`,
      [
        { label: "Отправить", data: `/edit c${token}`, row: "actions" },
        { label: "Отмена", data: `/edit x${token}`, row: "actions" },
      ],
    );
  }
  const token = callback[2] ?? "";
  const ticket = tickets.get(token);
  if (!ticket || ticket.stamp !== key) return respond(stale);
  tickets.delete(token);
  if (ticket.expires <= Date.now() || !ticket.allowed()) return respond(stale);
  if (callback[1] === "x") return respond("Правка отменена.");

  const point = editPoint(records, ticket.turnId);
  if (!point) return respond(stale);
  const { at, editIndex, drafts } = point;
  const guard =
    drafts.length || hasInputs(records, at) ? await attachmentReadGuard(state, id) : () => true;
  if (!guard?.()) return respond(desktop);
  const ids: string[] = [];
  for (const card of drafts) {
    if (!ticket.allowed() || !valid() || !guard()) return respond(stale);
    if (
      card.kind !== "input" ||
      card.status !== "ready" ||
      card.sessionId !== id ||
      card.reading ||
      !state.materials.isAcceptedInput(id, card.id) ||
      !(await state.materialJobs.reader.verify(
        state.materials.content(id, card.id),
        new AbortController().signal,
      ))
    )
      return respond(desktop);
    ids.push(card.id);
  }
  const allowed = () =>
    ticket.expires > Date.now() &&
    ticket.allowed() &&
    valid() &&
    guard() &&
    key === stamp(ctx, runtime, seq) &&
    !log.records(id, seq).length;
  if (!allowed()) return respond(stale);
  const base = sessionThread(info) ?? { rootId: id, chatId: id };
  let materialIds: string[] = [];
  const child = await runtime.fork(at, (session) => {
    log.setMeta(session.id, {
      thread: { ...base, editParentId: id, editTurnId: ticket.turnId, editIndex },
    });
    if (ids.length)
      materialIds = state.materials.copyDraftsForEdit(id, session.id, ids).map((m) => m.id);
  });
  let accepted = false;
  try {
    const scope = ctx.scopeFor(child.id);
    if (
      !allowed() ||
      !scope?.shared ||
      scope.binding !== binding ||
      scope.project !== ctx.scope.project ||
      scope.access !== "edit" ||
      scope.noFiles
    )
      return respond(stale);
    accepted = submit(child.id, ticket.text, materialIds);
    if (!accepted) return respond("Правка не принята. Исходная версия сохранена.");
    const opened = ctx.routes.chooseTask(binding, child.id, scope.version);
    state.status.refresh(child.id, true);
    respond(
      opened
        ? "Вопрос отправлен. Открыта новая версия чата."
        : "Вопрос отправлен. Откройте новую версию через /branches versions.",
    );
  } finally {
    if (!accepted) log.delete(child.id);
  }
}
