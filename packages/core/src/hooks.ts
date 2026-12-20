/**
 * Точки хуков вокруг цикла: функции и пользовательские командные хуки из конфига.
 * Перенос `PY/packages/luna-core/src/luna_core/hooks.py`.
 */
import { statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { LunaError } from "./errors.ts";
import { scrubEnv } from "./platform/env.ts";
import type { AbsPath } from "./platform/paths.ts";
import { type RunResult, runCommand, ShellNotFound } from "./platform/process.ts";
import { fnmatch } from "./policy/fnmatch.ts";
import { pyFormatG, pyJsonDumps, pyRepr, pyStr, splitWords, strip } from "./policy/pystr.ts";
import { shlexSplit } from "./policy/shlex.ts";
import { readTextBounded } from "./util/fsx.ts";
import type { Workspace } from "./workspace.ts";

export const HOOK_POINTS = [
  "session_start",
  "pre_tool",
  "post_tool",
  "turn_end",
  "pre_compact",
] as const;

export type HookPoint = (typeof HOOK_POINTS)[number];

/** Запись `[[hooks]]` из конфига. */
export interface HookEntry {
  event: HookPoint;
  command: string;
  /** Нет или `null` — любой инструмент. */
  match?: string | null;
  /** Секунды. */
  timeout?: number;
}

/** Чего просит хук. */
export interface HookResult {
  block?: boolean;
  message?: string;
  args?: Record<string, unknown>;
  context?: string;
  notices?: readonly string[];
}

/** Сводный результат всех хуков точки. */
export interface MergedHookResult {
  block: boolean;
  /** Обязательная проверка не состоялась, продолжать ход нельзя. */
  fatal?: boolean;
  message: string;
  context: string;
  args?: Record<string, unknown>;
  notices: string[];
}

/** `signal` отменяется вместе с ходом: хук должен бросить работу (команда убивается). */
export type HookFn = ((
  payload: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<HookResult | null | undefined>) & { hookName?: string };

interface Entry {
  fn: HookFn;
  match: string;
  timeoutMs: number;
  required?: boolean;
  verifyScript?: () => boolean;
}

const TIMED_OUT: unique symbol = Symbol("timed out");
const ABORTED: unique symbol = Symbol("aborted");

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<T | typeof TIMED_OUT | typeof ABORTED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  const expired = new Promise<typeof TIMED_OUT | typeof ABORTED>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    onAbort = () => resolve(ABORTED);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, expired]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  });
}

function checkPoint(point: string): asserts point is HookPoint {
  if (!(HOOK_POINTS as readonly string[]).includes(point)) {
    throw new LunaError(
      `unknown hook point ${pyRepr(point)}; expected one of (${HOOK_POINTS.map(pyRepr).join(", ")})`,
    );
  }
}

/** Упорядоченный реестр хуков по точкам. */
export class Hooks {
  readonly #hooks = new Map<HookPoint, Entry[]>(HOOK_POINTS.map((p) => [p, []]));

