import { randomUUID } from "node:crypto";
import type { ServerState } from "../server/app.ts";
import type { SessionRuntime } from "../server/runtime.ts";
import type { ChannelContext } from "./context.ts";
import type { Button } from "./menu.ts";

interface Ticket {
  binding: string;
  session: string;
  thread: number | undefined;
  control: ChannelContext["control"];
  command: string;
  arg: string;
  expires: number;
  expected: string;
  allowed: () => boolean;
}

const tickets = new WeakMap<ServerState, Map<string, Ticket>>();
export const changed = "Настройки или права изменились. Повторите команду.";

export function clearCommandTickets(state: ServerState, binding?: string) {
  const items = tickets.get(state);
  if (!items) return;
  if (!binding) tickets.delete(state);
  else for (const [key, item] of items) if (item.binding === binding) items.delete(key);
}

// В Telegram уходит только случайная ссылка. Состояние повторно проверяется под lock чата.
export function reviewKey(ctx: ChannelContext, runtime: SessionRuntime, details: unknown) {
  const grant = ctx.routes.selected(ctx.binding)?.grant;
  if (
    !grant?.chatVersion ||
    grant.session !== ctx.sessionId ||
    !ctx.allowed() ||
    ctx.routes.control(ctx.binding) !== ctx.control ||
    ctx.scope.project !== runtime.workdir
  )
    return;
  return JSON.stringify([
    grant.version,
    grant.chatVersion,
    ctx.scope.version,
    runtime.accessRevision,
    runtime.access(),
    runtime.state.plan,
    runtime.binding()?.reviewId,
    runtime.session.records().at(-1)?.seq,
    details,
  ]);
}

export function commandButtons(ctx: ChannelContext, expected: string, label: string): Button[] {
  const now = Date.now();
  const items = tickets.get(ctx.state) ?? new Map<string, Ticket>();
  for (const [key, item] of items) {
    if (item.expires > now && items.size < 96) break;
    items.delete(key);
  }
  const key = `w${randomUUID().replaceAll("-", "")}`;
  items.set(key, {
    binding: ctx.binding,
    session: ctx.sessionId,
    thread: ctx.threadId,
    control: ctx.control,
    command: ctx.command,
    arg: ctx.arg,
    expires: now + 120_000,
    expected,
    allowed: ctx.allowed,
  });
  tickets.set(ctx.state, items);
  return [
    { label, data: `/approve ${key}`, row: "actions" },
    { label: "Отмена", data: `/reject ${key}`, row: "actions" },
  ];
}

export function takeCommandTicket(ctx: ChannelContext) {
  const items = tickets.get(ctx.state);
  const ticket = items?.get(ctx.arg);
  if (!ticket || !items) return;
  if (
    ticket.binding !== ctx.binding ||
    ticket.session !== ctx.sessionId ||
    ticket.thread !== ctx.threadId ||
    ticket.control !== ctx.control
  )
    return null;
  items.delete(ctx.arg);
  if (ticket.expires <= Date.now() || !ticket.allowed() || !ctx.allowed()) return null;
  return ticket;
}
