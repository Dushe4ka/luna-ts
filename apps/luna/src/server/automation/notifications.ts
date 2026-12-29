import { createHash } from "node:crypto";
import type { AutomationEffects, AutomationLease, AutomationRunner } from "@luna/core";
import {
  type AutomationNode,
  type AutomationPermission,
  AutomationRecipientRef,
} from "@luna/protocol";
import { sensitiveText } from "../../channels/attachment.ts";
import { safeReply } from "../../channels/files.ts";
import type { ServerState } from "../app.ts";
import { resolveBinding } from "../planner-delivery.ts";
import { includesPermission } from "./access.ts";
import { AutomationDelivery, automationEffectKey } from "./effects.ts";
import { automationChatRecipient } from "./scope.ts";

type Permission = Extract<AutomationPermission, { kind: "notify" }>;

export function telegramText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    !!text.trim() &&
    text.length <= 3400 &&
    !sensitiveText(text) &&
    safeReply(text) === text
  );
}

export function validNotification(node: AutomationNode) {
  const { config, inputs } = node;
  if (!inputs.text && typeof config.text !== "string") return false;
  if (config.target !== "telegram") return config.target === undefined || config.target === "chat";
  // Адрес и тема никогда не подставляются из входа шага или данных модели.
  if (
    Object.keys(inputs).some((key) => key !== "text") ||
    Object.keys(config).some(
      (key) =>
        !["target", "recipient", "text", "onError", "strict", "timeoutMs", "limits"].includes(key),
    )
  )
    return false;
  if (!inputs.text) return telegramText(config.text);
  return inputs.text.kind !== "literal" || telegramText(inputs.text.value);
}

export function notification(state: ServerState, sessionId: string, node: AutomationNode) {
  const chat = automationChatRecipient(state, sessionId, node.config.recipient);
  if (!chat) return null;
  const recipient = AutomationRecipientRef.parse(
    node.config.recipient ?? { kind: "recipient", ref: "chat" },
  );
  const permission: Permission = { kind: "notify", recipient };
  if (node.config.target !== "telegram")
    return node.config.target === undefined || node.config.target === "chat"
      ? { chat, permission, binding: null }
      : null;
  const env = state.environment;
  if (env.localOnly || env.publicNetwork === false || !env.telegram) return null;
  const binding = resolveBinding(state, state.channels.delivery, chat);
  if (!binding) return null;
  permission.target = "telegram";
  permission.bindingRevision = createHash("sha256")
    .update(
      JSON.stringify([
        chat.id,
        chat.created,
        binding.id,
        binding.projectKey,
        binding.version,
        binding.historyVersion,
        binding.threadId,
      ]),
    )
    .digest("hex");
  return { chat, permission, binding };
}

export function notificationAction(
  { run, step }: Pick<AutomationLease, "run" | "step">,
  node: AutomationNode,
  text: string,
) {
  return {
    sessionId: run.sessionId,
    automationId: run.automationId,
    version: run.version,
    runId: run.runId,
    stepId: step.stepId,
    itemId: step.input.id,
    continuation: "telegram",
    recipient: AutomationRecipientRef.parse(
      node.config.recipient ?? { kind: "recipient", ref: "chat" },
    ).ref,
    payload: text,
  };
}

/** В квитанции только отпечатки. Повторная проверка выполняется и в очереди Telegram. */
export async function sendNotification(
  state: ServerState,
  runner: AutomationRunner,
  effects: AutomationEffects,
  lease: AutomationLease,
  node: AutomationNode,
  text: unknown,
  signal: AbortSignal,
) {
  const { run } = lease;
  const adapter = state.channels.delivery;
  const target = notification(state, run.sessionId, node);
  if (!target?.binding || !telegramText(text)) return;
  const { chat, binding, permission } = target;
  const current = () => {
    if (signal.aborted || !runner.isCurrent(lease)) return false;
    const store = state.log.automations();
    const def = store.get(run.sessionId, run.automationId);
    const grant = store.grant(run.sessionId, run.automationId, run.version);
    if (
      def?.state !== "active" ||
      def.currentVersion !== run.version ||
      grant?.id !== run.grantId ||
      grant.revision !== run.grantRevision ||
      !includesPermission(grant, permission)
    )
      return false;
    const latest = notification(state, run.sessionId, node);
    return (
      latest?.permission.bindingRevision === permission.bindingRevision &&
      latest?.permission.recipient.ref === permission.recipient.ref
    );
  };
  const action = notificationAction(lease, node, text);
  const key = automationEffectKey(action);
  if (!current()) return;
  const delivery = new AutomationDelivery(effects, {
    current,
    send: async () => {
      if (!current()) return "rejected";
      const status = await adapter.send({
        sessionId: chat.id,
        workdir: chat.workdir,
        binding,
        text,
        signal,
        runId: key,
        attempt: 1,
        canSend: current,
      });
      if (status === "sent") return "confirmed";
      return status === "failed" || status === "revoked" ? "rejected" : "unknown";
    },
  });
  return delivery.dispatch(action, lease);
}
