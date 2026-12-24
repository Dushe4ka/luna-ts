/** @jsxImportSource react */
import type { SourceLocator } from "@luna/protocol";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import { Markdown } from "../../components/Markdown.tsx";
import type { RangeSource } from "../range.ts";
import { revealHit } from "../source-target.ts";
import { isMarkdown } from "../sources.ts";
import { separators } from "./csv.ts";
import { encodings, type Page, type Query, type Source } from "./document.ts";
import { initial, remember, type TabMemory } from "./memory.ts";
import { useMarkdownSearch } from "./useMarkdownSearch.ts";
import { usePage } from "./usePage.ts";
import "./text.css";

function inColumn(target: Extract<SourceLocator, { kind: "record" }>, index: number) {
  return target.column <= index + 1 && index + 1 <= (target.endColumn ?? target.column);
}

type Reading = {
  encoding: Exclude<Source["encoding"], "auto">;
  separator: Exclude<Source["separator"], "auto">;
  header: boolean;
};

export interface TextPreviewProps {
  target?: SourceLocator | undefined;
  range?: RangeSource | undefined;
  onReadingPending?: (() => () => void) | undefined;
  onReading?: ((reading: Reading | null) => void) | undefined;
  blob: Blob;
  name: string;
  memory?: TabMemory;
  onSelect?: (quote: string) => void;
  onLink?: (url: string) => void;
  onMarkdown?: (text: string | undefined) => void;
}

const MAX_QUOTE = 4000;

function highlight(value: string, search: string) {
  const index = search ? value.toLowerCase().indexOf(search.toLowerCase()) : -1;
  if (index === -1) return value;
  const end = index + search.length;
  return (
    <>
      {value.slice(0, index)}
      <mark>{value.slice(index, end)}</mark>
      {value.slice(end)}
    </>
  );
}

type Row = Page["rows"][number];
type Selection = { quote: string; number?: number };
interface RowsProps {
  target: SourceLocator | undefined;
  page: Page;
  query: Query;
  sortBy: (column: number) => void;
  selected: number | undefined;
  choose: ((row: Row) => void) | undefined;
}

