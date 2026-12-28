import type { Tool, ToolContext } from "@luna/core";
import { AutomationValue } from "@luna/protocol";
import { mcpRevision, methodRevision } from "../../extensions/mcp.ts";
import { protectOperation } from "../../plugins/operations.ts";
import { type ActionSource, catalog, sourceKey, type ToolBinding } from "./catalog.ts";

export type RunContext = {
  context: ToolContext;
  /** Повторно разрешить текущий профиль, адресата и ревизию подключения. */
  current(): ActionSource | undefined;
  /** Методы именно этого подключения. Для плагинов — PluginRuntime.forAutomation. */
  connect(source: ActionSource, signal: AbortSignal): Promise<readonly Tool[]>;
  authorize(binding: ToolBinding, input: AutomationValue): boolean;
  /** Атомарно поглотить одноразовое решение конкретного запуска и шага. */
  consumeApproval(digest: string, revision: string): boolean;
};
export type Outcome =
  | { status: "attention" | "uncertain" }
  | { status: "approval"; digest: string; revision: string }
  | { status: "succeeded"; value: AutomationValue };
export async function callBound(
  binding: ToolBinding,
  input: AutomationValue,
  ctx: RunContext,
): Promise<Outcome> {
  let submitted = false;
  const attention = { status: "attention" } as const;
  try {
    const { context } = ctx;
    const { session, signal } = context;
    const args = AutomationValue.parse(input);
    if (
      !session ||
      session.id !== context.sessionId ||
      !args ||
      typeof args !== "object" ||
      Array.isArray(args)
    )
      return attention;
    const current = () => {
      const s = ctx.current();
      if (
        !s ||
        s.sessionId !== session.id ||
        s.unavailable ||
        sourceKey(s) !== binding.source ||
        signal.aborted ||
        ctx.authorize(binding, structuredClone(args)) !== true
      )
        return;
      if (
        catalog({ sources: [s] }).some(
          (c) => c.binding && mcpRevision(c.binding) === mcpRevision(binding),
        )
      )
        return s;
      return;
    };
    const s = current();
    if (!s) return attention;
    const matches = (await ctx.connect(s, signal)).filter((t) => t.name === binding.name);
    const raw = matches[0];
    if (!raw || matches.length !== 1 || methodRevision(raw) !== binding.schema || !current())
      return attention;
    const tool = raw.reviewOperation
      ? raw
      : protectOperation(raw, { id: binding.source, recipient: s.name });
    const review = await tool.reviewOperation?.(session, args, signal);
    if (!review || !current() || methodRevision(raw) !== binding.schema) return attention;
    const { revision } = review;
    const digest = mcpRevision({
      binding,
      args,
      revision,
      sessionId: session.id,
      call: context.callId,
      run: context.runId,
    });
    if (ctx.consumeApproval(digest, revision) !== true)
      return { status: "approval", digest, revision };
    signal.throwIfAborted();
    submitted = true;
    const result = await tool.invoke({ ...context, operationRevision: revision }, args);
    if (result.isError || signal.aborted) return { status: "uncertain" };
    const [block] = result.content;
    if (
      block?.type !== "text" ||
      result.content.length !== 1 ||
      Buffer.byteLength(block.text) > 1048576
    )
      return { status: "uncertain" };
    let value: AutomationValue = block.text;
    try {
      const decoded = JSON.parse(block.text);
      if (decoded && typeof decoded === "object") value = AutomationValue.parse(decoded);
    } catch {
      /* Сохраняем непрозрачный текст. */
    }
    return { status: "succeeded", value };
  } catch {
    return submitted ? { status: "uncertain" } : attention;
  }
}
