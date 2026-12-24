import { createHash } from "node:crypto";
import {
  type AnswerSources,
  type Citation,
  type Message,
  markerPattern,
  messageText,
  resultText,
  type SourceRef,
  type ViewedSource,
} from "@luna/protocol";
import type { SourceLedger } from "./sources.ts";

// Не разворачиваем произвольные числа из ответа в неограниченный список.
function markers(token: string): string[] {
  if (!markerPattern.test(token)) return [];
  const limit = 32;
  if (token.includes(",")) {
    const list = token.split(",").map((id) => id.trim());
    return list.length <= limit ? [...new Set(list)] : [];
  }
  const [first, last] = token.split(/[-–—]/);
  if (!first || !last) return [token];
  const from = Number(first.slice(1));
  const to = Number(last.trim().replace(/^S/, ""));
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from || to - from >= limit)
    return [];
  return Array.from({ length: to - from + 1 }, (_, i) => `S${from + i}`);
}

// Только соседние ячейки одной версии и одной записи можно открыть одной ссылкой.
function targets(ids: string[], ledger: SourceLedger, visible?: ReadonlySet<string>) {
  const groups: { key: string; ref: SourceRef }[] = [];
  for (const id of ids) {
    if (visible && !visible.has(id)) return [];
    const ref = ledger.resolve(id);
    if (!ref) return [];
    const prev = groups.at(-1);
    const a = prev?.ref.locator,
      b = ref.locator;
    if (
      prev &&
      a?.kind === "record" &&
      b.kind === "record" &&
      a.row === b.row &&
      (a.endColumn ?? a.column) + 1 === b.column &&
      prev.ref.revision === ref.revision &&
      prev.ref.ocr === ref.ocr &&
      JSON.stringify(prev.ref.origin) === JSON.stringify(ref.origin) &&
      JSON.stringify(a.reading) === JSON.stringify(b.reading)
    ) {
      a.endColumn = b.endColumn ?? b.column;
      prev.key += `,${id}`;
      prev.ref.fragmentHash = createHash("sha256")
        .update(JSON.stringify([prev.ref.fragmentHash, ref.fragmentHash]))
        .digest("hex");
    } else groups.push({ key: id, ref });
  }
  return groups;
}

// Offsets deliberately refer to the original UTF-16 string, before Markdown rendering.
export function bindCitations(
  text: string,
  ledger: SourceLedger,
  visible?: ReadonlySet<string>,
  sources?: Map<string, SourceRef>,
): Citation[] {
  const out: Citation[] = [];
  const ids = new Map<string, string>();
  let fence = "",
    inline = 0;
  for (const match of text.matchAll(
    /^ {0,3}(?:`{3,}|~{3,})[^\n]*|\\.|\x60+|\[(S[1-9][\dS, \t–—-]{0,254})\]/gm,
  )) {
    const part = match[0];
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(part)) {
      const run = part.trimStart().match(/^(?:`+|~+)/)?.[0] ?? "";
      if (!fence) {
        fence = run;
        inline = 0;
      } else if (run.startsWith(fence) && part.trim() === run) fence = "";
      continue;
    }
    if (fence) continue;
    if (part.startsWith("`")) {
      if (!inline || inline === part.length) inline = inline ? 0 : part.length;
      continue;
    }
    const marker = match[1],
      start = match.index,
      end = start + part.length;
    if (!marker || inline || text[start - 1] === "!" || text[end] === "(" || text[end] === ":")
      continue;
    const prev = out.at(-1);
    if (prev?.marker === marker && !text.slice(prev.end, start).trim()) continue;
    for (const { key, ref } of targets(markers(marker), ledger, visible)) {
      const sourceId = ids.get(key) ?? crypto.randomUUID();
      ids.set(key, sourceId);
      sources?.set(sourceId, ref);
      const { displayName, locator, ocr } = ref;
      out.push({ marker, start, end, sourceId, displayName, locator, ...(ocr ? { ocr } : {}) });
    }
  }
  return out;
}

export interface TurnEvidence {
  initial: ReadonlySet<string>;
  userText: string;
  calls: Set<string>;
  citedFiles?: Set<string>;
}

