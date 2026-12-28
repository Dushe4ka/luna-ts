import type { AutomationValue } from "@luna/protocol";
import {
  executeCode,
  probeSandbox,
} from "../../../../../packages/core/src/platform/automation-sandbox.ts";
import type { BlockDraft } from "../../../../../packages/protocol/src/automation-library.ts";

export type {
  Capability,
  IsolatedJob,
  Language,
} from "../../../../../packages/core/src/platform/automation-sandbox.ts";
export { executeCode, probeSandbox };

/** Вызывает только проверенный исполнитель после разрешения версии и прав сервером. */
export async function runCodeBlock(draft: BlockDraft, input: AutomationValue, signal: AbortSignal) {
  if (draft.source.kind !== "code") throw Error("Выберите блок кода");
  const { language, code } = draft.source;
  return executeCode({ language, code, input }, signal);
}
