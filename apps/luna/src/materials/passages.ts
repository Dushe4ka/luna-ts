import { createHash } from "node:crypto";
import {
  type Agent,
  escapeSourceMarkers,
  estimateTokens,
  lookup,
  type MaterialSegment,
  pyLen,
  pySlice,
  type Session,
  type SourceLedger,
  type TurnCapabilities,
} from "@luna/core";
import {
  csvRecords,
  detectSeparator,
  MaterialReading,
  type Message,
  SourceLocator,
} from "@luna/protocol";

/** Только имя для модели и ссылки. Введённый при загрузке путь не является адресом. */
export function attachmentName(name: string): string {
  const base = name
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/[\p{C}\p{Zl}\p{Zp}:]/gu, " ")
    .trim();
  return base && base !== "." && base !== ".." ? escapeSourceMarkers(base) : "attachment";
}

/** Настройки принадлежат принятому сообщению, включая его копию в форке. */
export function acceptedReading(
  session: Session | undefined,
  id: string,
): MaterialReading | undefined {
  if (!session) return;
  for (const { type, payload } of session.records()) {
    if (type !== "user" || !Array.isArray(payload.materials)) continue;
    const item = payload.materials.find((m) => m?.id === id && m.sessionId === session.id);
    if (item) return MaterialReading.safeParse(item.reading).data;
  }
}

/** Та же оценка, что у компактора. Запрос только собирается локально. */
export function attachmentBudget(
  agent: Agent,
  session: Session,
  pending?: Message,
  turn: TurnCapabilities = {},
): number {
  const { provider, model, modelOverrides } = agent;
  const request = agent.request(session, { turn });
  const known = session.state.get(`context_window:${JSON.stringify([provider.name, model])}`);
  const catalog = lookup(model, modelOverrides, null, provider.name).contextWindow;
  const window = typeof known === "number" ? Math.min(known, catalog) : catalog;
  const used = estimateTokens(
    pending ? { ...request, messages: [...request.messages, pending] } : request,
  );
  // Оставляем место для вызова read_attachment и его сокращённого результата.
  const continuation = 256;
  return Math.max(0, window - used - (request.maxTokens ?? 0) - continuation) * 4;
}

export interface Passage {
  locator: SourceLocator;
  text: string;
}

// raw сохраняет кавычки, разделители и CRLF для продолжения по исходному смещению.
// Поиск использует значение поля, совпадающее с текстом в просмотре.
interface Piece {
  raw: string;
  locator?: SourceLocator;
  value?: string;
  status?: string;
  error?: unknown;
}

type Cell = Extract<SourceLocator, { kind: "cell" }>;

function cellLocator(key: string): Cell | undefined {
  // Старый формат sheet:имя!адрес. Само имя тоже может содержать «!».
  const match = /^cell:([^:]+):(.+)$/s.exec(key);
  const legacy = match ? null : /^sheet:(.+)!([^!]+)$/s.exec(key);
  if (!match && !legacy) return;
  const sheet = match ? match[2] : legacy?.[1];
  const cell = match ? match[1] : legacy?.[2];
  const result = SourceLocator.safeParse({ kind: "cell", sheet, cell });
  if (result.success && result.data.kind === "cell") return result.data;
}

function pageQuote(locator: SourceLocator, text: string): SourceLocator {
  if (locator.kind !== "page") return locator;
  const quote = text
    .trim()
    .slice(0, 256)
    .replace(/[\ud800-\udbff]$/, "");
  return quote ? { ...locator, quote } : locator;
}

export function tableReading(segment: MaterialSegment): MaterialReading | undefined {
  const [kind, encoding] = segment.locator.split(":");
  if (kind !== "csv" && kind !== "tsv") return;
  if (
    encoding !== "utf-8" &&
    encoding !== "utf-16le" &&
    encoding !== "utf-16be" &&
    encoding !== "windows-1251"
  )
    return;
  return { encoding, separator: detectSeparator(segment.text, kind === "tsv"), header: true };
}

function* tablePieces(text: string, reading: MaterialReading): Generator<Piece> {
  let row = 0;
  let position = 0;
  try {
    for (const { cells, starts, end } of csvRecords(text, reading.separator)) {
      row++;
      for (const [index, start] of starts.entries()) {
        if (position < start) yield { raw: text.slice(position, start) };
        position = (starts[index + 1] ?? end + 1) - 1;
        yield {
          raw: text.slice(start, position),
          value: cells[index] ?? "",
          locator: { kind: "record", row, column: index + 1, reading },
        };
      }
    }
  } catch (error) {
    // Для окна исходный текст остаётся доступен, поиск должен сообщить о пропуске.
    yield { raw: text.slice(position), error };
    return;
  }
  if (position < text.length) yield { raw: text.slice(position) };
}

