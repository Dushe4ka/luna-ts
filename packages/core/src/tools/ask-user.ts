import { type ApprovalRequest, UserQuestion } from "@luna/protocol";
import { z } from "zod";
import { untilAborted } from "../util/abort.ts";
import { WITHDRAW } from "../util/turnctl.ts";
import { defineTool, fail, ok } from "./base.ts";

const Answer = z.strictObject({
  answers: z.array(z.string().trim().min(1).max(4000)).min(1).max(7),
});

/** Общий транспорт с подтверждениями, отдельная семантика ответа без выдачи прав. */
export const askUser = defineTool({
  name: "ask_user",
  description:
    "Call alone for one question. Offer up to six distinct options or none. " +
    "Set multiple for multi-select. Allow free text. Never ask for secrets or approvals.",
  params: UserQuestion,
  async run(question, { session, callId, signal, emit }) {
    if (!session) return fail("ask_user requires an interactive session");
    const request: ApprovalRequest = {
      call_id: callId,
      name: "ask_user",
      args: question,
      description: question.question,
      suggested_rule: "",
    };
    const expected = session.expectDecision(callId);
    try {
      emit({ event: "approval_needed", value: { action_requests: [request] } });
      const decision = await untilAborted(expected, signal);
      if (decision.type === "reject") return ok('{"skipped":true}', "Вопрос пропущен");
      if (decision.type !== "edit" || decision.always)
        return fail("ask_user expects an answer or a skip, never permission");
      const parsed = Answer.safeParse(decision.args);
      if (!parsed.success) return fail("Invalid ask_user answer");
      const { answers } = parsed.data;
      if (
        (!question.multiple && answers.length > 1) ||
        new Set(answers).size !== answers.length ||
        answers.filter((answer) => !question.options.includes(answer)).length > 1
      )
        return fail("Invalid ask_user selection");
      return ok(JSON.stringify({ answers }), "Ответ получен");
    } finally {
      session[WITHDRAW](callId);
    }
  },
});
