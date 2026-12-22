import {
  fail,
  ok,
  SubagentRepo,
  type SubagentResult,
  type Tool,
  toAbsPath,
  userStateDir,
} from "@luna/core";
import type { ProfileContext } from "./resolve.ts";

interface Pending {
  repo: SubagentRepo;
  sessionId: string;
  base: string;
  branch: string;
  tip: string;
  label: string;
  valid: () => boolean;
}

/** One-use ticket stays with this agent, never takes a path or a git ref from the model. */
export function assignmentChanges() {
  const pending = new Map<string, Pending>();
  async function propose(
    result: SubagentResult,
    name: string,
    sessionId: string,
    context: ProfileContext,
    valid: () => boolean,
  ) {
    const { branch, base } = result;
    if (!branch || !base || !result.ok || result.cancelled) return "";
    const repo = await SubagentRepo.open(toAbsPath(context.config.workdir), {
      stateDir: userStateDir(context.env),
    });
    const tip = await repo.branchTip(branch);
    if (!tip || !valid()) return "Изменения остались в копии. Поручение нужно проверить заново.";
    const ticket = crypto.randomUUID();
    if (pending.size >= 16) {
      const old = pending.keys().next().value;
      if (old) pending.delete(old);
    }
    const label = `Применить изменения от «${name}»\n${result.diffstat.slice(0, 1200)}`;
    pending.set(ticket, { sessionId, repo, branch, base, tip, label, valid });
    return `\nИзменения только в отдельной копии.\n${result.diffstat}\nFor authorized edits use only apply_assignment ticket=${ticket}. Never use shell to apply. Check the result before claiming the project changed.`;
  }
  const description =
    "Apply one delegated change set by ticket. Checks workspace version and records undo. If it conflicts, stop and explain the conflict.";
  const tool: Tool = {
    name: "apply_assignment",
    description,
    mutating: true,
    requiresApproval: true,
    spec: {
      name: "apply_assignment",
      description,
      parameters: {
        type: "object",
        properties: { ticket: { type: "string" } },
        required: ["ticket"],
        additionalProperties: false,
      },
    },
    describe(args) {
      return (
        (typeof args.ticket === "string" && pending.get(args.ticket)?.label) ||
        "Применить изменения исполнителя"
      );
    },
    async invoke(ctx, args) {
      const { ticket } = args;
      if (typeof ticket !== "string" || Object.keys(args).length !== 1)
        return fail("Нужен идентификатор результата поручения.");
      const change = pending.get(ticket);
      const agent = ctx.agent;
      if (!change || change.sessionId !== ctx.session?.id || !agent || !change.valid())
        return fail("Поручение или его разрешения изменились. Запросите новую проверку.");
      const undo = ctx.session.undoJournal;
      if (!undo || !ctx.turnId || ctx.signal.aborted)
        return fail("Не удалось подготовить откат. Проект не изменён.");
      pending.delete(ticket);
      try {
        await change.repo.applyAssignment({
          branch: change.branch,
          base: change.base,
          tip: change.tip,
          undo,
          turnId: ctx.turnId,
          signal: ctx.signal,
          allowPath: (file_path, op) => {
            const fileTool = agent.tool(op);
            if (!fileTool) return false;
            const args = { file_path };
            const verdict = agent.policy.check(fileTool, args);
            if (verdict.action === "deny") return false;
            // A file-specific ask cannot be superseded by automatic approval of a batch.
            return (
              verdict.action === "allow" || agent.policy.check(tool, { ticket }).action === "ask"
            );
          },
        });
        return ok("Изменения применены к проекту. Доступен откат.");
      } catch {
        return fail(
          "Не удалось безопасно применить изменения. Проверьте версию файлов, права и доступность отката. Не применяйте патч вручную.",
        );
      }
    },
  };
  return { propose, tool };
}
