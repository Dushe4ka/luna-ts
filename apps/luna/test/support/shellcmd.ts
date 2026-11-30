/**
 * Команды для тестов pipeline (аналог `PY/tests/shellcmd.py`): вместо `python -c` — скрипт,
 * который запускает сам bun (он есть на любой ОС; оболочка — sh или Git Bash).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { shlexQuote } from "@luna/core";

/** Путь с прямыми слэшами (Git Bash на Windows понимает `C:/…`). */
export const posix = (path: string): string => path.replaceAll("\\", "/");

/** Командная строка: `bun <dir>/<name>.js` с телом `js`. */
export function bunScript(dir: string, name: string, js: string): string {
  const path = join(dir, `${name}.js`);
  writeFileSync(path, js);
  return `${shlexQuote(posix(process.execPath))} ${shlexQuote(posix(path))}`;
}
