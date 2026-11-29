/** Автоформатирование тронутых файлов после мутирующего хода. Перенос `PY/luna/turn/fmt.py`. */

import { statSync } from "node:fs";
import { join } from "node:path";
import { shlexQuote, strip } from "@luna/core";
import { type ProjectCommandOptions, runProjectCommand } from "./command.ts";

const TIMEOUT_MS = 60_000;

/** Python `Path.is_file()`. */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Python `shutil.which(...)` — есть ли программа в PATH. */
export const which = (bin: string): boolean => Bun.which(bin) !== null;

/** Угадать команду форматирования по маркерам проекта и установленным программам. */
export function detect(workdir: string): string {
  const has = (name: string) => isFile(join(workdir, name));
  if (which("ruff") && (has("pyproject.toml") || has("ruff.toml"))) return "ruff format";
  if (which("black") && has("pyproject.toml")) return "black -q";
  if (which("prettier") && has("package.json")) return "prettier -w";
  if (which("gofmt") && has("go.mod")) return "gofmt -w";
  if (which("rustfmt") && has("Cargo.toml")) return "rustfmt";
  return "";
}

/**
 * Python: `command` и каждый путь отдельным словом shell с префиксом `./` (`shlex.quote`):
 * метасимволы в имени файла не исполняются, а имя `--version` не читается как опция.
 */
export function withPaths(command: string, paths: readonly string[]): string {
  return paths.length ? `${command} ${paths.map((p) => shlexQuote(`./${p}`)).join(" ")}` : command;
}

/**
 * Запустить `command` над `paths` (или над всем проектом, если путей нет). Никогда не бросает.
 * Возвращает пути, на которые указала команда (пусто при сбое или пустой команде), — чтобы
 * сообщить, сколько файлов тронуто.
 */
export async function run(
  command: string,
  workdir: string,
  paths: readonly string[],
  opts: ProjectCommandOptions = {},
): Promise<string[]> {
  if (!strip(command)) return [];
  try {
    const r = await runProjectCommand(withPaths(command, paths), workdir, TIMEOUT_MS, opts);
    // Python `TimeoutExpired` (`SubprocessError`) и ненулевой код — «ничего не отформатировано»
    if (r.timedOut || r.aborted || r.exitCode !== 0) return [];
  } catch {
    // Python ловит `ShellNotFound` и `OSError` (например, нет каталога): ход не ломается
    return [];
  }
  return [...paths];
}