  /** Зарегистрировать `fn` в `point` (`match` фильтрует имена инструментов). */
  add(point: HookPoint, fn: HookFn, opts: { match?: string; timeoutMs?: number } = {}): void {
    checkPoint(point);
    this.#entries(point).push({
      fn,
      match: opts.match ?? "*",
      timeoutMs: opts.timeoutMs ?? 60_000,
    });
  }

  /** Добавить все хуки `other`. */
  extend(other: Hooks): void {
    for (const point of HOOK_POINTS) this.#entries(point).push(...other.#entries(point));
  }

  /** Проверить команды до запуска ребёнка. Функции хоста и порядок проверок сохраняются. */
  forWorktree(
    project: Workspace,
    copy: Workspace,
    tools: readonly string[],
    resumed: boolean,
  ): Hooks | string {
    const hooks = new Hooks();
    for (const point of HOOK_POINTS) {
      for (const entry of this.#entries(point)) {
        const { fn } = entry;
        if (fn instanceof CommandHook) {
          if (point === "pre_compact" || (resumed && point === "session_start")) continue;
          if (
            (point === "pre_tool" || point === "post_tool") &&
            !tools.some((name) => fnmatch(name, entry.match))
          )
            continue;
          const verifyScript = checkWorktreeCommand(point, fn.command, project, copy, resumed);
          if (typeof verifyScript === "string") return verifyScript;
          hooks.#entries(point).push({
            ...entry,
            ...(verifyScript ? { verifyScript } : {}),
            fn: new CommandHook(fn.command, {
              cwd: copy.root,
              timeoutMs: fn.timeoutMs,
              envPassthrough: fn.envPassthrough,
              ...(fn.shell ? { shell: fn.shell } : {}),
            }),
            // Например, скрипт проверки мог не попасть в снимок из-за .gitignore.
            required: point === "pre_tool",
          });
        } else {
          hooks.#entries(point).push(entry);
        }
      }
    }
    return hooks;
  }

  /** Число хуков во всех точках. */
  get size(): number {
    let n = 0;
    for (const entries of this.#hooks.values()) n += entries.length;
    return n;
  }

  /**
   * Запустить хуки `point` по порядку и слить их результаты. Хуки видят `payload.args`,
   * изменённые предыдущими; первый блокирующий хук останавливает цепочку. Исключение или
   * таймаут хука становится уведомлением. В рабочей копии сбой команды pre_tool
   * блокирует действие. Отмена `signal` обрывает цепочку сразу.
   */
  async run(
    point: HookPoint,
    payload: Record<string, unknown>,
    opts: { tool?: string; signal?: AbortSignal | undefined } = {},
  ): Promise<MergedHookResult> {
    checkPoint(point);
    const notices: string[] = [];
    const contexts: string[] = [];
    let block = false;
    let message = "";
    let args: Record<string, unknown> | undefined;
    const current: Record<string, unknown> = { ...payload, event: point };
    const { signal } = opts;
    for (const entry of this.#entries(point)) {
      if (signal?.aborted) break;
      if (opts.tool !== undefined && !fnmatch(opts.tool, entry.match)) continue;
      const name = entry.fn.hookName || entry.fn.name || "<hook>";
      let result: HookResult | null | undefined;
      try {
        const work = Promise.resolve().then(() => {
          // Предыдущий вызов инструмента мог изменить скрипт уже после создания копии.
          if (entry.verifyScript && !entry.verifyScript()) {
            throw new LunaError(`Скрипт хука ${point} изменился в рабочей копии.`);
          }
          return entry.fn(current, signal);
        });
        work.catch(() => {}); // ответ после отмены никому не нужен
        const outcome = await withTimeout(work, entry.timeoutMs, signal);
        if (outcome === ABORTED) break;
        if (outcome === TIMED_OUT) {
          result = {
            notices: [`hook ${name} timed out after ${pyFormatG(entry.timeoutMs / 1000)}s`],
          };
        } else result = outcome;
      } catch (err) {
        const what = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        result = { notices: [`hook ${name} failed: ${what}`] };
      }
      if (result == null) continue;
      if (entry.required && result.notices?.length) {
        return {
          block: true,
          fatal: true,
          message:
            "Не удалось выполнить проверку pre_tool в рабочей копии. Действие заблокировано.",
          context: "",
          notices,
        };
      }
      notices.push(...(result.notices ?? []));
      if (result.context) contexts.push(result.context);
      if (result.args !== undefined) {
        current.args = result.args;
        args = result.args;
      }
      if (result.block) {
        block = true;
        message = result.message ?? "";
        break;
      }
    }
    const merged: MergedHookResult = { block, message, context: contexts.join("\n\n"), notices };
    if (args !== undefined) merged.args = args;
    return merged;
  }

  #entries(point: HookPoint): Entry[] {
    return this.#hooks.get(point) as Entry[];
  }
}

