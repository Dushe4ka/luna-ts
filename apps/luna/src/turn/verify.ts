/** Verify-команда проекта и короткий хвост её вывода. Перенос `PY/luna/turn/verify.py`. */

import { splitlines, strip } from "@luna/core";
import {
  combined,
  type ProjectCommandOptions,
  runProjectCommand,
  ShellNotFound,
} from "./command.ts";

export const VERIFY_TAIL_LINES = 40;
const TIMEOUT_S = 300;

export interface VerifyResult {
  ok: boolean;
  /** Последние `VERIFY_TAIL_LINES` строк stdout+stderr. */
  tail: string;
  /** Команду убила отмена хода: результата нет. */
  aborted?: true;
}

/**
 * Запустить `command` в `workdir`. Пустая команда — выключено: `{ ok: true, tail: "" }`.
 * Никогда не бросает: таймаут и ошибки запуска — `ok: false` с сообщением. Секретные
 * переменные убираются из окружения команды, кроме `passEnv` (`[execute] pass_env`).
 */
export async function runVerify(
  command: string,
  workdir: string,
  opts: ProjectCommandOptions = {},
): Promise<VerifyResult> {
  if (!strip(command)) return { ok: true, tail: "" };
  try {
    const r = await runProjectCommand(command, workdir, TIMEOUT_S * 1000, opts);
    if (r.aborted) return { ok: false, tail: "", aborted: true };
    if (r.timedOut) return { ok: false, tail: `verify command timed out after ${TIMEOUT_S}s` };
    const tail = splitlines(combined(r)).slice(-VERIFY_TAIL_LINES).join("\n");
    return { ok: r.exitCode === 0, tail };
  } catch (err) {
    if (err instanceof ShellNotFound) return { ok: false, tail: err.message };
    const what = err instanceof Error ? err.message : String(err);
    return { ok: false, tail: `could not run verify command: ${what}` };
  }
}
