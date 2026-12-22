import { fail, type Session, type Tool, type ToolOutput } from "@luna/core";
import { mcpRevision } from "../extensions/mcp.ts";

function jobId(output: ToolOutput) {
  for (const block of output.content) {
    if (block.type !== "text" || block.text.length > 65536) continue;
    try {
      const job = JSON.parse(block.text)?.job_id;
      if (typeof job === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(job)) return job;
    } catch {
      /* ответ в обычном тексте */
    }
  }
  return undefined;
}

export function protectOperation(tool: Tool, source: { id: string; recipient: string }): Tool {
  const fingerprint = (args: Record<string, unknown>) =>
    mcpRevision({ id: source.id, name: tool.name, args });
  function describeOperation(session: Session, args: Record<string, unknown>) {
    const last = session.log.pluginOperation(session.id, fingerprint(args));
    const count = args.count ?? args.n ?? args.quantity;
    const amount = typeof count === "number" ? `Количество: ${count}. ` : "";
    const repeated = last
      ? (last.outcome === "finished"
          ? "Действие уже выполнено. "
          : "Результат прошлого запроса неизвестен. ") +
        (last.job ? `Задание ${last.job}. ` : "") +
        "Подтвердите повтор отдельно. "
      : "";
    return {
      revision: last?.revision ?? "new",
      description: `${repeated}Получатель: ${source.recipient}. ${amount}Стоимость неизвестна. Данные для отправки указаны в параметрах.`,
    };
  }
  return {
    ...tool,
    requiresApproval: true,
    reviewOperation: describeOperation,
    async invoke(ctx, args) {
      const { session, operationRevision, signal } = ctx;
      if (!session || !operationRevision || signal.aborted)
        return fail("Нет действующего подтверждения.");
      const key = fingerprint(args);
      const submitted = session.log.recordOutcome(session.id, key, operationRevision, "submitted");
      if (!submitted)
        return fail("Состояние изменилось. Проверьте результат до повторного действия.");
      let output: ToolOutput;
      try {
        output = await tool.invoke(ctx, args);
      } catch {
        output = fail("Ответ не получен. Проверьте состояние в сервисе.");
      }
      session.log.recordOutcome(
        session.id,
        key,
        submitted,
        output.isError ? "unknown" : "finished",
        jobId(output),
      );
      return output;
    },
  };
}