/** Проверка явных путей. На старой ветке доверяем только совпадающему прямому скрипту. */
function checkWorktreeCommand(
  point: HookPoint,
  command: string,
  project: Workspace,
  copy: Workspace,
  resumed: boolean,
): string | (() => boolean) | null {
  const refusal = `Не удалось проверить хук ${point} в рабочей копии. Проверьте скрипт и начните новую задачу.`;
  try {
    const words = shlexSplit(command);
    // Исходная строка и слова после снятия кавычек и экранирования пробелов.
    const normalize = (s: string) => s.replaceAll("\\", "/").normalize().toLowerCase();
    const root = normalize(project.root);
    if ([command, ...words].some((word) => normalize(word).includes(root))) {
      return `Хук ${point} ссылается на абсолютный путь исходного проекта. Используйте относительный путь.`;
    }
    if (!resumed && point !== "pre_tool") return null;
    const [program, arg] = words;
    let script: string | undefined;
    if (words.length === 1 && program?.startsWith("./")) script = program;
    if (words.length === 2 && ["sh", "bash", ".", "source"].includes(program ?? "")) script = arg;
    if (!script || /^[-/~]|[$`;&|<>*?]/.test(script)) return resumed ? refusal : null;
    // Некоторые оболочки возвращают 2 и при отсутствии скрипта, и при явном запрете.
    const verify = () => {
      const path = copy.resolve(script);
      const original = project.resolve(script);
      if (!project.contains(original)) return false;
      const size = statSync(original).size;
      if (size > 1024 * 1024 || statSync(path).size !== size) return false;
      return readTextBounded(original, size) === readTextBounded(path, size);
    };
    return verify() ? verify : refusal;
  } catch {
    return refusal;
  }
}

export interface CommandHookOptions {
  cwd: AbsPath;
  /** По умолчанию 60 с. */
  timeoutMs?: number;
  /** Секретные переменные, которые команда всё же получает. */
  envPassthrough?: Iterable<string>;
  /** Префикс argv оболочки (для тестов); по умолчанию `findShell()`. */
  shell?: () => readonly string[];
}

/** Экземпляр вызывается как функция-хук: `await hook(payload)`. */
export interface CommandHook {
  // biome-ignore lint/style/useShorthandFunctionType: интерфейс сливается с классом `CommandHook`
  (payload: Record<string, unknown>, signal?: AbortSignal): Promise<HookResult>;
}

/**
 * Пользовательский хук: команда оболочки, которой JSON-payload подаётся на stdin.
 * Как и `execute`, команда получает окружение без секретов (`SECRET_ENV_PATTERNS`), кроме
 * имён из `envPassthrough`. По таймауту убивается всё дерево процесса.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: вызываемый класс — сигнатура вызова в интерфейсе
export class CommandHook {
  // только `declare`: экземпляр — функция `self` из конструктора, значения ставит
  // `defineProperties`; инициализаторы полей попали бы на выброшенный `this`
  declare readonly command: string;
  declare readonly cwd: AbsPath;
  declare readonly timeoutMs: number;
  declare readonly envPassthrough: readonly string[];
  declare readonly hookName: string;
  declare readonly shell: (() => readonly string[]) | undefined;

  constructor(command: string, opts: CommandHookOptions) {
    const self = ((payload: Record<string, unknown>, signal?: AbortSignal) =>
      runHook(self, payload, signal)) as unknown as CommandHook;
    Object.setPrototypeOf(self, new.target.prototype);
    const first = splitWords(command)[0];
    Object.defineProperties(self, {
      command: { value: command, enumerable: true },
      cwd: { value: opts.cwd, enumerable: true },
      timeoutMs: { value: opts.timeoutMs ?? 60_000, enumerable: true },
      envPassthrough: { value: Object.freeze([...(opts.envPassthrough ?? [])]), enumerable: true },
      hookName: { value: first ?? "command", enumerable: true },
      shell: { value: opts.shell, enumerable: true },
    });
    // biome-ignore lint/correctness/noConstructorReturn: экземпляр — сама функция-хук
    return self;
  }
}
// экземпляры — функции: `call`/`apply`/`bind` остаются доступны
Object.setPrototypeOf(CommandHook.prototype, Function.prototype);

/** Код выхода 0 — продолжить (stdout — контекст), 2 — заблокировать, иное — уведомление. */
async function runHook(
  hook: CommandHook,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<HookResult> {
  const cmd = hook.command;
  let result: RunResult;
  try {
    result = await runCommand(
      cmd,
      {
        cwd: hook.cwd,
        timeoutMs: hook.timeoutMs,
        signal,
        env: scrubEnv(process.env, { passthrough: hook.envPassthrough }),
        input: pyJsonDumps(payload),
        stderr: "separate",
      },
      hook.shell,
    );
  } catch (err) {
    if (err instanceof ShellNotFound)
      return { notices: [`hook \`${cmd}\` not run: ${err.message}`] };
    throw err;
  }
  if (result.aborted) return { notices: [`hook \`${cmd}\` cancelled`] };
  if (result.timedOut) {
    return { notices: [`hook \`${cmd}\` timed out after ${pyFormatG(hook.timeoutMs / 1000)}s`] };
  }
  const stdout = result.output;
  const stderr = result.stderrText ?? "";
  if (result.exitCode === 0) return { context: strip(stdout) };
  if (result.exitCode === 2) {
    return { block: true, message: strip(stderr || stdout) || `blocked by hook \`${cmd}\`` };
  }
  // Python `stderr.strip()[:300]` — по кодовым точкам
  const tail = Array.from(strip(stderr)).slice(0, 300).join("");
  return { notices: [`hook \`${cmd}\` exited ${returnCode(result)}: ${tail}`] };
}

/** Python `Popen.returncode`: убитый сигналом процесс — отрицательный номер сигнала. */
function returnCode(result: RunResult): number | string {
  if (result.exitCode !== null) return result.exitCode;
  const num = result.signal === undefined ? undefined : osConstants.signals[result.signal];
  return num === undefined ? "None" : -num;
}

/** `Hooks` из таблиц `[[hooks]]` конфига (неверные записи пропускаются). */
export function loadCommandHooks(
  entries: readonly HookEntry[],
  cwd: AbsPath,
  opts: { envPassthrough?: Iterable<string> } = {},
): Hooks {
  const hooks = new Hooks();
  const passthrough = [...(opts.envPassthrough ?? [])];
  for (const entry of entries ?? []) {
    const raw = entry as unknown as Record<string, unknown>;
    const point = raw.event;
    const command = raw.command;
    if (typeof point !== "string" || !(HOOK_POINTS as readonly string[]).includes(point)) continue;
    if (typeof command !== "string" || !strip(command)) continue;
    const timeout = raw.timeout === undefined ? 60 : Number(raw.timeout);
    if (Number.isNaN(timeout)) continue;
    const match = raw.match; // нет или null — любой инструмент
    hooks.add(
      point as HookPoint,
      new CommandHook(command, { cwd, timeoutMs: timeout * 1000, envPassthrough: passthrough }),
      { match: match == null ? "*" : pyStr(match), timeoutMs: (timeout + 5) * 1000 },
    );
  }
  return hooks;
}
