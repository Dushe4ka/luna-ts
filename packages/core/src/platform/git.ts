/**
 * Git на этой машине для самой Luna — только над её собственными репозиториями
 * (теневой репозиторий /undo в каталоге состояния).
 *
 * Конфиг, хуки, `.git/modules` и `.git/info` репозитория пользователя может менять модель
 * (`execute`, в том числе из Docker: `.git` смонтирован), а git выполняет из них команды
 * (`core.fsmonitor`, хуки, filter/textconv/diff-драйверы, `core.worktree`, подмодули…).
 * Поэтому git Luna никогда не читает репозиторий пользователя: `GIT_DIR` всегда указывает
 * на репозиторий Luna, рабочее дерево задаётся явно, глобальный и системный конфиг выключены,
 * унаследованные `GIT_*` отброшены, окружение — без секретов. Без единого определения
 * драйвера атрибуты `filter=`/`diff=` из `.gitattributes` рабочего дерева ничего не запускают.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubEnv } from "./env.ts";
import { type RunOptions, type RunResult, runArgv } from "./process.ts";

const IS_WIN = process.platform === "win32";

/** Подкоманды, которым `textconv` и внешний diff выключаются флагами. */
const DIFF_COMMANDS: ReadonlySet<string> = new Set(["diff", "log", "show"]);

let nullFileCache: string | undefined;
/**
 * Пустой временный файл процесса (на Windows нет `/dev/null`): создаётся один раз, его
 * каталог `luna-git-null-*` удаляется при выходе процесса.
 */
export function tempNullFile(): string {
  if (nullFileCache === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "luna-git-null-"));
    process.once("exit", () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort: временный каталог ОС
      }
    });
    const path = join(dir, "empty");
    writeFileSync(path, "");
    nullFileCache = path;
  }
  return nullFileCache;
}

/** Пустой файл: `/dev/null` на POSIX, пустой временный файл на Windows. */
const nullFile = (): string => (IS_WIN ? tempNullFile() : "/dev/null");

/**
 * Глобальные опции git перед подкомандой: без пейджера; сырые байты (`core.autocrlf`, в Git
 * for Windows по умолчанию `true`, превратил бы LF в CRLF); без fsmonitor, хуков, подмодулей,
 * сетевых протоколов, автоматической уборки и чужих файлов атрибутов/исключений.
 */
export function gitHardening(): string[] {
  const options = [
    "core.autocrlf=false",
    "core.safecrlf=false",
    "core.fsmonitor=false",
    // каталог хуков — файл: `<файл>/<хук>` не существует ни на одной ОС
    `core.hooksPath=${nullFile()}`,
    `core.attributesFile=${nullFile()}`,
    `core.excludesFile=${nullFile()}`,
    "submodule.recurse=false",
    "diff.submodule=short",
    "protocol.allow=never",
    "commit.gpgSign=false",
    "gc.auto=0",
    "maintenance.auto=false",
    "advice.addEmbeddedRepo=false",
  ];
  return ["--no-pager", ...options.flatMap((o) => ["-c", o])];
}

/**
 * Окружение git: окружение процесса без секретов и без унаследованных `GIT_*` (git, запущенный
 * из хука, передал бы свои `GIT_DIR`/`GIT_INDEX_FILE`/`GIT_CONFIG_*`), без глобального и
 * системного конфига, без вопросов в терминал, пейджера, редактора и догрузки объектов.
 * `extra` — переменные самой Luna (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`).
 */
export function gitEnv(
  extra: Record<string, string> = {},
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const inherited = Object.fromEntries(
    Object.entries(base).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
  );
  return {
    ...scrubEnv(inherited),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: nullFile(),
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    GIT_EDITOR: ":",
    // снимки не зависят от того, настроено ли у пользователя имя
    GIT_AUTHOR_NAME: "Luna",
    GIT_AUTHOR_EMAIL: "luna@localhost",
    GIT_COMMITTER_NAME: "Luna",
    GIT_COMMITTER_EMAIL: "luna@localhost",
    ...extra,
  };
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

export type GitRunOptions = Omit<RunOptions, "env"> & {
  /** Репозиторий Luna (`GIT_DIR`). Обязателен: git не ищет репозиторий от `cwd`. */
  gitDir: string;
  /** Рабочее дерево (`GIT_WORK_TREE`); нет — команда без рабочего дерева. */
  workTree?: string;
  /** Свои переменные (например, `GIT_INDEX_FILE`). */
  env?: Record<string, string>;
};

/** Единственный запуск git для самой Luna (см. описание модуля). */
export function runGit(args: readonly string[], opts: GitRunOptions): Promise<RunResult> {
  const { gitDir, workTree, env, ...rest } = opts;
  const own: Record<string, string> = { ...env, GIT_DIR: gitDir };
  if (workTree !== undefined) own.GIT_WORK_TREE = workTree;
  return runArgv(["git", ...gitHardening(), ...hardenArgs(args)], {
    ...rest,
    env: gitEnv(own),
  });
}
