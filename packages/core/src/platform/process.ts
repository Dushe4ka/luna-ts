import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { LunaError } from "../errors.ts";
import type { AbsPath } from "./paths.ts";
import { winJobs } from "./winjob.ts";

const IS_WIN = process.platform === "win32";
export const DEFAULT_MAX_OUTPUT = 64_000;
/** Сколько ждать закрытия pipe после выхода процесса (внук мог унести pipe с собой). */
const PIPE_GRACE_MS = 300;

export interface RunOptions {
  cwd: AbsPath;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /**
   * Окружение дочернего процесса. Обязательно: каждый вызов сам решает, что передать
   * (обычно `scrubEnv(...)` — без секретов); `process.env` целиком — только явно.
   */
  env: Record<string, string | undefined>;
  maxOutput?: number | undefined;
  /**
   * `"merge"` (по умолчанию) — stderr вперемешку со stdout; `"discard"` — stderr отброшен;
   * `"separate"` — stderr отдельно, в `RunResult.stderrText`.
   */
  stderr?: "merge" | "discard" | "separate" | undefined;
  /** Текст для stdin: пишется целиком, затем stdin закрывается. Нет — stdin закрыт сразу. */
  input?: string | undefined;
}

export interface RunResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  /** Вывод длиннее `maxOutput`: середина вырезана `capOutput`. */
  truncated: boolean;
  /** Только при `stderr: "separate"`: stderr (сообщение об ошибке запуска — тоже здесь). */
  stderrText?: string;
  /** Процесс убит сигналом (`exitCode` тогда `null`): имя сигнала, напр. `"SIGKILL"`. */
  signal?: NodeJS.Signals;
}

export class ShellNotFound extends LunaError {
  override name = "ShellNotFound";
}

/**
 * Единственное место, где запускаются дочерние процессы: stdin закрыт (или получает `input`),
 * stdout+stderr собираются вместе (или stderr отбрасывается, или собирается отдельно), вывод
 * декодируется как UTF-8, окно скрыто, на POSIX процесс — лидер своей группы (убивается
 * вместе с потомками).
 */
export function runArgv(argv: readonly string[], opts: RunOptions): Promise<RunResult> {
  const [command, ...args] = argv;
  if (command === undefined) throw new LunaError("empty argv");
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: [
        opts.input === undefined ? "ignore" : "pipe",
        "pipe",
        opts.stderr === "discard" ? "ignore" : "pipe",
      ],
      detached: !IS_WIN,
      windowsHide: true,
    });
    if (IS_WIN && child.pid !== undefined) winJobs()?.track(child.pid);
    if (opts.input !== undefined && child.stdin) {
      // процесс может выйти, не дочитав stdin: EPIPE здесь — не ошибка вызова
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
    const separate = opts.stderr === "separate";
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = separate ? [] : chunks;
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));

    let timedOut = false;
    let aborted = false;
    let settled = false;
    const kill = () => {
      if (child.pid !== undefined) killTree(child.pid);
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);

    const finish = (
      exitCode: number | null,
      override?: string,
      signal: NodeJS.Signals | null = null,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (IS_WIN && child.pid !== undefined) winJobs()?.forget(child.pid);
      opts.signal?.removeEventListener("abort", onAbort);
      const decode = (parts: Buffer[]) => new TextDecoder().decode(Buffer.concat(parts));
      const limit = opts.maxOutput ?? DEFAULT_MAX_OUTPUT;
      if (separate) {
        const text = override === undefined ? decode(chunks) : "";
        const errText = override ?? decode(errChunks);
        resolve({
          exitCode,
          output: capOutput(text, limit),
          timedOut,
          aborted,
          truncated: text.length > limit || errText.length > limit,
          stderrText: capOutput(errText, limit),
          ...(signal ? { signal } : {}),
        });
        return;
      }
      const text = override ?? decode(chunks);
      resolve({
        exitCode,
        output: capOutput(text, limit),
        timedOut,
        aborted,
        truncated: text.length > limit,
        ...(signal ? { signal } : {}),
      });
    };

    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => finish(127, `failed to start ${command}: ${err.message}`));
    child.on("close", (code, signal) => finish(code, undefined, signal));
    child.on("exit", (code, signal) => {
      setTimeout(() => {
        if (settled) return;
        kill();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, undefined, signal);
      }, PIPE_GRACE_MS);
    });
  });
}

/**
 * Командная строка через sh (POSIX) или Git Bash (Windows); stderr слит в stdout
 * (при `stderr: "separate"` — отдельно, в `stderrText`).
 * `shell` — префикс argv оболочки (по умолчанию `findShell()`); бросает `ShellNotFound`.
 */
export function runCommand(
  command: string,
  opts: RunOptions,
  shell: () => readonly string[] = defaultShell,
): Promise<RunResult> {
  const merge = opts.stderr === "separate" ? "" : "exec 2>&1\n";
  return runArgv([...shell(), `${merge}${command}`], opts);
}

export function killTree(pid: number): void {
  if (IS_WIN) {
    if (winJobs()?.kill(pid)) return;
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // процесс уже завершился
    }
  }
}

export function capOutput(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half)}\n… [${text.length - limit} characters truncated] …\n${text.slice(-half)}`;
}

type Which = (bin: string) => string | null;

export interface ShellLookup {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  which?: Which;
  exists?: (path: string) => boolean;
}

export function gitBashCandidates(env: Record<string, string | undefined>, which: Which): string[] {
  const out: string[] = [];
  if (env.LUNA_GIT_BASH_PATH) out.push(env.LUNA_GIT_BASH_PATH);
  if (env.LOCALAPPDATA) out.push(win32.join(env.LOCALAPPDATA, "luna", "git", "bin", "bash.exe"));
  for (const base of [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]) {
    if (base) out.push(win32.join(base, "Git", "bin", "bash.exe"));
  }
  const git = which("git");
  if (git) out.push(win32.join(win32.dirname(win32.dirname(git)), "bin", "bash.exe"));
  return [...new Set(out)];
}

const WSL_LAUNCHER = /\\(System32|SysWOW64|Sysnative)\\bash\.exe$/i;

/** Префикс argv оболочки: `["/bin/sh", "-c"]` или `[<Git Bash>, "-c"]`. */
export function findShell(lookup: ShellLookup = {}): string[] {
  const platform = lookup.platform ?? process.platform;
  if (platform !== "win32") return ["/bin/sh", "-c"];
  const env = lookup.env ?? process.env;
  const which = lookup.which ?? ((bin: string) => Bun.which(bin));
  const exists = lookup.exists ?? existsSync;
  for (const candidate of gitBashCandidates(env, which)) {
    if (!WSL_LAUNCHER.test(candidate) && exists(candidate)) return [candidate, "-c"];
  }
  throw new ShellNotFound(
    "Git Bash not found. Install Git for Windows or set LUNA_GIT_BASH_PATH (luna doctor explains).",
  );
}

/** Python `describe_shell`: одна строка для системного промпта и `luna doctor`. */
export function describeShell(lookup: ShellLookup = {}): string {
  if ((lookup.platform ?? process.platform) !== "win32") return "sh (POSIX)";
  let path: string;
  try {
    path = findShell(lookup)[0] as string;
  } catch (err) {
    if (err instanceof ShellNotFound) return "нет (Git Bash не найден)";
    throw err;
  }
  return `Git Bash (${path}) — use POSIX shell syntax and forward slashes in paths`;
}

let cachedShell: string[] | undefined;
function defaultShell(): string[] {
  cachedShell ??= findShell();
  return cachedShell;
}
