import { randomUUID } from "node:crypto";
import type { Button } from "./buttons.ts";
import { filterTelegramText, safeReply } from "./files.ts";

interface Origin {
  binding: string;
  session: string;
  version: string;
  event: string;
  threadId?: number | undefined;
}
interface Book extends Origin {
  pages: string[];
  until: number;
}

/** Short-lived view only. A button is not a grant to read an earlier session. */
export class Answers {
  private readonly books = new Map<string, Book>();
  clear() {
    this.books.clear();
  }

  first(origin: Origin, raw: string, buttons: Button[]) {
    const text = filterTelegramText(raw);
    if (text.length <= 3400) return text;
    // The full source stays in the session journal. Bound both memory and keyboard size.
    if (text.length > 128 * 1024) return safeReply(text);
    const pages: string[] = [];
    let rest = text;
    while (rest.length > 3300) {
      const block = rest.slice(0, 3300);
      const line = block.lastIndexOf("\n");
      const blank = block.lastIndexOf(" ");
      const cut =
        line > 2000
          ? line + 1
          : blank > 2000
            ? blank + 1
            : /[\uD800-\uDBFF]$/.test(block)
              ? 3299
              : 3300;
      pages.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    pages.push(rest);
    const now = Date.now();
    for (const [key, book] of this.books) {
      if (book.until <= now || this.books.size >= 16) this.books.delete(key);
      else break;
    }
    const key = randomUUID().replaceAll("-", "");
    this.books.set(key, { ...origin, pages, until: now + 30 * 60_000 });
    buttons.push({ label: `Дальше · 2 из ${pages.length} ›`, data: `/answer ${key}.2` });
    return pages[0] ?? "";
  }

  read(
    arg: string,
    binding: string,
    threadId: number | undefined,
    visible: (item: Origin) => boolean,
  ) {
    const match = /^([0-9a-f]{32})\.([1-9]\d?)$/.exec(arg);
    if (!match) return;
    const [, key, page] = match;
    const book = key && this.books.get(key);
    const n = Number(page);
    if (
      !book ||
      book.binding !== binding ||
      book.threadId !== threadId ||
      book.until <= Date.now() ||
      n > book.pages.length ||
      !visible(book)
    )
      return;
    const buttons: Button[] = [];
    if (n > 1) buttons.push({ label: "‹ Назад", data: `/answer ${key}.${n - 1}`, row: "paging" });
    if (n < book.pages.length)
      buttons.push({
        label: `Дальше · ${n + 1} из ${book.pages.length} ›`,
        data: `/answer ${key}.${n + 1}`,
        row: "paging",
      });
    return { session: book.session, text: book.pages[n - 1] ?? "", buttons };
  }
}

/** Hide receipts, never the requested analysis or an explanation of an error. */
export function receiptOnly(answer: string, file?: { name: string; text?: string }) {
  let rest = answer;
  if (file) {
    if (file.text) rest = rest.replace(file.text, "");
    rest = rest.replace(file.name, "");
  }
  return !rest
    .toLowerCase()
    .replace(/```(?:text|txt)?/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .some(
      (word) =>
        word &&
        !/^(?:готово|я|создала?|создан|подготовила?|отправила?|отправлен|отправляю|прикрепила?|прикреплён|прикреплен|файл|текстовый|документ|вложение|вложении|во|текст|с|текстом|содержимым|и|в|вам|тебе|telegram|телеграм|here|is|your|file|sent|attached|done|the|text|document)$/u.test(
          word,
        ),
    );
}

/** Only an affirmative instruction enclosing the entire literal qualifies. */
export function literalAttachment(request: string, args: Record<string, unknown>) {
  if (
    typeof args.content !== "string" ||
    typeof args.filename !== "string" ||
    request.length > 4096
  )
    return false;
  const input = request.normalize("NFC").trim();
  if (
    /(?:^|[^\p{L}])(?:не|нет|нельзя|отмени|никогда|запрещаю|без|no|not|never|don['’]?t|cancel)(?!\p{L})/iu.test(
      input,
    )
  )
    return false;
  const name = args.filename.normalize("NFC").toLowerCase();
  const requestedName = input
    .match(/[\p{L}\p{N}_.-]+\.(?:txt|md|csv|tsv)(?!\p{L})/iu)?.[0]
    ?.toLowerCase();
  if (
    requestedName
      ? name !== requestedName
      : !/^(?:test|hello|text|message|note|greeting|тест|привет|текст|сообщение|заметка)\.txt$/u.test(
          name,
        )
  )
    return false;
  // Parse the two verbs separately. Never match a fragment from a longer request.
  const start =
    /^(?:пожалуйста,?\s+)?(?:можешь\s+)?(?:создай|создать|сделай|сделать|напиши|create|make)\s+([^:\n]{1,120}?)(?:напиши|написать|с текстом|с содержимым|with text|containing|write)\s+/iu;
  const end =
    /(?: и | and )(?:отправь|отправить|пришли|пришлите|перешли|скинь|вышли|прикрепи|send|attach)(?: (?:его|мне|сюда|it|to me)){0,2} ?[.?!]*$/iu;
  const head = start.exec(input);
  const tail = end.exec(input);
  if (
    !head ||
    !tail ||
    tail.index <= head[0].length ||
    !/(?:файл|документ|\.txt|\.csv|\.md|\.tsv|file|document)/iu.test(head[1] ?? "")
  )
    return false;
  const literal = input
    .slice(head[0].length, tail.index)
    .trim()
    .replace(/^(?:там|в нём|в нем)\s+/iu, "")
    .replace(/^[:—]\s*/u, "")
    .replace(/^(?:«(.+)»|"(.+)"|“(.+)”)$/u, "$1$2$3");
  const content = args.content.normalize("NFC");
  if (!literal.trim() || content.length > 1024) return false;
  if (content === literal) return true;
  // Allow natural capitalisation and commas in a short sentence, never elide a word.
  return (
    /^[\p{L} ]+$/u.test(literal) &&
    /^[\p{L} ,]+[.!?]?$/u.test(content) &&
    literal.toLowerCase() ===
      content
        .toLowerCase()
        .replace(/([.!?])$/u, "")
        .replace(/, /gu, " ")
  );
}

/** Translate file operations explicitly; never approve a truncated or redacted preview. */
export function decisionText({
  name,
  args,
  description,
}: {
  name: string;
  args: Record<string, unknown>;
  description: string;
}) {
  const path = args.file_path;
  if (typeof path === "string" && ["delete", "write_file", "edit_file"].includes(name)) {
    if (name === "delete") return `Удалить файл или папку «${path}»?`;
    if (name === "write_file" && typeof args.content === "string")
      return `Записать файл «${path}» целиком?\n\n${args.content}`;
    if (
      name === "edit_file" &&
      typeof args.old_string === "string" &&
      typeof args.new_string === "string"
    )
      return `${args.replace_all ? "Заменить все совпадения" : "Заменить фрагмент"} в «${path}»?\n\nБыло\n${args.old_string}\n\nСтанет\n${args.new_string}`;
  }
  if (name === "execute" && typeof args.command === "string")
    return `Выполнить команду?\n\n${args.command}`;
  return `${name} · ${description}`;
}
