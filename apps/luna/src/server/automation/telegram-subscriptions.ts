import { AutomationStoreError } from "@luna/core";
import type { AutomationVersion } from "@luna/protocol";
import { ChannelRoutes } from "../../channels/routes.ts";
import type { ServerState } from "../app.ts";
import { type ChannelPlannerContext, channelGrant, resolveBinding } from "../planner-delivery.ts";
import { automationChatRecipient, isAutomationScopeId } from "./scope.ts";

function telegramTriggers(content: AutomationVersion) {
  return content.graph.nodes.filter((n) => n.type === "signal" && n.config.name === "telegram");
}
export function telegramSource(content: AutomationVersion) {
  const triggers = telegramTriggers(content);
  return triggers.length === 1 ? triggers[0] : undefined;
}

function invalid(): never {
  throw new AutomationStoreError(422, "invalid_telegram");
}

export function subscriptionOwner(ctx: ChannelPlannerContext, key: string) {
  return JSON.stringify([ctx.sessionId, ctx.binding, key, ctx.threadId]);
}

/** Вызывается один раз в транзакции публикации. Перезапуск и смена прав
 * не создают подписку заново. Источником служит только выбранный чат. */
export function publishTelegramSubscription(
  state: ServerState,
  sessionId: string,
  automation: string,
  version: number,
  content: AutomationVersion,
) {
  if (!isAutomationScopeId(sessionId)) return;
  const triggers = telegramTriggers(content);
  if (!triggers.length) return;
  const [trigger] = triggers;
  if (triggers.length !== 1 || !trigger?.config.recipient || !state.environment.telegram) invalid();
  const chat = automationChatRecipient(state, sessionId, trigger.config.recipient);
  if (!chat || state.runtimes.peek(chat.id)?.state.plan) invalid();
  const address = resolveBinding(state, state.channels.delivery, chat);
  if (!address?.historyVersion) invalid();
  const binding = address.id;
  const routes = new ChannelRoutes(state);
  const scope = routes.scope(binding, chat);
  const control = routes.control(binding);
  if (
    !scope?.shared ||
    !scope.project ||
    scope.noFiles ||
    scope.access !== "edit" ||
    control === "limited"
  )
    invalid();
  const store = state.log.channels();
  const topic = store.topicFor(binding, chat.id);
  const threads = topic?.version === scope.version ? [undefined, topic.thread] : [undefined];
  for (const threadId of threads) {
    const ctx: ChannelPlannerContext = {
      state,
      sessionId: chat.id,
      binding,
      scope,
      control,
      threadId,
      routes,
      allowed: () => true,
      scopeFor: (id) => (id === chat.id ? scope : null),
    };
    const grant = channelGrant(ctx, state.channels.delivery, chat);
    if (!grant?.editable) invalid();
    store.setWorkflowSubscription(
      subscriptionOwner(ctx, grant.key),
      chat.id,
      automation,
      version,
      "chat",
    );
  }
}

// Идентификатор сценария глобально уникален. Не перебираем проекты или графы
// на каждом сообщении. Проверка sessionId нужна и для старых подписок чата.
export function subscriptionScope(state: ServerState, chatId: string, automation: string) {
  const row = state.log.automationStore((db) =>
    db
      .query<{ sessionId: string }, [string]>(
        "SELECT sessionId FROM automation_definitions WHERE automationId=? AND state='active' AND ownerId='local'",
      )
      .get(automation),
  );
  if (!row || (row.sessionId !== chatId && !isAutomationScopeId(row.sessionId))) return;
  return row.sessionId;
}
