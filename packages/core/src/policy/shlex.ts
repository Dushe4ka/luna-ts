/** Ошибка разбора с текстом Python `shlex` (`ValueError`). */
export class ShlexError extends Error {
  override name = "ShlexError";
}

const WHITESPACE = " \t\r\n";

/** `shlex.split(text, comments=False, posix=True)`: слова shell с POSIX-кавычками. */
export function shlexSplit(text: string): string[] {
  const out: string[] = [];
  let token: string | null = null;
  let state: "ws" | "word" | "single" | "double" = "ws";
  for (let i = 0; i < text.length; ) {
    const ch = text[i] as string;
    if (state === "single") {
      if (ch === "'") state = "word";
      else token += ch;
      i++;
      continue;
    }
    if (state === "double") {
      if (ch === '"') {
        state = "word";
        i++;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= text.length) throw new ShlexError("No escaped character");
        const next = text[i + 1] as string;
        // в двойных кавычках `\` экранирует только `"` и сам `\`
        token += next === '"' || next === "\\" ? next : ch + next;
        i += 2;
        continue;
      }
      token += ch;
      i++;
      continue;
    }
    if (WHITESPACE.includes(ch)) {
      if (state === "word" && token !== null) out.push(token);
      token = null;
      state = "ws";
      i++;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= text.length) throw new ShlexError("No escaped character");
      token = (token ?? "") + (text[i + 1] as string);
      state = "word";
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      token = token ?? "";
      state = ch === "'" ? "single" : "double";
      i++;
      continue;
    }
    token = (token ?? "") + ch;
    state = "word";
    i++;
  }
  if (state === "single" || state === "double") throw new ShlexError("No closing quotation");
  if (token !== null) out.push(token);
  return out;
}

/** Python `shlex._find_unsafe`: всё, кроме `[\w@%+=:,./-]` в ASCII. */
const UNSAFE = /[^\w@%+=:,./-]/;

/** Python `shlex.quote`: слово shell, которое оболочка прочтёт ровно как `s`. */
export function shlexQuote(s: string): string {
  if (!s) return "''";
  if (!UNSAFE.test(s)) return s;
  return `'${s.replaceAll("'", `'"'"'`)}'`;
}