function* pieces(segment: MaterialSegment, reading?: MaterialReading): Generator<Piece> {
  const { locator: key, text: raw } = segment;
  if (key === "text" || key.startsWith("csv:") || key.startsWith("tsv:")) {
    const settings = reading ?? tableReading(segment);
    if (settings) return yield* tablePieces(raw, settings);
    let start = 0;
    let line = 1;
    for (const match of raw.matchAll(/\r\n?|\n/g)) {
      if (match.index > start)
        yield {
          raw: raw.slice(start, match.index),
          locator: { kind: "lines", start: line, end: line },
        };
      yield { raw: match[0] };
      line++;
      start = match.index + match[0].length;
    }
    if (start < raw.length)
      yield { raw: raw.slice(start), locator: { kind: "lines", start: line, end: line } };
    return;
  }
  const parts = key.split(":");
  const n = Number(parts[1]);
  if (Number.isSafeInteger(n) && n > 0) {
    if (parts[0] === "page" && parts[2] === "no_text") {
      yield { raw: "", status: `[page ${n}: no text]` };
      return;
    }
    if (parts.length === 2) {
      if (parts[0] === "page") return yield { raw, locator: { kind: "page", page: n } };
      if (parts[0] === "paragraph")
        return yield { raw, locator: { kind: "paragraph", paragraph: n } };
      if (parts[0] === "slide") return yield { raw, locator: { kind: "slide", slide: n } };
    }
    const row = Number(parts[3]);
    if (
      parts.length === 4 &&
      parts[0] === "table" &&
      parts[2] === "row" &&
      Number.isSafeInteger(row) &&
      row > 0
    )
      return yield { raw, locator: { kind: "table", table: n, row } };
  }
  const cell = cellLocator(key);
  yield cell ? { raw, locator: cell } : { raw };
}

/** Без миграции индекса D6. Неподтверждённые адреса не дают ссылок. */
export function* passages(
  segments: readonly MaterialSegment[],
  reading?: MaterialReading,
): Generator<Passage> {
  for (const segment of segments) {
    for (const piece of pieces(segment, reading)) {
      if (piece.error) throw piece.error;
      const text = piece.value ?? piece.raw;
      if (piece.locator && text.trim()) yield { text, locator: pageQuote(piece.locator, text) };
    }
  }
}

export interface AttachmentSource {
  sources: SourceLedger;
  sessionId: string;
  turnId: string;
  id: string;
  displayName: string;
  revision: string;
  reading?: MaterialReading | undefined;
}

function column(address: string): number {
  let n = 0;
  for (const letter of address) {
    if (letter < "A" || letter > "Z") break;
    n = n * 26 + letter.charCodeAt(0) - 64;
  }
  return n;
}

/** Только целиком вошедшие соседние ячейки одной строки. Пропуски не расширяют адрес. */
function cellRange(
  segments: readonly MaterialSegment[],
  index: number,
  first: Cell,
  budget: number,
) {
  let last = first;
  const row = first.cell.replace(/^[A-Z]+/, "");
  let extra = "";
  while (budget > 1) {
    const next = segments[index + 1];
    if (!next || next.text.length > 2 * budget) break;
    const locator = cellLocator(next.locator);
    if (
      !locator ||
      locator.sheet !== first.sheet ||
      locator.cell.replace(/^[A-Z]+/, "") !== row ||
      column(locator.cell) !== column(last.cell) + 1
    )
      break;
    budget -= 1 + pyLen(next.text);
    if (budget < 0) break;
    index++;
    extra += `\n${next.text}`;
    last = locator;
  }
  return { index, extra, locator: last === first ? first : { ...first, endCell: last.cell } };
}

function marker(source: AttachmentSource, locator: SourceLocator, text: string): string {
  const { sources, sessionId, turnId, id, revision, displayName } = source;
  return sources.issue({
    sessionId,
    turnId,
    origin: { kind: "material", id },
    revision,
    displayName: attachmentName(displayName),
    locator: pageQuote(locator, text),
    fragmentHash: createHash("sha256").update(text).digest("hex"),
  });
}

type Span = { start: number; end: number; key: string };

// Только координаты внутри хода. Видимость пересчитывается после каждой компакции.
const windows = new WeakMap<SourceLedger, Map<string, Map<string, Span>>>();

function windowSpans(source: AttachmentSource) {
  const { sources, id, revision, reading } = source;
  const files = windows.get(sources) ?? new Map<string, Map<string, Span>>();
  windows.set(sources, files);
  const file = JSON.stringify([id, revision, reading]);
  const spans = files.get(file) ?? new Map<string, Span>();
  files.set(file, spans);
  return spans;
}

