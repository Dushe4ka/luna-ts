// Маленькие JSON-файлы состояния в userData (окно, одноразовые подсказки). Ошибки не бросаются.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** JSON-объект из файла; нет файла или мусор — пустой объект. */
export function readJson(file: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Записать JSON атомарно (временный файл и переименование); ошибки молча. */
export function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(value, null, 2));
    renameSync(tmp, file);
  } catch {
    // состояние окна не критично: в худшем случае откроется размер по умолчанию
  }
}
