import { isMarkdown } from "../sources.ts";
import { detectSeparator, MAX_COLUMNS, MAX_RECORD, records, type Separator } from "./csv.ts";

export const BLOCK = 1024 * 1024;
export const MAX_BYTES = 25 * BLOCK;
const SORT_BYTES = 8 * BLOCK;
export const MAX_ROWS = 100_000;
const MAX_CELLS = 500_000;
export const encodings = {
  "utf-8": "UTF-8",
  "utf-16le": "UTF-16 LE",
  "utf-16be": "UTF-16 BE",
  "windows-1251": "Windows-1251",
} as const;

type Encoding = keyof typeof encodings;
export interface Source {
  blob: Blob;
  name: string;
  /** Номера grep и старых вложений относятся к физическим строкам. */
  plain?: boolean;
  encoding: Encoding | "auto";
  separator: Separator | "auto";
  header: boolean;
  tail: boolean;
}
export interface Query {
  search: string;
  errors: boolean;
  sort: { column: number; direction: 1 | -1 } | null;
  page: number;
  /** Исходная нумерация, включая строку заголовка CSV. */
  row?: number;
}
export interface Page {
  markdown?: string;
  part?: { number: number; index: number; total: number };
  encoding: Encoding;
  separator: Separator | null;
  columns: { index: number; title: string }[];
  rows: { number: number; cells: string[]; error: boolean }[];
  total: number;
  matches: number;
  offset: number;
  page: number;
  pages: number;
  limited: boolean;
}

function bom(bytes: Uint8Array): Encoding | undefined {
  if (bytes[0] === 255 && bytes[1] === 254) return "utf-16le";
  if (bytes[0] === 254 && bytes[1] === 255) return "utf-16be";
  if (bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191) return "utf-8";
}

const failure =
  /\b(?:errors?|err|fatal|panic|critical|fail(?:ed|ure)?|\w*exception)\b|ошибк[а-яё]*|сбой|критическ[а-яё]*/i;
const collator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });

function numeric(value: string) {
  const plain = value.trim().replace(",", ".");
  return /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(plain) ? Number(plain) : NaN;
}

export type Input = Source | (Omit<Source, "blob"> & { size: number });
export type ReadBlock = (offset: number, length: number) => Promise<ArrayBuffer>;

const LINE_PREVIEW = 4096;

function boundary(text: string, index: number) {
  return /[\uDC00-\uDFFF]/.test(text[index] ?? "") ? index - 1 : index;
}

function* lines(text: string, partial: boolean, prefix: string[]) {
  const line = (value: string) => (start === 0 && prefix.length ? prefix.join("") + value : value);
  let start = 0;
  for (const match of text.matchAll(/\r\n?|\n/g)) {
    if (partial && match.index + 1 === text.length && match[0] === "\r") break;
    yield [line(text.slice(start, match.index))];
    start = match.index + match[0].length;
  }
  if (partial) return start;
  if (start < text.length || (!start && prefix.length)) yield [line(text.slice(start))];
  return text.length;
}

function sortRows(data: string[][], order: number[], sort: NonNullable<Query["sort"]>) {
  const value = (i: number) => data[i]?.[sort.column] ?? "";
  const numbers = new Float64Array(data.length);
  const allNumbers = order.every((i) => {
    numbers[i] = numeric(value(i));
    return !value(i).trim() || Number.isFinite(numbers[i]);
  });
  order.sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (!x.trim() || !y.trim()) return Number(!x.trim()) - Number(!y.trim());
    return (
      sort.direction * (allNumbers ? (numbers[a] ?? 0) - (numbers[b] ?? 0) : collator.compare(x, y))
    );
  });
}

// В индексе только начало каждой страницы (номер совпадения) и до 25 блоков.
// Даже для файла из одних LF не храним массив из миллионов строк.
interface Block {
  offset: number;
  carry: number | string;
  prefix: string[];
  before: number;
  matches: number;
  count: number;
}