/** Внешнее смещение всегда в кодовых точках D6. Разметка расходует только лимит ответа. */
export function markedWindow(
  segments: readonly MaterialSegment[],
  offset: number,
  limit: number,
  source: AttachmentSource,
) {
  let text = "";
  let remaining = limit;
  const spans = windowSpans(source);
  const visible = [...spans.values()]
    .filter((s) => source.sources.visible?.has(s.key) && s.end > offset)
    .sort((a, b) => a.start - b.start);
  let cursor = 0;
  function visibleAt(at: number) {
    while ((visible[cursor]?.end ?? Infinity) <= at) cursor++;
    return visible[cursor];
  }
  let position = 0;
  const result = (nextOffset: number | null) => ({ text, nextOffset });
  // Не создаём пробную привязку для текста, который не поместится.
  let maxId = 9;
  while (source.sources.resolve(`S${maxId}`)) maxId = maxId * 10 + 9;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (!segment) continue;
    if (index) {
      if (position >= offset) {
        if (!remaining) return result(position);
        text += "\n";
        remaining--;
      }
      position++;
    }
    for (const piece of pieces(segment, source.reading)) {
      if (piece.status && position >= offset) {
        // Статус не занимает исходных символов. Оставляем место для разделителя,
        // иначе в начале окна повторно вернули бы то же смещение.
        const separator = index + 1 < segments.length ? 1 : 0;
        if (piece.status.length + separator > remaining) {
          if (position > offset) return result(position);
          continue;
        }
        text += piece.status;
        remaining -= piece.status.length;
        continue;
      }
      if (!piece.raw) continue;
      let start = 0;
      if (position < offset) {
        for (const char of piece.raw) {
          start += char.length;
          if (++position === offset) break;
        }
        if (start === piece.raw.length) continue;
      }
      if (!remaining) return result(position);
      let locator = piece.locator;
      // A repeat pays the original marker width even after S9 → S10.
      const existing = visibleAt(position);
      const label = existing && existing.start <= position ? existing.key : `S${maxId}`;
      const reserve = locator ? `[${label}] `.length : 0;
      if (remaining <= reserve) {
        if (position > offset) return result(position);
        locator = undefined;
      }
      let available = remaining - (locator ? reserve : 0);
      const origin = position;
      let end = start;
      for (const char of piece.raw.slice(start)) {
        if (available === 0) break;
        end += char.length;
        available--;
        position++;
      }
      let raw = piece.raw.slice(start, end);
      if (locator?.kind === "cell" && !start && end === piece.raw.length) {
        // Не объединяем в одну метку уже видимые и новые ячейки.
        const seen = visibleAt(origin);
        const boundary = seen ? (seen.start <= origin ? seen.end : seen.start) : Infinity;
        const range = cellRange(segments, index, locator, Math.min(available, boundary - position));
        raw += range.extra;
        position += pyLen(range.extra);
        index = range.index;
        locator = range.locator;
      }
      if (locator && raw.trim() && piece.value?.trim() !== "") {
        let at = origin;
        let room = remaining;
        let charged = reserve;
        while (at < position) {
          const seen = visibleAt(at);
          if (seen && seen.start <= at) {
            // Без скобок ссылка не делает фрагмент видимым после сокращения.
            const ref = `↩${seen.key}`;
            if (at === origin) charged = ref.length + 2;
            if (room >= ref.length) {
              text += ref;
              room -= ref.length;
            }
            at = Math.min(seen.end, position);
            continue;
          }
          const left = room - `[S${maxId}] `.length;
          if (left <= 0) return result(at);
          const stop = Math.min(position, seen?.start ?? Infinity, at + left);
          const part =
            at === origin && stop === position ? raw : pySlice(raw, at - origin, stop - origin);
          if (part.trim()) {
            const key = marker(source, locator, part);
            spans.set(`${at}:${key}`, { start: at, end: stop, key });
            const prefix = `[${key}] `;
            if (at === origin) charged = prefix.length;
            const output = source.sources.visible?.has(key)
              ? `↩${key}`
              : prefix + escapeSourceMarkers(part);
            text += output;
            room -= pyLen(output);
            if (key === `S${maxId}`) maxId = maxId * 10 + 9;
          } else {
            text += part;
            room -= stop - at;
          }
          at = stop;
        }
        // Сохраняем исходный шаг даже для окна из одних повторов.
        remaining = Math.min(remaining - charged - (position - origin), room);
      } else {
        text += escapeSourceMarkers(raw);
        remaining -= position - origin;
      }
      if (end < piece.raw.length) return result(position);
    }
  }
  return result(null);
}
