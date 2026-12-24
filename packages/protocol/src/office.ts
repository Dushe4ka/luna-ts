/** Исключённые ветви не участвуют ни в нумерации блоков, ни в их тексте. */
export function skipOfficeContent(tag: string) {
  return tag === "del" || tag === "Fallback" || tag === "instrText";
}

type Attributes = Record<string, string>;
export const XLSX_COLUMNS = 16_384;

function hidden(value: string | undefined, fallback = false) {
  if (value === undefined) return fallback;
  return !["0", "false"].includes(value.trim().toLowerCase());
}

export function hiddenXlsxRow(row: Attributes, defaults?: Attributes) {
  return (
    hidden(row.hidden, hidden(defaults?.zeroHeight)) ||
    Number(row.ht ?? defaults?.defaultRowHeight) === 0
  );
}

/** Суммы границ интервалов исключают повторный обход перекрывающихся диапазонов.
 * Нумерация с единицы. Некорректный диапазон нельзя считать видимым. */
export function hiddenXlsxColumns(columns: Attributes[], defaults?: Attributes) {
  const zeroWidth = Number(defaults?.defaultColWidth) === 0;
  if (!zeroWidth && !columns.length) return new Int32Array(0);
  const mask = new Int32Array(XLSX_COLUMNS + 2);
  const explicitWidths = zeroWidth ? new Int32Array(XLSX_COLUMNS + 2) : undefined;
  for (const attrs of columns) {
    const width = Number(attrs.width);
    const ranges =
      hidden(attrs.hidden) || width === 0 ? mask : width > 0 ? explicitWidths : undefined;
    if (!ranges) continue;
    const first = Number(attrs.min);
    const last = Number(attrs.max);
    if (
      !Number.isInteger(first) ||
      !Number.isInteger(last) ||
      first < 1 ||
      first > last ||
      last > XLSX_COLUMNS
    )
      return null;
    ranges[first] = (ranges[first] ?? 0) + 1;
    ranges[last + 1] = (ranges[last + 1] ?? 0) - 1;
  }
  let depth = 0;
  let widths = 0;
  for (let col = 1; col <= XLSX_COLUMNS; col++) {
    depth += mask[col] ?? 0;
    widths += explicitWidths?.[col] ?? 0;
    mask[col] = depth > 0 || (explicitWidths && widths === 0) ? 1 : 0;
  }
  return mask;
}
