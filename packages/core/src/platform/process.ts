import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { LunaError } from "../errors.ts";
import type { AbsPath } from "./paths.ts";
import { winJobs, winProcessAlive } from "./winjob.ts";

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
  /** Процесс не запустился (ошибка `spawn`): вывод — сообщение об ошибке запуска. */
  startFailed?: true;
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
    const limit = opts.maxOutput ?? DEFAULT_MAX_OUTPUT;
    // по мере чтения хранится только то, что останется после `capOutput`: процесс, который
    // пишет гигабайты (`yes`), не раздувает память сервера; читать продолжаем до конца
    const out = new CappedText(limit);
    const err = separate ? new CappedText(limit) : out;
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));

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
      const started = override === undefined ? {} : { startFailed: true as const };
      if (separate) {
        const text = override === undefined ? out.text() : "";
        const errText = override ?? err.text();
        resolve({
          exitCode,
          output: text,
          timedOut,
          aborted,
          truncated:
            override === undefined ? out.truncated || err.truncated : override.length > limit,
          stderrText: override === undefined ? errText : capOutput(errText, limit),
          ...(signal ? { signal } : {}),
          ...started,
        });
        return;
      }
      const text = override === undefined ? out.text() : capOutput(override, limit);
      resolve({
        exitCode,
        output: text,
        timedOut,
        aborted,
        truncated: override === undefined ? out.truncated : override.length > limit,
        ...(signal ? { signal } : {}),
        ...started,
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
 * (при `stderr: "separate"` — отдельно, в `stderrText`; при `"discard"` — отброшен).
 * `shell` — префикс argv оболочки (по умолчанию `findShell()`); бросает `ShellNotFound`.
 */
export function runCommand(
  command: string,
  opts: RunOptions,
  shell: () => readonly string[] = defaultShell,
): Promise<RunResult> {
  // слить stderr в stdout нужно только в режиме "merge": "discard" его отбрасывает
  const merge = (opts.stderr ?? "merge") === "merge" ? "exec 2>&1\n" : "";
  return runArgv([...shell(), `${merge}${command}`], opts);
}

/**
 * Как отсоединяется фоновый процесс (Python `_spawn_kwargs`). POSIX: своя сессия (`setsid`,
 * как `start_new_session`) — закрытие терминала его не останавливает. Windows: libuv ставит
 * `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP` и не кладёт процесс в свой Job Object с
 * KILL_ON_JOB_CLOSE — иначе он умер бы вместе с запустившим его клиентом. Python брал
 * `CREATE_NO_WINDOW` вместо `DETACHED_PROCESS`, чтобы дочерние консольные программы сервера не
 * открывали видимых окон; здесь это не нужно: каждый дочерний процесс сервера идёт через
 * `runArgv`/`killTree` с `windowsHide` (`CREATE_NO_WINDOW`).
 */
export const DETACHED_SPAWN = { detached: true, windowsHide: true } as const;

export interface DetachedOptions {
  /** Рабочий каталог процесса: никогда не папка проекта. */
  cwd: string;
  /** Окружение целиком (как у `runArgv`): ничего не добавляется. */
  env: Record<string, string | undefined>;
  /** Журнал: stdout и stderr процесса дописываются сюда; права 0600. */
  logPath: string;
  /**
   * Ошибка запуска (нет файла, нет cwd): приходит событием после возврата. Она всегда
   * дописывается в журнал, затем передаётся сюда.
   */
  onError?: (err: Error) => void;
}

/**
 * Открыть журнал на дозапись с правами 0600 с рождения (Python `os.open(..., 0o600)` +
 * `restrict`): в нём могут быть подробности запросов. Существующий файл тоже ужимается до 0600.
 */
export function openPrivateLog(path: string): number {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a", 0o600);
  if (!IS_WIN) {
    try {
      fchmodSync(fd, 0o600);
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }
  return fd;
}

/**
 * Единственный отсоединённый запуск: процесс переживает выход родителя (фоновый сервер Luna).
 * stdin закрыт, stdout и stderr — в один журнал `logPath` (0600), окно скрыто.
 */
export function spawnDetached(argv: readonly string[], opts: DetachedOptions): { pid: number } {
  const [command, ...args] = argv;
  if (command === undefined) throw new LunaError("empty argv");
  const fd = openPrivateLog(opts.logPath);
  try {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", fd, fd],
      ...DETACHED_SPAWN,
    });
    // Ошибка запуска приходит событием позже (без обработчика она уронила бы процесс): в
    // журнал и вызывающему, а не в пустоту.
    child.on("error", (err) => {
      try {
        appendFileSync(opts.logPath, `luna: failed to start ${command}: ${err.message}\n`);
      } catch {
        // журнал недоступен — остаётся `onError`
      }
      opts.onError?.(err);
    });
    if (child.pid === undefined) throw new LunaError(`failed to start ${command}`);
    child.unref();
    return { pid: child.pid };
  } finally {
    closeSync(fd);
  }
}

/**
 * Жив ли процесс `pid`, не трогая его (Python `_default_is_alive`). Только положительные
 * целые: `kill(0, …)` и `kill(-1, …)` адресовали бы группу и все процессы. Windows — WinAPI
 * (`OpenProcess` + `GetExitCodeProcess` = STILL_ACTIVE).
 */
export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (IS_WIN) {
    const alive = winProcessAlive(pid);
    if (alive !== null) return alive;
  }
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return true;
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

/**
 * Текст потока байтов, ограниченный как {@link capOutput}, без накопления всего потока:
 * UTF-8 декодируется потоково (результат — как у декодирования целиком), хранятся первые
 * `floor(limit / 2)` единиц UTF-16 и скользящий хвост не короче `limit - floor(limit / 2)`.
 * `text()` равен `capOutput(весь текст, limit)`.
 */
export class CappedText {
  private readonly decoder = new TextDecoder();
  private readonly half: number;
  private readonly keepTail: number;
  private head = "";
  private readonly tail: string[] = [];
  private tailLength = 0;
  private total = 0;
  private finished: string | null = null;

  constructor(private readonly limit: number) {
    this.half = Math.floor(limit / 2);
    this.keepTail = limit - this.half;
  }

  /** Сколько единиц UTF-16 хранится сейчас (для тестов: память ограничена). */
  get buffered(): number {
    return this.head.length + this.tailLength;
  }

  /** Весь текст длиннее `limit` (середина будет вырезана). */
  get truncated(): boolean {
    this.text();
    return this.total > this.limit;
  }

  push(chunk: Uint8Array): void {
    // после text() поток уже закрыт; запоздавший кусок не должен ронять процесс
    if (this.finished !== null) return;
    this.add(this.decoder.decode(chunk, { stream: true }));
  }

  private add(piece: string): void {
    if (!piece) return;
    this.total += piece.length;
    let rest = piece;
    if (this.head.length < this.half) {
      const room = this.half - this.head.length;
      this.head += rest.slice(0, room);
      rest = rest.slice(room);
      if (!rest) return;
    }
    this.tail.push(rest);
    this.tailLength += rest.length;
    // хвост не короче `keepTail`: при `total <= limit` весь текст после головы остаётся
    while (this.tail.length > 1 && this.tailLength - (this.tail[0]?.length ?? 0) >= this.keepTail) {
      this.tailLength -= this.tail.shift()?.length ?? 0;
    }
    const first = this.tail[0];
    if (first !== undefined && this.tailLength > this.keepTail) {
      // длинный первый кусок: отрезать лишнее слева
      const cut = Math.min(first.length, this.tailLength - this.keepTail);
      this.tail[0] = first.slice(cut);
      this.tailLength -= cut;
    }
  }

  /** Итоговый текст (после него `push` нельзя). */
  text(): string {
    if (this.finished !== null) return this.finished;
    this.add(this.decoder.decode());
    const tail = this.tail.join("");
    if (this.total <= this.limit) {
      this.finished = this.head + tail;
    } else {
      const end = this.half > 0 ? tail.slice(-this.half) : "";
      this.finished = `${this.head}\n… [${this.total - this.limit} characters truncated] …\n${end}`;
    }
    return this.finished;
  }
}

export function capOutput(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  // `slice(-0)` — весь текст: при `limit < 2` хвоста нет
  const end = half > 0 ? text.slice(-half) : "";
  return `${text.slice(0, half)}\n… [${text.length - limit} characters truncated] …\n${end}`;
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
