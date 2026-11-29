/** Запуск проектной команды pipeline (format / diagnose / verify) — общая часть. */

import { resolve } from "node:path";
import { type RunResult, runCommand, ShellNotFound, scrubEnv, toAbsPath } from "@luna/core";

export interface ProjectCommandOptions {
  /** `[execute] pass_env`: секретные переменные, которые команда всё же получает. */
  passEnv?: Iterable<string>;
  /** Отмена хода: дерево процесса команды убивается. */
  signal?: AbortSignal | undefined;
}

/**
 * Python `run_sync(command, cwd=workdir, timeout=…, env=scrub_env(os.environ, …))`: командная
 * строка через sh / Git Bash, stdout и stderr раздельно, по таймауту убивается всё дерево,
 * окружение без секретов (кроме `passEnv`). Оболочка не найдена — `ShellNotFound`.
 */
export function runProjectCommand(
  command: string,
  workdir: string,
  timeoutMs: number,
  opts: ProjectCommandOptions = {},
): Promise<RunResult> {
  return runCommand(command, {
    cwd: toAbsPath(resolve(workdir)),
    timeoutMs,
    signal: opts.signal,
    env: scrubEnv(process.env, { passthrough: opts.passEnv ?? [] }),
    stderr: "separate",
  });
}

/** Python `proc.stdout + proc.stderr`. */
export const combined = (r: RunResult): string => r.output + (r.stderrText ?? "");

export { ShellNotFound };
