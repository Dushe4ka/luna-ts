/** Проверка типов / линтер проекта после правок. Перенос `PY/luna/turn/diagnose.py`. */

import { join } from "node:path";
import { isFile, ShlexError, shlexSplit, splitlines, strip } from "@luna/core";
import { type ProjectCommandOptions, runProjectCommand } from "./command.ts";
import { which, withPaths } from "./fmt.ts";

const TIMEOUT_MS = 120_000;
const MAX_LINES = 40;

/** Угадать команду диагностики по установленным программам и маркерам проекта. */
export function detect(workdir: string): string {
  const has = (name: string) => isFile(join(workdir, name));
  if (which("ruff") && (has("pyproject.toml") || has("ruff.toml"))) return "ruff check";
  if (which("pyright") && has("pyproject.toml")) return "pyright";
  if (which("tsc") && has("tsconfig.json")) return "tsc --noEmit --pretty false";
  if (which("go") && has("go.mod")) return "go vet ./...";
  if (which("cargo") && has("Cargo.toml")) return "cargo check --message-format short";
  return "";
}

/**
 * Запустить `command` и вернуть сводку диагностики: непустые строки stdout, затем stderr,
 * не больше 40. Чистый результат, отсутствующая программа или сбой — `""`; никогда не бросает.
 */
export async function run(
  command: string,
  workdir: string,
  paths: readonly string[],
  opts: ProjectCommandOptions = {},
): Promise<string> {
  if (!strip(command)) return "";
  let executable: string;
  try {
    executable = shlexSplit(command)[0] ?? "";
  } catch (err) {
    if (err instanceof ShlexError) return "";
    throw err;
  }
  if (!executable || !which(executable)) return "";
  let out: string;
  let err: string;
  let code: number | null;
  try {
    const r = await runProjectCommand(withPaths(command, paths), workdir, TIMEOUT_MS, opts);
    // Python `TimeoutExpired` — `SubprocessError`: сводки нет
    if (r.timedOut || r.aborted) return "";
    out = r.output;
    err = r.stderrText ?? "";
    code = r.exitCode;
  } catch {
    // `ShellNotFound` и ошибки запуска: диагностика лучшее-что-можем, ход не ломает
    return "";
  }
  if (code === 0 && !strip(out) && !strip(err)) return "";
  const lines = splitlines(out + err).filter((line) => strip(line));
  if (lines.length === 0) return "";
  return lines.slice(0, MAX_LINES).join("\n");
}
