/** Подмножество MessageEntity для sendMessage и editMessageText. */
type Style = "bold" | "italic";
type Entity = {
  type: Style | "code" | "pre" | "blockquote" | "text_link";
  offset: number;
  length: number;
  url?: string;
  language?: string;
};
type Message = { text: string; entities?: Entity[] };

const maxLength = 4096;
const maxEntities = 100;

function link(target: string): string | undefined {
  if (
    target.length > 2048 ||
    !/^https?:\/\/[^/?#]/i.test(target) ||
    /[\s\\<>\p{Cc}\p{Cf}]|%0[ad]/iu.test(target)
  )
    return;
  try {
    const url = new URL(target);
    if (url.hostname && !url.username && !url.password && url.href.length <= 2048) return url.href;
  } catch {
    // Неполный или некорректный URL оставляет только подпись.
  }
}

// Не принимаем фрагменты имён, путей и числовых выражений за выделение.
const before = /[\s([{«“"'—:;,!?]/u;
const after = /^[\s)\]}»”"'—:;,!?…*_\uFFFD\p{Extended_Pictographic}]/u;
const quote = /^ {0,3}>[ \t]/;
const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*([a-z0-9_.+#-]{0,32})[ \t]*$/i;

class Writer {
  text = "";
  entities: Entity[] = [];

  add(type: Entity["type"], start: number, end: number, extra?: string) {
    if (this.entities.length >= maxEntities) return;
    while (end > start && /\s/.test(this.text.charAt(end - 1))) end--;
    if (end <= start) return;
    this.entities.push({
      type,
      offset: start,
      length: end - start,
      ...(type === "text_link" && extra && { url: extra }),
      ...(type === "pre" && extra && { language: extra }),
    });
  }

  /** Смещения привязаны к границам фрагментов. Парные маркеры удаляем до подсчёта
   * UTF-16, непарные остаются буквальными. Между строками состояние не переносится. */
  inline(line: string, quoted: boolean) {
    const heading = /^ {0,3}#{1,6}[ \t]+(?=\S)/.exec(line);
    if (heading) line = line.slice(heading[0].length).replace(/[ \t]+#+[ \t]*$/, "");
    const chunks: string[] = [];
    const spans: { type: Style; from: number; to: number }[] = [];
    const literals: { index: number; url?: string }[] = [];
    const open: { marker: string; index: number }[] = [];
    const tokens = /\\[`*_[\]]|`+|!?\[([^[\]]+)\]\(((?:[^()]|\([^()]*\))*)\)|\*+|_+/g;
    let pos = 0;
    let escaped = "";
    for (let match = tokens.exec(line); match; match = tokens.exec(line)) {
      const [token, label, target] = match;
      const start = match.index;
      chunks.push(line.slice(pos, start));
      pos = tokens.lastIndex;
      if (token.startsWith("\\")) {
        // В C:\src\_name и src\*.ts обратный слеш разделяет части пути.
        if (token === escaped || !start || before.test(line.charAt(start - 1))) {
          chunks.push(token.slice(1));
          escaped = token === escaped ? "" : token;
        } else chunks.push(token);
      } else if (token.startsWith("`")) {
        // Сравниваем серии целиком, чтобы не принять часть длинной серии за конец кода.
        const ticks = /`+/g;
        ticks.lastIndex = pos;
        let closing = ticks.exec(line);
        while (closing && closing[0] !== token) closing = ticks.exec(line);
        const code = closing ? line.slice(pos, closing.index) : "";
        if (!code.trim()) {
          chunks.push(token);
          continue;
        }
        if (!quoted) literals.push({ index: chunks.length });
        chunks.push(code);
        pos = ticks.lastIndex;
        tokens.lastIndex = pos;
      } else if (label !== undefined && target !== undefined) {
        const url = link(target);
        if (url && !quoted && !token.startsWith("!") && label.trim())
          literals.push({ index: chunks.length, url });
        chunks.push(quoted && url ? `${label} (${url})` : label);
      } else {
        const left = line.charAt(start - 1);
        const right = line.charAt(pos);
        const top = open.at(-1);
        const parent = open.at(-2);
        const canClose =
          !right ||
          after.test(line.slice(pos, pos + 2)) ||
          (right === "." && !/[\p{L}\p{N}_]/u.test(line.charAt(pos + 1)));
        // В **тексте с *курсивом*** один маркер закрывает оба уровня.
        const pair = top && parent && token.length === 3 && top.marker + parent.marker === token;
        if ((top?.marker === token || pair) && canClose && !/\s/.test(left)) {
          for (const { marker, index } of open.splice(pair ? -2 : -1)) {
            chunks[index] = "";
            const range = { from: index, to: chunks.length };
            if (marker.length >= 2 && !heading) spans.push({ type: "bold", ...range });
            if (marker.length !== 2) spans.push({ type: "italic", ...range });
          }
        } else {
          const glob = token.startsWith("*") && /^[./\\]\*/.test(line.slice(pos, pos + 2));
          if (
            token.length <= 3 &&
            (!left || before.test(left)) &&
            right &&
            !/\s/.test(right) &&
            !glob
          )
            open.push({ marker: token, index: chunks.length });
          chunks.push(token);
        }
      }
    }
    chunks.push(line.slice(pos));
    const offsets = [this.text.length];
    for (const chunk of chunks) {
      this.text += chunk;
      offsets.push(this.text.length);
    }
    for (const { index, url } of literals)
      this.add(url ? "text_link" : "code", offsets[index] ?? 0, offsets[index + 1] ?? 0, url);

    // Telegram не разрешает пересечение стилей с кодом.
    if (heading) spans.push({ type: "bold", from: 0, to: chunks.length });
    for (const { type, from, to } of spans) {
      if (this.entities.length >= maxEntities) break;
      let start = offsets[from] ?? 0;
      for (const { index, url } of literals) {
        if (index >= to) break;
        if (url || index < from) continue;
        this.add(type, start, offsets[index] ?? 0);
        start = offsets[index + 1] ?? start;
      }
      this.add(type, start, offsets[to] ?? start);
    }
  }
}

function blocks(out: Writer, input: string) {
  const lines = input.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (i) out.text += "\n";
    const line = lines[i] ?? "";
    const start = out.text.length;
    const block = fence.exec(line);
    const marker = block?.[1];
    if (marker) {
      let end = i + 1;
      while (end < lines.length && lines[end]?.trim() !== marker) end++;
      if (end === lines.length) {
        out.text += lines.slice(i).join("\n");
        break;
      }
      const code = lines.slice(i + 1, end).join("\n");
      if (code.trim()) {
        out.text += code;
        out.add("pre", start, out.text.length, block?.[2]);
      } else out.text += lines.slice(i, end + 1).join("\n");
      i = end;
    } else if (quote.test(line)) {
      out.inline(line.replace(quote, ""), true);
      while (quote.test(lines[i + 1] ?? "")) {
        out.text += "\n";
        out.inline((lines[++i] ?? "").replace(quote, ""), true);
      }
      out.add("blockquote", start, out.text.length);
    } else out.inline(line, false);
  }
}

/** Преобразует уже проверенный текст ответа или истории. Не требует parse_mode. */
export function formatTelegram(
  text: string,
  layout: "answer" | "menu" | "history" = "answer",
): Message {
  // Вход тоже ограничен: служебные маркеры и адреса могут исчезнуть при разборе.
  const input = text
    .slice(0, maxLength * 2)
    .toWellFormed()
    .replace(/\r\n?/g, "\n");
  const out = new Writer();
  // В готовой странице history-menu метки авторов уже отделены от содержимого.
  // Оставляем их за пределами Markdown, даже если код в предыдущей реплике обрезан.
  if (layout === "menu") {
    // Названия проектов и чатов могут сами содержать разметку.
    out.text = input;
    out.add("bold", 0, input.split("\n", 1)[0]?.length ?? 0);
    return out.entities.length ? { text: input, entities: out.entities } : { text: input };
  }
  const parts = /^История · /mu.test(input) ? input.split(/^((?:Вы|Луна) — )/mu) : [input];
  for (const [i, part] of parts.entries()) {
    if (layout === "history" && i === 0 && part.startsWith("История · ")) {
      out.text = part;
      out.add("bold", 0, part.split("\n", 1)[0]?.length ?? 0);
      continue;
    }
    if (i % 2) {
      const from = out.text.length;
      out.text += part;
      if (layout === "history") out.add("bold", from, from + part.indexOf(" "));
      continue;
    }
    const start = out.text.length;
    const count = out.entities.length;
    blocks(out, part);
    // Снятие разметки не должно создавать новые метки авторов.
    if (parts.length > 1 && /\n[ \t]*(?:Вы|Луна) —/u.test(out.text.slice(start))) {
      out.text = out.text.slice(0, start) + part;
      out.entities.length = count;
    }
  }

  if (!out.text.trim()) out.text = input;
  if (out.text.length > maxLength || text.length > maxLength * 2) {
    let end = Math.min(out.text.length, maxLength - 1);
    if (!out.text.slice(0, end).isWellFormed()) end--;
    out.text = `${out.text.slice(0, end)}…`;
    out.entities = out.entities.filter((entity) => {
      if (entity.offset + entity.length > end)
        entity.length = out.text.slice(entity.offset, end).trimEnd().length;
      return entity.length > 0;
    });
  }
  if (!out.entities.length) return { text: out.text };
  out.entities.sort(
    (a, b) =>
      a.offset - b.offset ||
      b.length - a.length ||
      Number(b.type === "blockquote") - Number(a.type === "blockquote"),
  );
  return { text: out.text, entities: out.entities };
}