function pagination(width: number, plain: boolean, search: string, log: boolean) {
  const parts = new Map<
    number,
    {
      number: number;
      text: string;
      error: boolean;
      index: number;
      total: number;
      start: number;
      end: number;
    }
  >();

  const size = Math.min(100, Math.floor(3000 / Math.max(1, width)));
  const starts = [0];
  let chars = 0;
  let count = 0;
  return {
    starts,
    parts,
    add(cells: string[], number: number) {
      const text = cells[0] ?? "";
      if (plain && text.length > LINE_PREVIEW) {
        // Несколько страниц одной физической строки. При фильтрации сразу показываем совпадение.
        const hit = search ? text.toLowerCase().indexOf(search.toLowerCase()) : -1;
        const total = hit < 0 ? Math.ceil(text.length / LINE_PREVIEW) : 1;
        const error = log && failure.test(text);
        for (let index = 0; index < total; index++) {
          if (count || index) starts.push(count);
          const pos = hit < 0 ? index * LINE_PREVIEW : Math.max(0, hit - 80);
          const start = boundary(text, pos);
          const end = boundary(text, Math.min(text.length, pos + LINE_PREVIEW));
          parts.set(starts.length - 1, { number, text, error, index, total, start, end });
        }
        count++;
        return;
      }
      const length = cells.reduce((n, s) => n + s.length, 0);
      if (
        parts.has(starts.length - 1) ||
        count - (starts.at(-1) ?? 0) >= size ||
        chars + length > MAX_RECORD
      ) {
        starts.push(count);
        chars = 0;
      }
      chars += length;
      count++;
    },
  };
}

class InvalidUtf8 extends Error {}