type Details = AnswerSources & { sources?: { sourceId: string; ref: SourceRef }[] };
const reads = new Set(["read_attachment", "search_documents", "read_file", "grep"]);
// Только фактически прочитанные фрагменты. Имена из ответа не являются путями.
// Для перехода без метки ищем дословную цитату или идентификатор в проверенном
// фрагменте. При неоднозначности открываем сам файл без подсветки.
function excerptTarget(
  ref: SourceRef,
  content: string,
  offset: number,
  answer: string,
  codes: Set<string>,
  tool?: string,
): SourceRef | null | undefined {
  const { locator, origin } = ref;
  const readRange = tool === "read_file" && locator.kind === "lines";
  if (locator.kind === "image" && !ref.ocr) return;
  const count = readRange ? locator.end - locator.start + 1 : 1;
  const rows = content.slice(offset, offset + (count > 1 ? 30000 : 4096)).split(/\r\n?|\n/, count);
  if (rows.length !== count) return;
  if (readRange) {
    for (let i = 0; i < rows.length; i++) {
      const numbered = /^ *(\d+)\t(.*)$/u.exec(rows[i] ?? "");
      if (!numbered || Number(numbered[1]) !== locator.start + i) return;
      rows[i] = numbered[2] ?? "";
    }
  } else if (tool === "grep" && locator.kind === "lines" && origin.kind === "project") {
    const prefix = `${origin.path}:${locator.start}:`;
    if (!rows[0]?.startsWith(prefix)) return;
    rows[0] = rows[0].slice(prefix.length);
  } else if (tool === "search_documents") {
    try {
      const text = JSON.parse(rows[0] ?? "").text;
      if (typeof text !== "string") return;
      rows[0] = text;
    } catch {
      return;
    }
  }
  let index = -1;
  for (const [i, row] of rows.entries()) {
    const clean = row.trim();
    if (
      (clean.length >= 12 && answer.includes(clean)) ||
      (codes.size && clean.match(identifier)?.some((code) => codes.has(code)))
    ) {
      if (index !== -1) return null;
      index = i;
    }
  }
  if (index < 0) return;
  const raw = rows.join("\n");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  if (
    hash(raw) !== ref.fragmentHash &&
    hash(raw.replace(/［(?=S\d+\])/g, "[")) !== ref.fragmentHash
  )
    return null;
  if (!readRange || count === 1) return ref;
  const line = locator.start + index;
  return {
    ...ref,
    locator: { kind: "lines", start: line, end: line },
    fragmentHash: hash(rows[index] ?? ""),
  };
}
const identifier = /\b[A-Za-z]{2,16}[-_]\d{2,16}\b/g;
type SeenFile = { ref: SourceRef; match?: SourceRef | null };
function fileKey(ref: SourceRef) {
  return JSON.stringify([ref.origin, ref.revision]);
}

/** Bind only the final request that was actually accepted after retries. */
export function sourceDetails(
  body: string,
  ledger: SourceLedger,
  messages: readonly Message[],
  turn?: TurnEvidence,
  final = true,
): Details {
  const result: Details =
    final && ledger.coverage ? { coverage: structuredClone(ledger.coverage) } : {};
  if (!ledger.resolve("S1")) return result;
  const visible = new Set<string>();
  const viewed = new Map<string, SeenFile>();
  const codes = new Set(final ? body.match(identifier) : []);
  function collect(text: string, hasImage: boolean, tool?: string) {
    if (tool === "read_attachment") {
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed?.text !== "string") return;
        text = parsed.text;
      } catch {
        return;
      }
    }
    for (const m of text.matchAll(/\[(S[1-9]\d*)\] (?=\S|\s+\S)/g)) {
      const id = m[1];
      if (!id || visible.has(id) || (!tool && turn && !turn.initial.has(id))) continue;
      const ref = ledger.resolve(id);
      if (!ref || (ref.locator.kind === "image" && !ref.ocr && !hasImage)) continue;
      visible.add(id);
      if (!final || !body) continue;
      const key = fileKey(ref);
      const file: SeenFile = viewed.get(key) ?? { ref };
      viewed.set(key, file);
      if (file.match === null) continue;
      const offset = m.index + m[0].length;
      const hit = excerptTarget(ref, text, offset, body, codes, tool);
      if (
        hit === null ||
        (hit && file.match && JSON.stringify(file.match.locator) !== JSON.stringify(hit.locator))
      )
        file.match = null;
      else if (hit) file.match = hit;
    }
  }
  for (const message of messages) {
    if (message.role === "user" && (!turn || turn.initial.size)) {
      const text = messageText(message);
      if (!turn || text === turn.userText)
        collect(
          text,
          message.content.some((b) => b.type === "image"),
        );
    }
    if (message.role === "tool")
      for (const block of message.content) {
        if (
          block.type !== "tool_result" ||
          block.is_error ||
          !reads.has(block.name ?? "") ||
          (turn && !turn.calls.has(block.call_id))
        )
          continue;
        collect(
          resultText(block),
          block.content.some((b) => b.type === "image"),
          block.name,
        );
      }
  }
  ledger.visible = visible;
  if (!body) return {};
  const sources = new Map<string, SourceRef>();
  const citations = bindCitations(body, ledger, visible, sources);
  if (citations.length) result.citations = citations;
  // В чате видны все фрагменты с цитатами этого хода. Не дублируем их
  // в «Просмотрено». Одноимённые файлы и другие версии остаются доступны.
  for (const ref of sources.values()) {
    const key = fileKey(ref);
    viewed.delete(key);
    turn?.citedFiles?.add(key);
  }
  if (viewed.size && turn?.citedFiles) {
    for (const key of turn.citedFiles) viewed.delete(key);
  }
  if (viewed.size) {
    const files: ViewedSource[] = [];
    for (const { ref, match } of viewed.values()) {
      const sourceId = crypto.randomUUID();
      const target = match ?? ref;
      sources.set(sourceId, target);
      files.push({
        sourceId,
        displayName: target.displayName,
        ...(match ? { locator: match.locator } : {}),
        ...(target.ocr ? { ocr: true } : {}),
      });
    }
    result.viewedSources = files;
    result.viewed = files.map((f) => f.displayName);
  }
  if (!sources.size) return result;
  return {
    ...result,
    sources: [...sources].map(([sourceId, ref]) => ({ sourceId, ref })),
  };
}
