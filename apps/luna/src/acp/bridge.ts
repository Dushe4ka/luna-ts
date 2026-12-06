/**
 * Мост ACP: чистое отображение между событиями хода Luna и полезной нагрузкой
 * Agent Client Protocol (перенос Python `luna_core.acp.AcpBridge` и `prompt_to_input`).
 *
 * Модуль не делает ввода-вывода и не зависит от рантайма SDK: из
 * `@agentclientprotocol/sdk` берутся только типы схемы v1.
 */

import type {
  ContentBlock,
  PermissionOption,
  RequestPermissionOutcome,
  SessionUpdate,
  StopReason,
  ToolCallUpdate,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type { ApprovalDecision } from "@luna/core";
import type { ApprovalRequest, ImageBlock, TurnEvent } from "@luna/protocol";

/** Вид инструмента Luna в терминах ACP; неизвестные инструменты — `other`. */
export const KINDS = {
  read_file: "read",
  ls: "read",
  write_file: "edit",
  edit_file: "edit",
  delete: "delete",
  glob: "search",
  grep: "search",
  execute: "execute",
  task: "think",
} as const satisfies Readonly<Record<string, ToolKind>>;

/** `stop_reason` хода Luna → причина остановки ACP; неизвестные — `end_turn`. */
export const STOPS = {
  end: "end_turn",
  tool_use: "end_turn",
  max_steps: "max_turn_requests",
  max_tokens: "max_tokens",
  refusal: "refusal",
} as const satisfies Readonly<Record<string, StopReason>>;

/** Текстовый блок содержимого ACP. */
const text = (value: string) => ({ type: "text" as const, text: value });

const kindOf = (name: string): ToolKind =>
  Object.hasOwn(KINDS, name) ? KINDS[name as keyof typeof KINDS] : "other";

const stopOf = (reason: string): StopReason =>
  Object.hasOwn(STOPS, reason) ? STOPS[reason as keyof typeof STOPS] : "end_turn";

/**
 * Блоки промпта ACP → текст пользователя и картинки.
 *
 * Встроенный ресурс становится `<attached: uri>…</attached>`, ссылка — `(see uri)`;
 * аудио и будущие типы блоков пропускаются, как в Python.
 */
export function promptToInput(blocks: readonly ContentBlock[]): {
  text: string;
  images: ImageBlock[];
} {
  const parts: string[] = [];
  const images: ImageBlock[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;
      case "image":
        images.push({ type: "image", media_type: block.mimeType || "image/png", data: block.data });
        break;
      case "resource": {
        const resource = block.resource as { uri?: string; text?: string };
        parts.push(`\n<attached: ${resource.uri ?? ""}>\n${resource.text ?? ""}\n</attached>`);
        break;
      }
      case "resource_link":
        parts.push(`\n(see ${block.uri})`);
        break;
      default:
        break;
    }
  }
  return { text: parts.join(""), images };
}

/** Статус пункта плана ACP; неизвестный статус задачи — `pending`. */
const planStatus = (status: unknown): "pending" | "in_progress" | "completed" =>
  status === "in_progress" || status === "completed" ? status : "pending";

/**
 * Обновления `session/update` для одного события хода.
 *
 * `window` — окно контекста модели: `usage_update.size` в ACP обязателен, поэтому без
 * окна событие расхода токенов отбрасывается, а не уходит с выдуманным размером.
 */
export function updatesFor(event: TurnEvent, window: number | null): SessionUpdate[] {
  switch (event.event) {
    case "text_delta":
      return [{ sessionUpdate: "agent_message_chunk", content: text(event.text) }];
    case "thinking_delta":
      return [{ sessionUpdate: "agent_thought_chunk", content: text(event.text) }];
    case "tool_started":
      return [
        {
          sessionUpdate: "tool_call",
          toolCallId: event.call_id,
          title: `${event.name} ${event.args_preview}`.trim(),
          kind: kindOf(event.name),
          status: "in_progress",
          rawInput: event.args,
        },
      ];
    case "tool_finished":
      return [
        {
          sessionUpdate: "tool_call_update",
          toolCallId: event.call_id,
          status: event.ok ? "completed" : "failed",
          ...(event.detail ? { content: [{ type: "content", content: text(event.detail) }] } : {}),
        },
      ];
    case "todos":
      return [
        {
          sessionUpdate: "plan",
          entries: event.todos.map((todo) => ({
            content: String(todo.content ?? ""),
            priority: "medium",
            status: planStatus(todo.status),
          })),
        },
      ];
    case "notice":
      return event.level === "warn" || event.level === "error"
        ? [{ sessionUpdate: "agent_message_chunk", content: text(`\n_${event.text}_\n`) }]
        : [];
    case "error":
      return [
        { sessionUpdate: "agent_message_chunk", content: text(`\n**Error:** ${event.message}\n`) },
      ];
    case "usage_delta":
      return window === null
        ? []
        : [
            {
              sessionUpdate: "usage_update",
              used: event.usage.input + event.usage.output,
              size: window,
            },
          ];
    default:
      return [];
  }
}

/** Текстовый кусок сообщения (повтор транскрипта при `session/load`). */
export function textChunk(
  kind: "user_message_chunk" | "agent_message_chunk",
  value: string,
): SessionUpdate {
  return { sessionUpdate: kind, content: text(value) };
}

/** `toolCall` и `options` запроса `session/request_permission`. */
export function permissionFor(request: ApprovalRequest): {
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
} {
  const rules = request.suggested_rules?.length
    ? request.suggested_rules
    : [request.suggested_rule];
  return {
    toolCall: {
      toolCallId: request.call_id,
      title: `${request.name} ${request.description}`.trim(),
      kind: kindOf(request.name),
      status: "pending",
      rawInput: request.args,
    },
    options: [
      { optionId: "allow_once", name: "Allow", kind: "allow_once" },
      {
        optionId: "allow_always",
        name: `Always allow (${rules.join(", ")})`,
        kind: "allow_always",
      },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ],
  };
}

/**
 * Выбор пользователя в редакторе → решение Luna.
 *
 * `null` (запрос не удался или отменён) и `cancelled` — отказ «cancelled in the editor».
 */
export function decisionFor(
  outcome: RequestPermissionOutcome | null,
  request: ApprovalRequest,
): ApprovalDecision {
  if (outcome === null || outcome.outcome !== "selected") {
    return { type: "reject", message: "cancelled in the editor" };
  }
  if (outcome.optionId === "allow_once") return { type: "approve" };
  if (outcome.optionId === "allow_always") {
    // Пустое правило опускается — так же его отбрасывает `decisionFromWire`.
    return request.suggested_rule
      ? { type: "approve", always: request.suggested_rule }
      : { type: "approve" };
  }
  return { type: "reject", message: "rejected in the editor" };
}

/** Причина остановки ACP для завершённого хода: последнее `cancelled` или `turn_done`. */
export function stopReasonFor(events: readonly TurnEvent[]): StopReason {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.event === "cancelled") return "cancelled";
    if (event?.event === "turn_done") return stopOf(event.stop_reason);
  }
  return "end_turn";
}
