export const separators = {
  ",": "Запятая",
  ";": "Точка с запятой",
  "\t": "Табуляция",
  "|": "Вертикальная черта",
} as const;

export type Separator = keyof typeof separators;
export const MAX_COLUMNS = 128;
export const MAX_RECORD = 256 * 1024;

// Одна запись может занимать несколько физических строк. Кавычка открывает
// поле только в начале, поэтому дюймы и кавычки в обычном тексте сохраняются.
export function* csvRecords(text: string, sep: Separator, partial = false) {
  let cells: string[] = [];
  let starts: number[] = [];
  let start = 0;
  let field = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    // CR в конце блока может быть первой половиной CRLF.
    if (partial && (char === undefined || (char === "\r" && i + 1 === text.length))) return start;
    if (char === undefined && i === start) return start;
    if (i - start > MAX_RECORD) throw Error("Запись CSV длиннее 262 144 символов.");
    if (quoted) {
      if (char === undefined) throw Error("Не закрыты кавычки. Проверьте разделитель файла.");
      if (char === '"') {
        if (text[i + 1] === '"') i++;
        else quoted = false;
      }
      continue;
    }
    if (char === '"' && i === field) {
      quoted = escaped = true;
      continue;
    }
    if (char !== sep && char !== "\n" && char !== "\r" && char !== undefined) continue;
    if (cells.length === MAX_COLUMNS)
      throw Error("Больше 128 столбцов. Проверьте разделитель файла.");
    starts.push(field);
    const raw = text.slice(field, i);
    cells.push(
      escaped
        ? raw
            .slice(1)
            .replace(/"[ \t]*$/, "")
            .replaceAll('""', '"')
        : raw,
    );
    escaped = false;
    if (char !== sep) {
      if (i !== start) yield { cells, starts, end: i };
      cells = [];
      starts = [];
      if (char === "\r" && text[i + 1] === "\n") i++;
      start = i + 1;
    }
    field = i + 1;
  }
  return text.length;
}

/** Смещения полей нужны серверу, просмотр использует только значения ячеек. */
export function* records(text: string, sep: Separator, partial = false) {
  const rows = csvRecords(text, sep, partial);
  for (;;) {
    const row = rows.next();
    if (row.done) return row.value;
    yield row.value.cells;
  }
}

export function detectSeparator(text: string, tsv: boolean): Separator {
  const sample = text.slice(0, 64 * 1024);
  const candidates: Separator[] = tsv ? ["\t", ",", ";", "|"] : [",", ";", "\t", "|"];
  let best: Separator = tsv ? "\t" : ",";
  let score = 0;
  for (const sep of candidates) {
    const widths = new Map<number, number>();
    let count = 0;
    let consistent = 0;
    try {
      for (const row of records(sample, sep, sample.length < text.length)) {
        if (row.length > 1) {
          const n = (widths.get(row.length) ?? 0) + 1;
          widths.set(row.length, n);
          consistent = Math.max(consistent, n);
        }
        if (++count === 32) break;
      }
    } catch {
      continue;
    }
    // При равной структуре «Орёл;1,23» запятая относится к числу.
    const decimal = sep === "," && /\d,\d/.test(sample) && /[;|\t]/.test(sample);
    const rank = consistent ? consistent / count + consistent / 100 - (decimal ? 0.005 : 0) : 0;
    if (rank > score) {
      best = sep;
      score = rank;
    }
  }
  return best;
}
