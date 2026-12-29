import { randomUUID } from "node:crypto";
import type { Session } from "@luna/core";
import type { ApprovalRequest, TurnEvent } from "@luna/protocol";
import type { ServerState } from "./app.ts";

// Providers may reuse call_id. After a Telegram decision a late reply from
// an open computer window must not decide a later request with the same id.
// Keep the previous HTTP contract (an opaque call_id) and no history of tokens.
const shared = new WeakSet<Session>();
const tokens = new WeakMap<object, string>();

export function decideFromChannel(session: Session, call: string, decision: unknown) {
  session.decide(call, decision);
  shared.add(session);
}

/** Связь ID действует только до tool_finished. У каждого SSE свой порядок чтения буфера. */
export function sessionEventSender(
  send: (event: TurnEvent) => Promise<void>,
  session: Session | null,
  runId: string | undefined,
  prefix: readonly TurnEvent[] = [],
) {
  const active = new Map<string, string>();
  function remember(request: ApprovalRequest) {
    // У вопроса уже есть уникальный ID. Для остальных фиксируем ID при первом
    // показе, даже если Telegram подключится между запросом и результатом.
    if (request.name === "ask_user") return request;
    let token = tokens.get(request);
    if (!token) {
      token = session && shared.has(session) ? randomUUID() : request.call_id;
      tokens.set(request, token);
    }
    active.set(request.call_id, token);
    return { ...request, call_id: token };
  }

  // При after=N запрос уже прочитан, а старт или завершение ещё впереди.
  for (const event of prefix) {
    if (event.event === "approval_needed") {
      for (const request of event.value.action_requests) remember(request);
    } else if (event.event === "tool_finished") active.delete(event.call_id);
  }

  return async (event: TurnEvent) => {
    if (event.event === "tool_started" || event.event === "tool_finished") {
      const token = active.get(event.call_id);
      if (event.event === "tool_finished") active.delete(event.call_id);
      return send(token ? { ...event, call_id: token } : event);
    }
    if (event.event !== "approval_needed") return send(event);
    // Проверяем перед отправкой: пока идёт replay, другой клиент уже мог ответить.
    const requests = event.value.action_requests.filter(
      (request) =>
        request.name !== "ask_user" || session?.pendingApprovals().includes(request.call_id),
    );
    if (!requests.length) return;
    return send({
      ...event,
      ...(runId && typeof event.index === "number" ? { run_id: runId } : {}),
      value: { ...event.value, action_requests: requests.map(remember) },
    });
  };
}

export function approvalCall(state: ServerState, session: Session, token: string) {
  if (!shared.has(session)) return token;
  const pending = new Set(session.pendingApprovals());
  const events = [
    ...state.manager.events(session.id),
    ...(state.runtimes.peek(session.id)?.pendingOutOfTurn() ?? []),
  ];
  for (const event of events.reverse()) {
    if (event.event !== "approval_needed") continue;
    for (const request of event.value.action_requests) {
      if (!pending.delete(request.call_id)) continue;
      const id = request.name === "ask_user" ? request.call_id : tokens.get(request);
      if (id === token) return request.call_id;
    }
  }
  return null;
}
