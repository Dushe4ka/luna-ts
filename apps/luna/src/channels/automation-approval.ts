import { approvalInput, type StepApproval, stepApprovalTicket } from "@luna/protocol";
import type { StepApprovals } from "../server/automation/approval.ts";
import { safeReply } from "./files.ts";
import { type Button, shortTitle } from "./menu.ts";

type Edits = Record<string, string | number | boolean>;
export type ApprovalChoice = {
  action: "show" | "approve" | "reject" | "edit" | "fill";
  sessionId: string;
  automationId: string;
  requestId: string;
  revision: number;
  edits: Edits;
  field?: string;
};

export function approvalEntry(request: StepApproval): ApprovalChoice {
  const { sessionId, automationId, requestId, revision } = request;
  return { action: "show", sessionId, automationId, requestId, revision, edits: {} };
}

/** Ручная команда может лишь подготовить правку. Решение всегда приходит с отдельной кнопки. */
export function approvalEdit(arg: string) {
  const match = /^fill-([a-f0-9-]{36})\s+(.{1,2048})$/u.exec(arg);
  return match?.[1] && match[2] ? { token: match[1], value: match[2] } : null;
}

export function approvalMenu(
  approvals: StepApprovals,
  telegram: Parameters<StepApprovals["telegramQueue"]>[0],
  choice: ApprovalChoice,
  input: string | undefined,
  visible: (text: string) => boolean,
  button: (choice: ApprovalChoice, label: string) => Button,
) {
  const { action, sessionId, automationId, requestId, revision } = choice;
  const [request] = approvals.list(sessionId, automationId, telegram, 1, requestId);
  if (!request || request.revision !== revision || (action === "fill") !== (input !== undefined))
    throw Error("approval_changed");
  const edits = { ...choice.edits };
  const field = request.fields.find((f) => f.name === choice.field && f.editable);
  const back = { label: "‹ Автоматизации", data: "/automations" };
  const local = { text: "Откройте запрос в Luna на компьютере.", buttons: [back] };
  const show = { ...approvalEntry(request), edits };
  const cancel = () => button(show, "‹ К запросу");
  if (input !== undefined) {
    if (!field) throw Error("approval_changed");
    const value = approvalInput(field.type, input);
    if (value === undefined || !visible(input))
      return {
        text: "Проверьте значение поля или измените его на компьютере.",
        buttons: [cancel()],
      };
    edits[field.name] = value;
  }
  if (action === "edit" && field) {
    const fill = button({ ...choice, action: "fill" }, "");
    const type = { string: "текст", number: "число", boolean: "да или нет" }[field.type];
    return {
      text: `Поле «${field.name}» · ${type}. Скопируйте команду и добавьте новое значение через пробел.\n${fill.data.replace("/automations ", "/automations fill-")}\nПравку нужно будет подтвердить отдельно.`,
      buttons: [cancel()],
    };
  }
  const lines = [request.prompt];
  const buttons: Button[] = [];
  let ready = true;
  if (!visible(request.prompt)) return local;
  for (const f of request.fields) {
    const value = Object.hasOwn(edits, f.name) ? edits[f.name] : f.value;
    const text = typeof value === "boolean" ? (value ? "Да" : "Нет") : String(value ?? "");
    if (!visible(text) || !visible(f.name)) return local;
    if (!text.trim()) ready = false;
    lines.push(
      `${f.name} · ${text || "Заполните поле"}${Object.hasOwn(edits, f.name) ? " (изменено)" : ""}`,
    );
    if (f.editable)
      buttons.push(
        button(
          { ...show, action: "edit", field: f.name },
          shortTitle(`Изменить · ${f.name}`, "Изменить"),
        ),
      );
  }
  lines.push(
    `Версия ${request.version} · до ${new Date(request.expiresAt).toISOString().replace("T", " ").slice(0, 19)} UTC`,
  );
  const text = lines.join("\n");
  if (safeReply(text) !== text || text.length > 3000) return local;
  if (action === "approve" || action === "reject") {
    const ticket = stepApprovalTicket(request);
    approvals.decide(
      sessionId,
      automationId,
      action === "approve"
        ? { ...ticket, decision: "approve", edits }
        : { ...ticket, decision: "reject" },
      telegram,
    );
    return {
      text: action === "approve" ? "Данные одобрены." : "Запрос отклонён.",
      buttons: [back],
    };
  }
  if (ready) buttons.push(button({ ...show, action: "approve" }, "Одобрить"));
  buttons.push(button({ ...show, action: "reject" }, "Отклонить"), back);
  return { text, buttons };
}
