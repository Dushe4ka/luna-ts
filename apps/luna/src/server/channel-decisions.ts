import { randomUUID } from "node:crypto";
import type { Session } from "@luna/core";
import type { TurnEvent } from "@luna/protocol";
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

export function approvalEvent(session: Session | null, event: TurnEvent): TurnEvent {
  if (event.event !== "approval_needed" || !session || !shared.has(session)) return event;
  const requests = event.value.action_requests.map((request) => {
    let token = tokens.get(request);
    if (!token) {
      token = randomUUID();
      tokens.set(request, token);
    }
    return { ...request, call_id: token };
  });
  return { ...event, value: { ...event.value, action_requests: requests } };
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
      if (pending.delete(request.call_id) && tokens.get(request) === token) return request.call_id;
    }
  }
  return null;
}
