/** @jsxImportSource react */
// Diff правки построчно: добавленные и удалённые строки цветами токенов, длинные строки
// прокручиваются внутри блока, а не всей страницы.
import { memo, type ReactNode } from "react";

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
}

/** Больше клеток таблицы LCS не считаем: старое целиком удалено, новое целиком добавлено. */
const MAX_CELLS = 250_000;
/** Строк контекста вокруг правки. */
const CONTEXT = 3;
/** Больше строк не показываем: остальное — одной строкой «ещё N». */
const MAX_LINES = 400;

const splitLines = (text: string): string[] => (text === "" ? [] : text.split(/\r?\n/));

/** Построчный diff двух текстов (LCS): контекст, удалённые и добавленные строки по порядку. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_CELLS) {
    return [
      ...a.map((text) => ({ kind: "del" as const, text })),
      ...b.map((text) => ({ kind: "add" as const, text })),
    ];
  }
  // lcs[i][j] — длина общей подпоследовательности хвостов a[i:] и b[j:]
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = lcs[i] as Uint32Array;
    const below = lcs[i + 1] as Uint32Array;
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] =
        a[i] === b[j]
          ? (below[j + 1] as number) + 1
          : Math.max(below[j] as number, row[j + 1] as number);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "ctx", text: a[i] as string });
      i += 1;
      j += 1;
    } else if ((lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0)) {
      out.push({ kind: "del", text: a[i] as string });
      i += 1;
    } else {
      out.push({ kind: "add", text: b[j] as string });
      j += 1;
    }
  }
  for (; i < n; i += 1) out.push({ kind: "del", text: a[i] as string });
  for (; j < m; j += 1) out.push({ kind: "add", text: b[j] as string });
  return out;
}

type Row = DiffLine | { kind: "gap"; text: string };

/** Длинные участки без правок сворачиваются до {@link CONTEXT} строк у каждой правки. */
function collapse(lines: readonly DiffLine[]): Row[] {
  const changed = lines.map((l) => l.kind !== "ctx");
  const near = (index: number): boolean => {
    for (let k = Math.max(0, index - CONTEXT); k <= index + CONTEXT && k < lines.length; k += 1) {
      if (changed[k]) return true;
    }
    return false;
  };
  const rows: Row[] = [];
  let skipped = 0;
  lines.forEach((line, index) => {
    if (line.kind !== "ctx" || near(index)) {
      if (skipped > 0) rows.push({ kind: "gap", text: `⋯ ${skipped}` });
      skipped = 0;
      rows.push(line);
    } else {
      skipped += 1;
    }
  });
  if (skipped > 0) rows.push({ kind: "gap", text: `⋯ ${skipped}` });
  return rows;
}

const MARK: Readonly<Record<Row["kind"], string>> = { add: "+", del: "−", ctx: " ", gap: " " };

export const DiffView = memo(function DiffView({
  path,
  lines,
  caption,
}: {
  path: string;
  lines: readonly DiffLine[];
  /** Подпись вместо счётчиков «+N −M» (например, у перезаписи без старого текста). */
  caption?: string;
}): ReactNode {
  const added = lines.filter((l) => l.kind === "add").length;
  const removed = lines.filter((l) => l.kind === "del").length;
  const rows = collapse(lines);
  const shown = rows.slice(0, MAX_LINES);
  return (
    <figure className="diff">
      <figcaption className="diff__head">
        <span className="diff__path">{path}</span>
        {caption !== undefined ? (
          <span className="diff__caption">{caption}</span>
        ) : (
          <span className="diff__counts">
            <span className="diff__plus">{`+${added}`}</span>
            <span className="diff__minus">{`−${removed}`}</span>
          </span>
        )}
      </figcaption>
      {/* прокрутка по горизонтали — у блока; tabIndex — чтобы её достать с клавиатуры */}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: прокручиваемая область */}
      <pre className="diff__body" tabIndex={0}>
        {shown.map((row, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: строки diff неизменны
          <span key={index} className={`diff__line diff__line--${row.kind}`}>
            <span className="diff__mark" aria-hidden="true">
              {MARK[row.kind]}
            </span>
            {row.kind === "add" && <span className="visually-hidden">добавлено: </span>}
            {row.kind === "del" && <span className="visually-hidden">удалено: </span>}
            {row.text === "" ? " " : row.text}
          </span>
        ))}
        {rows.length > shown.length && (
          <span className="diff__line diff__line--gap">{`⋯ ещё ${rows.length - shown.length}`}</span>
        )}
      </pre>
    </figure>
  );
});