const Rows = memo(function Rows({ page, query, sortBy, selected, choose, target }: RowsProps) {
  function number(row: Row) {
    if (!choose) return row.number;
    return (
      <button
        type="button"
        aria-pressed={row.number === selected}
        title="Выбрать строку для чата"
        aria-label={`Выбрать строку ${row.number}`}
        onClick={() => choose(row)}
      >
        {row.number}
      </button>
    );
  }
  if (!page.separator) {
    return (
      <div className="tp-lines">
        {page.rows.map((row) => (
          <div
            key={row.number}
            className="tp-line"
            data-error={row.error}
            data-source-hit={
              (target?.kind === "lines" &&
                row.number >= target.start &&
                row.number <= target.end) ||
              undefined
            }
            data-selected={row.number === selected}
          >
            <span className="tp-number">{number(row)}</span>
            <span>{highlight(row.cells[0] ?? "", query.search)}</span>
          </div>
        ))}
      </div>
    );
  }
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">№</th>
          {page.columns.map(({ title: column, index }) => {
            if (page.limited)
              return (
                <th
                  key={index}
                  scope="col"
                  data-source-hit={
                    (target?.kind === "record" &&
                      target.reading.header &&
                      target.row === 1 &&
                      inColumn(target, index)) ||
                    undefined
                  }
                >
                  <span title={column}>{column}</span>
                </th>
              );
            const direction = query.sort?.column === index ? query.sort.direction : 0;
            return (
              <th
                key={index}
                scope="col"
                data-source-hit={
                  (target?.kind === "record" &&
                    target.reading.header &&
                    target.row === 1 &&
                    inColumn(target, index)) ||
                  undefined
                }
                aria-sort={direction === 1 ? "ascending" : direction === -1 ? "descending" : "none"}
              >
                <button
                  type="button"
                  title={`Сортировать по столбцу «${column}»`}
                  onClick={() => sortBy(index)}
                >
                  <span>{column}</span>
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                  >
                    {direction !== -1 && <path d="M4 7l4-4 4 4" />}
                    {direction !== 1 && <path d="M4 9l4 4 4-4" />}
                  </svg>
                </button>
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {page.rows.map((row) => (
          <tr key={row.number} data-selected={row.number === selected}>
            <td className="tp-number">{number(row)}</td>
            {page.columns.map(({ index }) => (
              <td
                key={index}
                data-source-hit={
                  (target?.kind === "record" &&
                    target.row === row.number &&
                    inColumn(target, index)) ||
                  undefined
                }
              >
                {highlight(row.cells[index] ?? "", query.search)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
});

function initialView(
  blob: Blob,
  name: string,
  memory: TabMemory | undefined,
  range: RangeSource | undefined,
  target: SourceLocator | undefined,
) {
  const view = initial(blob, name, memory, range);
  if (target?.kind === "lines" || target?.kind === "record") {
    view.query = {
      page: 0,
      row: target.kind === "lines" ? target.start : target.row,
      errors: false,
      sort: null,
      search: "",
    };
    Object.assign(view.source, target.kind === "record" ? target.reading : { encoding: "auto" }, {
      tail: false,
    });
    view.source.plain = target.kind === "lines";
    delete view.scroll;
  }
  return { ...view, target };
}

export default function TextPreview({
  target,
  blob,
  name,
  onSelect,
  memory,
  onLink,
  onMarkdown,
  range,
  onReading,
  onReadingPending,
}: TextPreviewProps) {
  const [view, setView] = useState(() => initialView(blob, name, memory, range, target));
  const { source, query } = view;
  const [raw, setRaw] = useState(() => memory?.get("text.raw") === true);
  const [search, setSearch] = useState(query.search);
  const [selection, setSelection] = useState<Selection>();
  const body = useRef<HTMLDivElement>(null);
  const result = usePage(view);
  const reply = result?.reply;
  const busy = result?.query !== query;
  const page = reply && "page" in reply ? reply.page : undefined;
  const markdown = !target && onLink && isMarkdown(name);
  const [miss, setMiss] = useState(false);
  const formatted = markdown && !raw ? page?.markdown : undefined;
  const reading = formatted !== undefined;
  const table = !source.plain && /\.(?:csv|tsv)$/i.test(name);
  const log = /\.log$/i.test(name);

  if (
    target !== view.target ||
    range !== view.range ||
    (!range && source.blob !== blob) ||
    source.name !== name ||
    memory !== view.memory
  ) {
    const next = initialView(blob, name, memory, range, target);
    setMiss(false);
    setView(next);
    setSelection(undefined);
    setSearch(next.query.search);
    setRaw(memory?.get("text.raw") === true);
  }

  const update = useCallback((changes: Partial<Query>, options?: Partial<Source>) => {
    setSelection(undefined);
    setMiss(false);
    setView((prev) => ({
      target: prev.target,
      memory: prev.memory,
      range: prev.range,
      source: options ? { ...prev.source, ...options } : prev.source,
      query: {
        search: prev.query.search,
        sort: prev.query.sort,
        errors: prev.query.errors,
        page: 0,
        ...changes,
      },
    }));
  }, []);

  useEffect(() => {
    if (search === query.search) return;
    const timeout = setTimeout(() => update({ search }), 150);
    return () => clearTimeout(timeout);
  }, [search, query.search, update]);

  useLayoutEffect(() => remember(view, search), [view, search]);
  useLayoutEffect(() => {
    if (!table || !onReading) return;
    const manual = source.encoding !== "auto" || source.separator !== "auto" || !source.header;
    // Пока воркер применяет ручной выбор, не отправляем таблицу со старыми параметрами.
    if (!reply) {
      if (manual) return onReadingPending?.();
      onReading(null);
      return;
    }
    if (busy) return;
    onReading(
      manual && page?.separator
        ? { encoding: page.encoding, separator: page.separator, header: source.header }
        : null,
    );
  }, [table, busy, reply, onReading, onReadingPending, source, page]);
  useLayoutEffect(() => onMarkdown?.(page?.markdown), [onMarkdown, page?.markdown]);

  useLayoutEffect(() => {
    const node = body.current;
    if (!node || !page || busy) return;
    if (reading) {
      node.scrollTop = Number(memory?.get("text.markdownTop") ?? 0);
      return;
    }
    node.scrollTop = view.query.page < 0 ? node.scrollHeight : (view.scroll?.top ?? 0);
    if (view.scroll) node.scrollLeft = view.scroll.left;
    if (view.query.row) setMiss(!revealHit(node));
    memory?.set("text.page", page.page);
    memory?.set("text.top", node.scrollTop);
    memory?.set("text.left", node.scrollLeft);
    if (!view.query.row || typeof ResizeObserver !== "function") return;
    const hit = node.querySelector<HTMLElement>("[data-source-hit]");
    if (!hit) return;
    // При смене масштаба или переносе панели инструментов меняется высота окна строк.
    const resize = new ResizeObserver(() => {
      const frame = node.getBoundingClientRect();
      const rect = hit.getBoundingClientRect();
      if (
        rect.bottom <= frame.top ||
        rect.top >= frame.bottom ||
        rect.right <= frame.left ||
        rect.left >= frame.right
      )
        revealHit(node);
    });
    resize.observe(node);
    return () => resize.disconnect();
  }, [page, busy, view, memory, reading]);

  const matches = useMarkdownSearch(body, formatted, result?.query.search ?? "");

  useEffect(() => {
    const node = body.current;
    if (!onSelect || !node || busy) return;
    function capture() {
      const range = window.getSelection();
      if (!range || range.isCollapsed) {
        setSelection((previous) => (previous?.number ? previous : undefined));
        return;
      }
      if (!body.current?.contains(range.anchorNode) || !body.current.contains(range.focusNode))
        return;
      const quote = range.toString();
      if (quote.trim()) setSelection({ quote });
    }
    node.addEventListener("mouseup", capture);
    node.addEventListener("keyup", capture);
    return () => {
      node.removeEventListener("mouseup", capture);
      node.removeEventListener("keyup", capture);
    };
  }, [onSelect, busy]);
  const choose = useCallback((row: Row) => {
    const quote = row.cells.join("\t");
    setSelection((previous) =>
      previous?.number === row.number ? undefined : { quote, number: row.number },
    );
  }, []);
  const sortBy = useCallback(
    (column: number) => {
      const current = query.sort?.column === column ? query.sort.direction : 0;
      update({ sort: current === -1 ? null : { column, direction: current === 1 ? -1 : 1 } });
    },
    [query.sort, update],
  );
  const tooLong = (selection?.quote.length ?? 0) > MAX_QUOTE;
  const found = page && page.matches > 0;
  const searchLabel = table ? "Фильтр строк" : reading ? "Поиск в документе" : "Поиск по строкам";
  return (
    <section className="tp-view" aria-label={`Просмотр файла ${name}`}>
      <div className="tp-tools">
        {markdown && page?.markdown !== undefined && (
          <button
            type="button"
            className="tp-mode"
            title={reading ? "Показать исходный текст Markdown" : "Показать оформленный документ"}
            onClick={() => {
              setSelection(undefined);
              memory?.set("text.raw", !raw);
              setRaw(!raw);
            }}
          >
            {reading ? "Исходник" : "Просмотр"}
          </button>
        )}
        <label className="tp-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            aria-label={searchLabel}
            placeholder={searchLabel}
            onKeyDown={(event) => {
              if (reading && event.key === "Enter") {
                event.preventDefault();
                matches.move(event.shiftKey ? -1 : 1);
              }
            }}
            maxLength={256}
            value={search}
            onInput={(e) => setSearch(e.currentTarget.value)}
          />
        </label>
        {log && (
          <>
            <button
              type="button"
              aria-pressed={query.errors}
              title="Показать только ошибки"
              onClick={() => update({ errors: !query.errors })}
            >
              <Icon name="alert" size={16} />
              Ошибки
            </button>
            <button
              type="button"
              onClick={() => update({ page: source.tail ? 0 : -1 }, { tail: !source.tail })}
            >
              {source.tail ? "В начало" : "В конец"}
            </button>
          </>
        )}
        <select
          aria-label="Кодировка"
          title="Кодировка"
          value={source.encoding}
          onChange={(e) => update({}, { encoding: e.currentTarget.value as Source["encoding"] })}
        >
          <option value="auto">Авто{page ? ` · ${encodings[page.encoding]}` : ""}</option>
          {Object.entries(encodings).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        {table && (
          <>
            <select
              aria-label="Разделитель"
              title="Разделитель"
              value={source.separator}
              onChange={(e) =>
                update({ sort: null }, { separator: e.currentTarget.value as Source["separator"] })
              }
            >
              <option value="auto">
                Авто{page?.separator ? ` · ${separators[page.separator]}` : ""}
              </option>
              {Object.entries(separators).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            <label className="tp-header">
              <input
                type="checkbox"
                checked={source.header}
                onChange={(e) => update({ sort: null }, { header: e.currentTarget.checked })}
              />
              Заголовок
            </label>
          </>
        )}
      </div>
      {markdown && page && page.markdown === undefined && (
        <div className="tp-message" role="status">
          Документ длиннее 262 144 символов. Открыт исходник.
        </div>
      )}
      {miss && (
        <div className="tp-message" role="status">
          Не удалось точно выделить фрагмент.
        </div>
      )}
      {page?.limited && (
        <div className="tp-message" role="status">
          Таблица слишком велика для сортировки. Фильтр работает по всем строкам.
        </div>
      )}
      <div
        className="tp-body"
        ref={body}
        aria-busy={busy}
        onScroll={(event) => {
          if (!memory || busy || !page || search !== query.search) return;
          if (reading) {
            memory.set("text.markdownTop", event.currentTarget.scrollTop);
            return;
          }
          memory.set("text.top", event.currentTarget.scrollTop);
          memory.set("text.left", event.currentTarget.scrollLeft);
        }}
      >
        {!result || !reply ? (
          <div className="tp-message" role="status">
            Читаю файл…
          </div>
        ) : "error" in reply ? (
          <div className="tp-message" role="alert">
            {reply.error}
          </div>
        ) : reading && onLink ? (
          <article className="tp-markdown">
            {formatted.trim() ? <Markdown text={formatted} onLink={onLink} /> : "Файл пуст"}
          </article>
        ) : (
          <>
            <Rows
              target={
                !busy &&
                (target?.kind === "lines" ||
                  (target?.kind === "record" &&
                    source.header === target.reading.header &&
                    page?.separator === target.reading.separator &&
                    page.encoding === target.reading.encoding))
                  ? target
                  : undefined
              }
              page={reply.page}
              query={result.query}
              selected={selection?.number}
              choose={onSelect && !busy ? choose : undefined}
              sortBy={sortBy}
            />
            {!found && (
              <div className="tp-message">
                {reply.page.total
                  ? "Нет совпадений"
                  : reply.page.columns.length
                    ? "Только заголовок"
                    : "Файл пуст"}
              </div>
            )}
          </>
        )}
      </div>
      {page && (
        <div className="tp-footer">
          <span role="status" aria-atomic="true">
            {busy
              ? "Обновляю…"
              : reading
                ? matches.label
                : page.part
                  ? `Строка ${page.part.number} · часть ${page.part.index + 1} из ${page.part.total}`
                  : page.pages > 1
                    ? `${page.offset + 1}–${page.offset + page.rows.length} из ${page.matches}`
                    : `Строки · ${page.matches} из ${page.total}`}
          </span>
          {(reading ? matches.multiple : page.pages > 1) && (
            <>
              <button
                type="button"
                aria-label={reading ? "Предыдущее совпадение" : "Предыдущая страница"}
                disabled={busy || (!reading && !page.page)}
                onClick={() => (reading ? matches.move(-1) : update({ page: page.page - 1 }))}
              >
                <Icon name="back" size={16} />
              </button>
              <button
                className="tp-next"
                type="button"
                aria-label={reading ? "Следующее совпадение" : "Следующая страница"}
                disabled={busy || (!reading && page.page === page.pages - 1)}
                onClick={() => (reading ? matches.move(1) : update({ page: page.page + 1 }))}
              >
                <Icon name="back" size={16} />
              </button>
            </>
          )}
          {onSelect && (
            <button
              type="button"
              className="tp-quote"
              title={
                tooLong ? "Выделите до 4 000 символов" : "Выделите текст или выберите номер строки"
              }
              disabled={!selection?.quote.trim() || tooLong}
              onClick={() => {
                if (selection) onSelect(selection.quote);
              }}
            >
              <Icon name="chat" size={16} />
              {tooLong
                ? "До 4 000 символов"
                : selection?.number
                  ? `Строка ${selection.number} в чат`
                  : "В чат"}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
