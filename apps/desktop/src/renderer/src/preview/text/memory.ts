import type { RangeSource } from "../range.ts";
import { MAX_COLUMNS, separators } from "./csv.ts";
import { encodings, type Query, type Source } from "./document.ts";

export type TabMemory = Map<string, string | number | boolean>;

export interface View {
  source: Source;
  range: RangeSource | undefined;
  query: Query;
  memory: TabMemory | undefined;
  scroll?: { top: number; left: number };
}

export function initial(blob: Blob, name: string, memory?: TabMemory, range?: RangeSource): View {
  function number(key: string, fallback = 0) {
    const value = memory?.get(key);
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  }
  const encoding = memory?.get("text.encoding");
  const separator = memory?.get("text.separator");
  const filter = memory?.get("text.search");
  const column = number("text.column", -1);
  const log = /\.log$/i.test(name);
  const table = /\.(csv|tsv)$/i.test(name);
  return {
    memory,
    range,
    source: {
      blob,
      name,
      encoding:
        typeof encoding === "string" && Object.hasOwn(encodings, encoding)
          ? (encoding as Source["encoding"])
          : "auto",
      separator:
        typeof separator === "string" && Object.hasOwn(separators, separator)
          ? (separator as Source["separator"])
          : "auto",
      header: memory?.get("text.header") !== false,
      tail: log && memory?.get("text.tail") === true,
    },
    query: {
      search: typeof filter === "string" ? filter.slice(0, 256) : "",
      errors: log && memory?.get("text.errors") === true,
      sort:
        table && Number.isInteger(column) && column >= 0 && column < MAX_COLUMNS
          ? { column, direction: memory?.get("text.direction") === -1 ? -1 : 1 }
          : null,
      page: Math.max(-1, Math.floor(number("text.page"))),
    },
    scroll: { top: number("text.top"), left: number("text.left") },
  };
}

// Карта принадлежит вкладке. Пишем только настройки, без Blob, строк и цитат.
export function remember({ memory, source, query, scroll }: View, search: string) {
  if (!memory) return;
  memory.set("text.encoding", source.encoding);
  memory.set("text.separator", source.separator);
  memory.set("text.header", source.header);
  memory.set("text.tail", source.tail);
  memory.set("text.errors", query.errors);
  memory.set("text.column", query.sort?.column ?? -1);
  memory.set("text.direction", query.sort?.direction ?? 1);
  memory.set("text.search", search);
  // При смене вкладки до окончания задержки поиска открываем первый результат.
  memory.set("text.page", search === query.search ? query.page : 0);
  if (!scroll || search !== query.search) memory.set("text.top", 0);
}
