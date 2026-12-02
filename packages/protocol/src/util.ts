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