export async function openDocument(
  source: Input,
  readBlock?: ReadBlock,
  initialQuery: Query = { search: "", errors: false, sort: null, page: 0 },
) {
  const size = "blob" in source ? source.blob.size : source.size;
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES)
    throw Error("Для просмотра выберите файл до 25 МиБ.");
  const table = !source.plain && /\.(csv|tsv)$/i.test(source.name);
  const log = /\.log$/i.test(source.name);
  const markdown = !source.plain && isMarkdown(source.name);
  const hasHeader = table && source.header;

  async function bytes(offset: number) {
    const length = Math.min(BLOCK, size - offset);
    if (!length) return new Uint8Array();
    const part =
      "blob" in source
        ? await source.blob.slice(offset, offset + length).arrayBuffer()
        : await readBlock?.(offset, length);
    if (part?.byteLength !== length)
      throw Error("Не удалось прочитать часть файла. Откройте его заново.");
    return new Uint8Array(part);
  }

  const first = await bytes(0);
  const detected = source.encoding === "auto" ? bom(first) : source.encoding;
  let encoding: Encoding = detected ?? "utf-8";
  let separator: Separator | null = null;
  let formatted: string | undefined;
  let header: string[] | undefined;
  let width = 0;
  let total = 0;
  let data: string[][] | undefined;

  const isError = (cells: string[]) => log && failure.test(cells[0] ?? "");

  function filter(query: Query) {
    const search = query.search.toLowerCase();
    return (row: string[]) =>
      (!query.errors || isError(row)) &&
      (!search || row.some((cell) => cell.toLowerCase().includes(search)));
  }

  // Срез строки может удерживать весь декодированный блок. Редкие совпадения
  // из разных блоков копируем только для одной страницы.
  function result(number: number, row: string[]) {
    return { number, cells: structuredClone(row), error: isError(row) };
  }

  function parse(text: string, partial: boolean, prefix: string[]) {
    return separator ? records(text, separator, partial) : lines(text, partial, prefix);
  }

  // Для таблиц последняя незаконченная запись с CR занимает меньше одного блока
  // во всех поддерживаемых кодировках. Декодируем предыдущий блок с допуском
  // обрыва слева, чтобы восстановить суффикс и состояние декодера справа.
  let recent: { offset: number; text: string } | undefined;
  async function blockText(block: Block) {
    const { offset, carry } = block;
    if (recent?.offset === offset) return recent.text;
    const decoder = new TextDecoder(encoding);
    let prefix = "";
    if (offset) {
      const previous = offset === BLOCK ? first : await bytes(offset - BLOCK);
      const text = decoder.decode(previous, { stream: true });
      prefix = typeof carry === "string" ? carry : text.slice(text.length - carry);
    }
    const chunk = offset ? await bytes(offset) : first;
    const text = prefix + decoder.decode(chunk, { stream: offset + BLOCK < size });
    recent = { offset, text };
    return text;
  }

  async function pageRows(blocks: Block[], query: Query, offset: number, end: number) {
    const rows: Page["rows"] = [];
    const accepts = filter(query);
    for (const block of blocks) {
      if (!block.count || block.matches >= end || block.matches + block.count <= offset) continue;
      let number = block.before;
      let matched = block.matches;
      const text = await blockText(block);
      for (const row of parse(text, block.offset + BLOCK < size, block.prefix)) {
        number++;
        if ((hasHeader && number === 1) || !accepts(row)) continue;
        if (matched >= offset) rows.push(result(number, row));
        if (++matched === end) return rows;
      }
    }
    return rows;
  }

  async function scan(query: Query, initial: boolean) {
    const fatal = !detected && encoding === "utf-8";
    const decoder = new TextDecoder(encoding, { fatal });
    const blocks: Block[] = [];
    const pages = pagination(table ? MAX_COLUMNS : 1, !!source.plain, query.search, log);
    const rows: Page["rows"] = [];
    const accepts = filter(query);
    let matches = 0;
    let number = 0;
    let carry = "";
    let prefix: string[] = [];
    let controls = "";
    let cells = 0;
    if (initial) {
      header = undefined;
      width = 0;
      // Физические строки источника уже нужны для поиска в продолжениях.
      // Для частых коротких строк по-прежнему действует MAX_ROWS и индекс блоков.
      data = source.plain || size <= (table ? SORT_BYTES : BLOCK) ? [] : undefined;
    }
    for (let offset = 0; ; offset += BLOCK) {
      const chunk = offset ? await bytes(offset) : first;
      const partial = offset + chunk.length < size;
      let decoded: string;
      try {
        decoded = decoder.decode(chunk, { stream: partial });
      } catch (error) {
        if (fatal) throw new InvalidUtf8();
        throw error;
      }
      if (initial) {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: проверка двоичных данных
        const binary = /[\u0001-\u0008\u000b\u000e-\u001a\u001c-\u001f]{3}/;
        if (decoded.includes("\0") || binary.test(controls + decoded))
          throw Error("Похоже на двоичный файл. Проверьте кодировку.");
        controls = decoded.slice(-2);
        if (!offset) {
          formatted = markdown && !partial && decoded.length <= MAX_RECORD ? decoded : undefined;
          separator = !table
            ? null
            : source.separator === "auto"
              ? detectSeparator(decoded, /\.tsv$/i.test(source.name))
              : source.separator;
        }
      }
      const block: Block = {
        offset,
        prefix,
        carry: source.plain ? carry : carry.length,
        before: number,
        matches,
        count: 0,
      };
      const text = carry + decoded;
      const input = parse(text, partial, block.prefix);
      let step = input.next();
      while (!step.done) {
        const row = step.value;
        if (!source.plain && (row[0]?.length ?? 0) > MAX_RECORD)
          throw Error("Строка длиннее 262 144 символов.");
        number++;
        if (initial) {
          width = Math.max(width, row.length);
          cells += row.length;
          if (hasHeader && number === 1) header = row;
          else if (data && (data.length === MAX_ROWS || cells > MAX_CELLS)) data = undefined;
          else data?.push(row);
        }
        if ((!hasHeader || number > 1) && accepts(row)) {
          pages.add(row, number);
          if (pages.starts.length === 1 && !pages.parts.size) rows.push(result(number, row));
          matches++;
        }
        step = input.next();
      }
      // Собираем длинную строку один раз, на её конце. CR ждёт возможного LF.
      const rest = text.slice(step.value);
      if (source.plain) {
        if (step.value) prefix = [];
        carry = rest.endsWith("\r") ? "\r" : "";
        const chunk = rest.slice(0, rest.length - carry.length);
        if (chunk) prefix = [...prefix, structuredClone(chunk)];
      } else carry = structuredClone(rest);
      if (carry.length > MAX_RECORD + 1) throw Error("Строка длиннее 262 144 символов.");
      block.count = matches - block.matches;
      blocks.push(block);
      if (!partial) break;
    }
    if (initial) total = number - Number(hasHeader && number > 0);
    if (data) blocks.length = 0;
    return { blocks, starts: pages.starts, parts: pages.parts, matches, rows };
  }

  let index: Awaited<ReturnType<typeof scan>>;
  try {
    index = await scan(initialQuery, true);
  } catch (error) {
    if (!(error instanceof InvalidUtf8)) throw error;
    encoding = "windows-1251";
    index = await scan(initialQuery, true);
  }
  const columns = table
    ? Array.from({ length: width }, (_, index) => ({
        index,
        title: header?.[index] || `Столбец ${index + 1}`,
      }))
    : [];
  let lastKey = data
    ? ""
    : JSON.stringify([initialQuery.search.toLowerCase(), initialQuery.errors, null]);
  let order: number[] = [];
  return async function read(query: Query): Promise<Page> {
    const search = query.search.toLowerCase();
    const sort = data && table ? query.sort : null;
    const key = JSON.stringify([search, query.errors, sort]);
    if (lastKey !== key) {
      if (data) {
        order = [];
        const accepts = filter(query);
        for (const [i, row] of data.entries()) {
          if (accepts(row)) order.push(i);
        }
        if (sort) sortRows(data, order, sort);
        const pages = pagination(width, !!source.plain, query.search, log);
        for (const i of order) pages.add(data[i] ?? [], i + 1);
        index = {
          starts: pages.starts,
          parts: pages.parts,
          matches: order.length,
          rows: [],
          blocks: [],
        };
      } else {
        index = await scan(query, false);
      }
      lastKey = key;
    }
    const { starts, matches } = index;
    const seek =
      query.row && !search && !query.errors && !sort ? query.row - (hasHeader ? 2 : 1) : undefined;
    let page =
      seek !== undefined
        ? Math.max(
            0,
            starts.findLastIndex((n) => n <= seek),
          )
        : query.page < 0
          ? starts.length - 1
          : Math.min(query.page, starts.length - 1);
    if (seek !== undefined) page -= index.parts.get(page)?.index ?? 0;
    const part = index.parts.get(page);
    const offset = starts[page] ?? 0;
    const end = starts[page + 1] ?? matches;
    let rows: Page["rows"] = [];
    if (part) {
      const { start, end, text, number } = part;
      const value = (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
      rows.push({ number, cells: [value], error: part.error });
    } else if (data) {
      for (const i of order.slice(offset, end)) {
        const cells = data[i] ?? [];
        rows.push({ number: i + (hasHeader ? 2 : 1), cells, error: isError(cells) });
      }
    } else if (page === 0) {
      rows = index.rows;
    } else {
      rows = await pageRows(index.blocks, query, offset, end);
    }
    return {
      ...(part && part.total > 1
        ? { part: { number: part.number, index: part.index, total: part.total } }
        : {}),
      ...(formatted !== undefined ? { markdown: formatted } : {}),
      encoding,
      separator,
      columns,
      rows,
      total,
      matches,
      offset,
      page,
      pages: starts.length,
      limited: table && !data,
    };
  };
}
