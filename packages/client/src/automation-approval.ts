import { StepApproval, StepApprovalDecision } from "@luna/protocol";
import { ServerError } from "./sse.ts";

const list = StepApproval.array().max(50);
function invalid(): never {
  throw new ServerError("Некорректные данные согласования.", { code: "invalid_approval" });
}

/** Использует проверенные сегменты пути и транспорт AutomationsClient. */
export class StepApprovalsClient {
  constructor(
    private sessionId: string,
    private automationId: string,
    private send: (
      body: StepApprovalDecision | undefined,
      signal?: AbortSignal,
    ) => Promise<Record<string, unknown>>,
  ) {}

  async list(signal?: AbortSignal): Promise<StepApproval[]> {
    const data = await this.send(undefined, signal);
    const items = list.safeParse(data.items);
    if (
      !items.success ||
      items.data.some((r) => r.sessionId !== this.sessionId || r.automationId !== this.automationId)
    )
      invalid();
    return items.data;
  }

  async decide(input: StepApprovalDecision, signal?: AbortSignal): Promise<void> {
    const body = StepApprovalDecision.safeParse(input);
    if (!body.success) invalid();
    const result = await this.send(body.data, signal);
    if (result.ok !== true || result.requestId !== input.requestId) invalid();
  }
}
