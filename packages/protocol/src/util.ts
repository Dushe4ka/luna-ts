import { z } from "zod";

/** JSON-объект с произвольными значениями (аргументы инструментов, extra). */
export const JsonObject = z.record(z.string(), z.unknown());

/** Делает `switch` исчерпывающим: новый вариант union без обработки не компилируется. */
export function assertNever(value: never, what = "value"): never {
  throw new Error(`unhandled ${what}: ${JSON.stringify(value)}`);
}
