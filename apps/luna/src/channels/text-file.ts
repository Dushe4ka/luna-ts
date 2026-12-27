import { randomUUID } from "node:crypto";
import { fail, jsonTool, ok, Rules, type Session, type Tool } from "@luna/core";
import type { ServerState } from "../server/app.ts";
import { textScanner } from "./attachment.ts";
import {
  type FileApproval,
  filterTelegramText,
  permissionFiles,
  registerFileApproval,
  SEND_LIMIT,
  type SendFile,
  safeName,
  type TelegramPolicy,
} from "./files.ts";

// Аргументы инструмента остаются в журнале диалога. Не вкладываем в них большие файлы проекта.
const TEXT_LIMIT = 256 * 1024;
const blocked = "Не удалось подготовить вложение. Проверьте имя, содержимое и права отправки.";

interface Draft {
  session: Session;
  filename: string;
  content: string;
  approval: FileApproval;
}

/** Только текст из вызова модели. Имя служит подписью вложения и никогда не открывается как путь. */
export function textFileTool(
  state: Pick<ServerState, "env" | "trustCheck">,
  root: string,
  project: boolean,
  policy: TelegramPolicy,
  allowed: () => boolean,
  sendFile: SendFile,
  budget: { requests: number },
): Tool {
  const pending = new Map<string, Draft>();
  const tool: Tool = {
    ...jsonTool({
      name: "send_text_file",
      description:
        "Create a new UTF-8 text attachment in memory and send it to this Telegram chat after confirmation. Use only on explicit request. Provide the full content (up to 256 KiB) and a simple filename ending in .txt, .md, .csv or .tsv. No disk access. Never pass a path or encoded binary.",
      properties: { filename: { type: "string" }, content: { type: "string" } },
      required: ["filename", "content"],
      mutating: true,
      describe: () => "Создать и отправить текстовый файл",
      async run({ filename, content }, ctx) {
        const token = ctx.operationRevision;
        const draft = token && pending.get(token);
        if (token) pending.delete(token);
        if (
          !draft ||
          draft.session !== ctx.session ||
          !draft.approval.call ||
          draft.approval.call !== ctx.callId ||
          draft.filename !== filename ||
          draft.content !== content
        )
          return fail("Подтвердите отправку файла в Telegram.");
        const canSend = () => !ctx.signal.aborted && !!permission(draft.filename);
        if (!canSend()) return fail(blocked);
        try {
          if (
            await sendFile(
              { name: draft.filename, bytes: Buffer.from(draft.content, "utf8") },
              canSend,
              ctx.signal,
            )
          )
            return ok("Файл отправлен в Telegram.");
        } catch {
          // Не возвращаем модели ошибки транспорта и не повторяем неопределённую доставку.
        }
        return fail("Доставка файла не подтверждена. Не повторяйте отправку автоматически.");
      },
    }),
    reviewOperation(session, { filename, content }) {
      if (budget.requests >= SEND_LIMIT) throw Error("Достигнут лимит отправок за ход.");
      if (
        session.workdir !== root ||
        typeof filename !== "string" ||
        // Запятая допустима в названии текста, для проверки служебных имён это разделитель.
        !safeName(filename.replaceAll(",", " ")) ||
        !/\.(?:txt|md|csv|tsv)$/i.test(filename) ||
        typeof content !== "string" ||
        !content.trim() ||
        !content.isWellFormed()
      )
        throw Error(blocked);
      const rules = permission(filename);
      if (!rules) throw Error(blocked);
      const size = Buffer.byteLength(content);
      if (size > TEXT_LIMIT) throw Error("Текст нового вложения превышает 256 КиБ.");
      if (filterTelegramText(content) !== content) throw Error(blocked);
      textScanner()(Buffer.from(content), true);
      const revision = randomUUID();
      const approval = registerFileApproval(session);
      const args = { file_path: filename, filename };
      // A local rule asking for confirmation also applies to an in-memory document.
      approval.fromRequest = !["send_file", tool.name].some(
        (name) => policy.rules.match(name, args) === "ask" || rules.match(name, args) === "ask",
      );
      pending.set(revision, {
        session,
        filename,
        content,
        approval,
      });
      budget.requests++;
      const preview = content.replace(/\s+/g, " ").trim();
      const sample = preview.length > 160 ? `${preview.slice(0, 160).toWellFormed()}…` : preview;
      return {
        revision,
        description: `Создать и отправить в Telegram файл «${filename}» (${size} байт)?\n\n${sample}`,
      };
    },
  };

  function permission(filename: string) {
    try {
      if (!allowed() || policy.planning || (project && state.trustCheck?.(root) !== true))
        return false;
      const args = { file_path: filename, filename };
      const rules = Rules.load(permissionFiles(state, root, project));
      rules.foldCase =
        policy.rules.foldCase || process.platform === "darwin" || process.platform === "win32";
      return (
        policy.check(tool, { filename }).action === "ask" &&
        rules.match("send_file", args) !== "deny" &&
        rules.match(tool.name, args) !== "deny" &&
        rules
      );
    } catch {
      return false;
    }
  }
  return tool;
}
