/** @jsxImportSource react */
import {
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
  type UIEvent,
  useCallback,
  useEffect,
  useState,
} from "react";
import { Icon } from "../../components/Icon.tsx";
import type { Block, DocumentData, Result, Sheet } from "./parse.ts";
import "./office.css";

type Memory = Map<string, string | number | boolean>;

interface Props {
  memory?: Memory;
  blob: Blob;
  name: string;
  onSelect?: (quote: string) => void;
}
type Select = Props["onSelect"];

export default function OfficePreview({ blob, name, onSelect, memory }: Props) {
  const [loaded, setLoaded] = useState<{
    blob: Blob;
    name: string;
    data: Result;
    memory: Memory | undefined;
  }>();
  useEffect(() => {
    let worker: Worker | undefined;
    let done = false;
    const timer = setTimeout(
      () =>
        finish({
          kind: "error",
          message: "Не удалось открыть файл за 20 секунд. Попробуйте уменьшить его размер.",
        }),
      20_000,
    );
    function stop() {
      done = true;
      clearTimeout(timer);
      worker?.terminate();
    }
    function finish(data: Result) {
      if (done) return;
      stop();
      setLoaded({ blob, name, data, memory });
    }
    function fail() {
      finish({
        kind: "error",
        message: "Не удалось запустить просмотр документа. Откройте файл снова.",
      });
    }
    setLoaded(undefined);
    try {
      worker = new Worker(new URL("./office.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<Result>) => finish(event.data);
      worker.onmessageerror = fail;
      worker.onerror = fail;
      worker.postMessage({ blob, name });
    } catch {
      fail();
    }
    return stop;
  }, [blob, name, memory]);
  const data =
    loaded?.blob === blob && loaded.name === name && loaded.memory === memory
      ? loaded.data
      : undefined;
  return (
    <section className="office-preview" aria-label={name}>
      {!data ? (
        <Notice>Открываю документ…</Notice>
      ) : data.kind === "error" ? (
        <p className="office-notice" role="alert">
          {data.message}
        </p>
      ) : (
        <Reader data={data} onSelect={onSelect} memory={memory} />
      )}
    </section>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="office-notice" role="status">
      {children}
    </p>
  );
}

function selection(onSelect: Select) {
  function report(event: SyntheticEvent<HTMLElement>) {
    const selected = window.getSelection();
    if (
      !onSelect ||
      !selected ||
      selected.isCollapsed ||
      !event.currentTarget.contains(selected.anchorNode) ||
      !event.currentTarget.contains(selected.focusNode)
    )
      return;
    const quote = selected.toString().trim();
    if (quote) onSelect(quote);
  }
  return {
    tabIndex: 0,
    onMouseUp: report,
    onKeyUp: (event: KeyboardEvent<HTMLElement>) => {
      if (event.shiftKey || event.key === "Shift") report(event);
    },
  };
}

function Blocks({ blocks }: { blocks: Block[] }) {
  if (!blocks.length) return <Notice>Нет текста или таблиц для просмотра.</Notice>;
  // Позиции в неизменяемом документе служат адресами абзацев, строк и ячеек.
  return blocks.map((block, index) => {
    const key = String(index);
    if (block.kind === "table")
      return (
        <div className="office-table" key={key}>
          <table>
            <tbody>
              {block.rows.map((row, r) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: строки документа не меняются
                <tr key={r}>
                  {row.map((cell, c) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: координата ячейки
                    <td key={c}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    const Tag = block.kind === "quote" ? "blockquote" : block.kind === "bullet" ? "p" : block.kind;
    return (
      <Tag key={key} className={block.kind === "bullet" ? "office-bullet" : undefined}>
        {block.runs.map((run, r) => {
          let value: ReactNode = run.value;
          if (run.bold) value = <strong>{value}</strong>;
          if (run.italic) value = <em>{value}</em>;
          if (run.underline) value = <u>{value}</u>;
          // biome-ignore lint/suspicious/noArrayIndexKey: фрагменты текста неизменны
          return <span key={r}>{value}</span>;
        })}
      </Tag>
    );
  });
}

function Pager({
  page,
  total,
  change,
  children,
  labels,
}: {
  page: number;
  total: number;
  change: (n: number) => void;
  children: ReactNode;
  labels: [string, string];
}) {
  return (
    <div className="office-pager">
      {total > 1 && (
        <button
          type="button"
          title={labels[0]}
          aria-label={labels[0]}
          disabled={!page}
          onClick={() => change(page - 1)}
        >
          <Icon name="back" size={18} />
        </button>
      )}
      {children}
      {total > 1 && (
        <button
          type="button"
          className="office-next"
          title={labels[1]}
          aria-label={labels[1]}
          disabled={page >= total - 1}
          onClick={() => change(page + 1)}
        >
          <Icon name="back" size={18} />
        </button>
      )}
    </div>
  );
}

// Карта принадлежит вкладке. Ключи зависят только от вида и номера, не от текста файла.
function position(memory: Memory | undefined, key: string, count: number) {
  const value = memory?.get(key);
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < count
    ? value
    : 0;
}

function useScroll(memory: Memory | undefined, key: string) {
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      if (!memory || !node) return;
      const top = memory.get(`${key}.top`);
      const left = memory.get(`${key}.left`);
      if (typeof top === "number") node.scrollTop = top;
      if (typeof left === "number") node.scrollLeft = left;
    },
    [memory, key],
  );
  function onScroll({ currentTarget }: UIEvent<HTMLDivElement>) {
    memory?.set(`${key}.top`, currentTarget.scrollTop);
    memory?.set(`${key}.left`, currentTarget.scrollLeft);
  }
  return { ref, onScroll };
}

function Reader({
  data,
  onSelect,
  memory,
}: {
  data: DocumentData;
  onSelect: Select;
  memory: Memory | undefined;
}) {
  const [index, showSlide] = useState(() =>
    position(memory, "office.slide", data.kind === "pptx" ? data.slides.length : 0),
  );
  const scroll = useScroll(memory, data.kind === "pptx" ? `office.slide.${index}` : "office.doc");
  function setIndex(n: number) {
    memory?.set("office.slide", n);
    showSlide(n);
  }
  if (data.kind === "docx")
    return (
      <div className="office-scroll" {...scroll} {...selection(onSelect)}>
        <article className="office-paper">
          <Blocks blocks={data.blocks} />
        </article>
      </div>
    );
  if (data.kind === "pptx") {
    const slide = data.slides[index];
    if (!slide) return <Notice>В презентации нет слайдов.</Notice>;
    return (
      <>
        <div className="office-tools">
          <Pager
            page={index}
            total={data.slides.length}
            change={setIndex}
            labels={["Предыдущий слайд", "Следующий слайд"]}
          >
            <select
              aria-label="Слайд"
              value={index}
              onChange={(e) => setIndex(Number(e.target.value))}
            >
              {data.slides.map((_, i) => {
                const number = i + 1;
                return (
                  <option key={number} value={i}>
                    Слайд {number} из {data.slides.length}
                  </option>
                );
              })}
            </select>
          </Pager>
        </div>
        <div className="office-scroll office-deck" key={index} {...scroll} {...selection(onSelect)}>
          <article className="office-paper office-slide" aria-label={`Слайд ${index + 1}`}>
            <Blocks blocks={slide} />
          </article>
        </div>
      </>
    );
  }
  return <Grid sheets={data.sheets} onSelect={onSelect} memory={memory} />;
}

function Grid({
  sheets,
  onSelect,
  memory,
}: {
  sheets: Sheet[];
  onSelect: Select;
  memory: Memory | undefined;
}) {
  function restore(index: number) {
    const key = `office.sheet.${index}`;
    const query = memory?.get(`${key}.query`);
    return {
      index,
      query: typeof query === "string" ? query.slice(0, 256) : "",
      page: position(memory, `${key}.page`, sheets[index]?.rows.length ?? 0),
      group: position(memory, `${key}.group`, sheets[index]?.columns.length ?? 0),
    };
  }
  const [view, setView] = useState(() => restore(position(memory, "office.sheet", sheets.length)));
  const { index, query } = view;
  const key = `office.sheet.${index}`;
  const scroll = useScroll(memory, key);
  function change(next: Partial<Omit<typeof view, "index">>) {
    for (const [field, value] of Object.entries(next)) memory?.set(`${key}.${field}`, value);
    memory?.delete(`${key}.top`);
    memory?.delete(`${key}.left`);
    setView({ ...view, ...next });
  }
  const sheet = sheets[index];
  if (!sheet) return <Notice>В книге нет видимых листов.</Notice>;
  const search = query.trim().toLowerCase();
  const rows = search
    ? sheet.rows.filter((row) =>
        Object.values(row.cells).some((value) => value.toLowerCase().includes(search)),
      )
    : sheet.rows;
  const width = 64;
  const group = view.group * width < sheet.columns.length ? view.group : 0;
  const columns = sheet.columns.slice(group * width, (group + 1) * width);
  const size = Math.min(300, Math.floor(6000 / Math.min(sheet.columns.length || 1, width)));
  const page = view.page * size < rows.length ? view.page : 0;
  const start = page * size;
  return (
    <>
      <div className="office-tools">
        <select
          aria-label="Лист"
          value={index}
          onChange={(e) => {
            const next = Number(e.target.value);
            memory?.set("office.sheet", next);
            setView(restore(next));
          }}
        >
          {sheets.map((item, i) => (
            <option key={item.name} value={i}>
              {item.name}
            </option>
          ))}
        </select>
        <input
          type="search"
          aria-label="Поиск в таблице"
          placeholder="Найти в таблице…"
          value={query}
          maxLength={256}
          onInput={(e) => {
            change({ page: 0, group: 0, query: e.currentTarget.value.slice(0, 256) });
          }}
        />
        <Pager
          page={page}
          total={Math.ceil(rows.length / size)}
          change={(page) => change({ page })}
          labels={["Предыдущие строки", "Следующие строки"]}
        >
          <span>
            {rows.length > size
              ? `${start + 1}–${Math.min(start + size, rows.length)} из ${rows.length}`
              : `${rows.length} из ${sheet.rows.length} строк`}
          </span>
        </Pager>
        {sheet.columns.length > width && (
          <Pager
            page={group}
            total={Math.ceil(sheet.columns.length / width)}
            change={(group) => change({ group })}
            labels={["Предыдущие столбцы", "Следующие столбцы"]}
          >
            <span>
              {columns[0]}–{columns.at(-1)}
            </span>
          </Pager>
        )}
      </div>
      {rows.length ? (
        <div
          className="office-scroll office-grid"
          {...scroll}
          key={JSON.stringify([index, query, page, group])}
          {...selection(onSelect)}
        >
          <table aria-label={sheet.name}>
            <thead>
              <tr>
                <th scope="col">№</th>
                {columns.map((col) => (
                  <th scope="col" key={col}>
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(start, start + size).map((row) => {
                const label = `Выбрать строку ${row.number} для чата`;
                return (
                  <tr key={row.number}>
                    <th scope="row">
                      {onSelect && columns.some((col) => row.cells[col]) ? (
                        <button
                          type="button"
                          aria-label={label}
                          title={label}
                          onClick={() =>
                            onSelect(
                              `${sheet.name}, строка ${row.number}\n` +
                                columns
                                  .filter((col) => row.cells[col])
                                  .map((col) => `${col}\u00a0${row.cells[col]}`)
                                  .join("\t"),
                            )
                          }
                        >
                          {row.number}
                        </button>
                      ) : (
                        row.number
                      )}
                    </th>
                    {columns.map((col) => (
                      <td key={col}>{row.cells[col]}</td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Notice>
          {sheet.rows.length ? "Нет совпадений" : "На листе нет сохранённых значений."}
        </Notice>
      )}
    </>
  );
}
