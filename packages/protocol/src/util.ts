import { z } from "zod";

/** JSON-объект с произвольными значениями (аргументы инструментов, extra). */
export const JsonObject = z.record(z.string(), z.unknown());

/**
 * Python `bool(value)` для JSON-значений: ложны `None`, `False`, `0`, `""`, `[]`, `{}`. Здесь,
 * а не в ядре: нужен и клиенту, который от ядра не зависит.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** Делает `switch` исчерпывающим: новый вариант union без обработки не компилируется. */
export function assertNever(value: never, what = "value"): never {
  throw new Error(`unhandled ${what}: ${JSON.stringify(value)}`);
}

/** Из фактических аргументов инструмента. Превью обрезает строку и сворачивает пробелы. */
export function outputDocumentPath(
  name: string,
  args: Record<string, unknown>,
): string | undefined {
  const value = name === "publish_file" ? args.path : name === "write_file" ? args.file_path : null;
  return typeof value === "string" && value.length > 0 && value.length <= 4096 ? value : undefined;
}
