/**
 * Git на этой машине для самой Luna (снимки /undo, сведения о дереве).
 *
 * Конфиг и `.gitattributes` репозитория может менять модель (`execute`, в том числе из
 * Docker: `.git` смонтирован), а git выполняет из них команды: `core.fsmonitor`, хуки,
 * фильтры `clean`/`smudge`/`process`, `textconv` и внешние diff-драйверы. Поэтому здесь
 * всё это выключено, а окружение — без секретов.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubEnv } from "./env.ts";
import { type RunOptions, type RunResult, runArgv } from "./process.ts";

const IS_WIN = process.platform === "win32";

/** Сырые байты рабочей копии: без перевода концов строк и его проверок. */
export const GIT_EXACT_BYTES: readonly string[] = [
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.safecrlf=false",
];

const CONFIG_TIMEOUT_MS = 30_000;
const CONFIG_MAX_OUTPUT = 1_000_000;
/** Команды, у которых `textconv` и внешний diff выключаются флагами. */
const DIFF_COMMANDS: ReadonlySet<string> = new Set(["diff", "log", "show"]);

let noHooksDir: string | undefined;
/** Каталог хуков, в котором ничего нет: `/dev/null` на POSIX, пустой временный на Windows. */
function noHooks(): string {
  if (!IS_WIN) return "/dev/null";
  noHooksDir ??= mkdtempSync(join(tmpdir(), "luna-no-hooks-"));
  return noHooksDir;
}

/** Глобальные опции git перед подкомандой: без пейджера, сырые байты, без fsmonitor и хуков. */
export function gitHardening(): string[] {
  return [
    "--no-pager",
    ...GIT_EXACT_BYTES,
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.hooksPath=${noHooks()}`,
    "-c",
    "commit.gpgSign=false",
  ];
}

/**
 * Окружение git: окружение процесса и `extra` без секретов, без системного конфига, без
 * вопросов в терминал, пейджера, редактора и догрузки объектов с promisor-удалённого.
 */
export function gitEnv(
  extra: Record<string, string> = {},
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  return {
    ...scrubEnv({ ...base, ...extra }),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PAGER: "cat",
    GIT_EDITOR: ":",
  };
}

/**
 * Имена filter-драйверов из конфига (`filter.<имя>.<ключ>`). `git config` только читает
 * файлы и ничего не выполняет.
 */
async function filterDrivers(cwd: RunOptions["cwd"], env: Record<string, string>) {
  const r = await runArgv(
    ["git", ...gitHardening(), "config", "--null", "--get-regexp", "^filter\\."],
    { cwd, env, timeoutMs: CONFIG_TIMEOUT_MS, stderr: "discard", maxOutput: CONFIG_MAX_OUTPUT },
  );
  const names = new Set<string>();
  if (r.exitCode !== 0) return names;
  for (const entry of r.output.split("\0")) {
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const last = key.lastIndexOf(".");
    if (key.startsWith("filter.") && last > "filter".length) {
      names.add(key.slice("filter.".length, last));
    }
  }
  return names;
}

/**
 * Переопределения, выключающие каждый filter-драйвер (пустая команда — содержимое как есть).
 * Через `GIT_CONFIG_COUNT`, а не `-c`: имя драйвера может содержать `=`. Добавляются после
 * уже заданных в окружении, чтобы победить их.
 */
function withDisabledFilters(
  env: Record<string, string>,
  names: Iterable<string>,
): Record<string, string> {
  const out = { ...env };
  const existing = env.GIT_CONFIG_COUNT ?? "";
  let n = /^\d+$/.test(existing) ? Number(existing) : 0;
  for (const name of names) {
    for (const [key, value] of [
      ["clean", ""],
      ["smudge", ""],
      ["process", ""],
      ["required", "false"],
    ] as const) {
      out[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${key}`;
      out[`GIT_CONFIG_VALUE_${n}`] = value;
      n++;
    }
  }
  if (n) out.GIT_CONFIG_COUNT = String(n);
  return out;
}

/** У `diff`/`log`/`show` — `--no-textconv --no-ext-diff` сразу после подкоманды. */
function hardenArgs(args: readonly string[]): string[] {
  const out = [...args];
  let i = 0;
  // глобальные опции перед подкомандой (`-c k=v` — две позиции)
  while (i < out.length && (out[i] ?? "").startsWith("-")) i += out[i] === "-c" ? 2 : 1;
  if (DIFF_COMMANDS.has(out[i] ?? "")) out.splice(i + 1, 0, "--no-textconv", "--no-ext-diff");
  return out;
}

export type GitRunOptions = Omit<RunOptions, "env"> & { env?: Record<string, string> };

/**
 * Единственный запуск git для самой Luna. `env` — только свои переменные (например,
 * `GIT_INDEX_FILE`); остальное берётся из окружения процесса без секретов.
 */
export async function runGit(args: readonly string[], opts: GitRunOptions): Promise<RunResult> {
  const env = gitEnv(opts.env);
  const drivers = await filterDrivers(opts.cwd, env);
  return runArgv(["git", ...gitHardening(), ...hardenArgs(args)], {
    ...opts,
    env: withDisabledFilters(env, drivers),
  });
}
