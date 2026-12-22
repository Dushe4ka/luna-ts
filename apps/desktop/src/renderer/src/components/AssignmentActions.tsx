/** @jsxImportSource react */
import type { AgentRun } from "@luna/protocol";
import { createContext, useContext, useMemo, useState } from "react";

interface Request {
  kind: "lead" | "reassign";
  run: AgentRun;
}
interface Actions {
  pending: Request | null;
  request: (kind: Request["kind"], run: AgentRun) => void;
  clear: () => void;
}
export const AssignmentActions = createContext<Actions | null>(null);
export function useAssignmentActions() {
  return useContext(AssignmentActions);
}

/** В мастерской всегда один открытый чат. Запрос нельзя применить к другой сессии. */
export function useAssignmentController(sessionId: string | null) {
  const [pending, setPending] = useState<Request | null>(null);
  if (pending && pending.run.sessionId !== sessionId) setPending(null);
  return useMemo<Actions | null>(
    () =>
      sessionId
        ? {
            pending: pending?.run.sessionId === sessionId ? pending : null,
            request(kind, run) {
              if (run.sessionId === sessionId && run.assignment) setPending({ kind, run });
            },
            clear() {
              setPending(null);
            },
          }
        : null,
    [sessionId, pending],
  );
}
