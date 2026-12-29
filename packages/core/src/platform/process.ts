import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { LunaError } from "../errors.ts";
import { isFile } from "../util/fsx.ts";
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
  /** Жёсткий суммарный предел stdout и stderr в байтах. При превышении остановить дерево. */
  maxBytes?: number;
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
    let remaining = opts.maxBytes;
    let exceeded = false;
    const receive = (target: CappedText, chunk: Buffer) => {
      if (exceeded || settled) return;
      if (remaining !== undefined) {
        if (chunk.byteLength > remaining) {
          exceeded = true;
          kill();
          return;
        }
        remaining -= chunk.byteLength;
      }
      target.push(chunk);
    };
    child.stdout?.on("data", (chunk: Buffer) => receive(out, chunk));
    child.stderr?.on("data", (chunk: Buffer) => receive(err, chunk));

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
            exceeded ||
            (override === undefined ? out.truncated || err.truncated : override.length > limit),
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
        truncated: exceeded || (override === undefined ? out.truncated : override.length > limit),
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

export interface PipedOptions {
  cwd: AbsPath;
  /** Окружение целиком (как у `runArgv`): ничего не добавляется. */
  env: Record<string, string | undefined>;
  /** Сколько последних символов stderr хранить (по умолчанию 16 000). */
  maxStderr?: number;
}

/** Долгоживущий процесс с pipe: stdin пишется по кускам, stdout читается потоком. */
export interface PipedProcess {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  /** Записать в stdin; отказ — stdin закрыт или процесс не запустился. */
  write(chunk: string): Promise<void>;
  /** Последние `maxStderr` символов stderr (причина неудачного запуска — тоже здесь). */
  stderrText(): string;
  readonly exited: Promise<{ exitCode: number | null; signal?: NodeJS.Signals }>;
  /** Убить дерево процессов (группа на POSIX, Job Object на Windows); повтор — ничего. */
  kill(): void;
}

export const DEFAULT_MAX_STDERR = 16_000;

/** Скользящий хвост потока байтов: последние `limit` единиц UTF-16 текста (UTF-8 потоково). */
class TailText {
  private readonly decoder = new TextDecoder();
  private text = "";

  constructor(private readonly limit: number) {}

  push(chunk: Uint8Array | string): void {
    this.text += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    if (this.text.length > this.limit * 2) this.text = this.text.slice(-this.limit);
  }

  value(): string {
    return this.limit > 0 ? this.text.slice(-this.limit) : "";
  }
}

/**
 * Единственный долгоживущий процесс с pipe (stdio MCP-сервера): stdin и stdout — pipe,
 * stderr — в ограниченный хвост. Окно скрыто, на POSIX процесс — лидер своей группы, на
 * Windows — в Job Object; `kill()` убивает всё дерево. Сбой запуска не бросается: `exited`
 * резолвится с `exitCode: null`, причина — в `stderrText()`. На Windows команда ищется по
 * `PATH`×`PATHEXT`, `.cmd`/`.bat` идут через `cmd.exe` с экранированием аргументов.
 */
export function spawnPiped(argv: readonly string[], opts: PipedOptions): PipedProcess {
  const [command, ...rest] = argv;
  if (command === undefined) throw new LunaError("empty argv");
  // Windows: не найденная по PATH команда не передаётся `spawn` — libuv искал бы её и в
  // cwd (папке проекта), а там могла лежать подменённая программа
  const line: WindowsCommandLine | null = IS_WIN
    ? windowsCommandLine(argv, opts.env, isFile, opts.cwd)
    : { file: command, args: rest, verbatim: false };
  const stderr = new TailText(opts.maxStderr ?? DEFAULT_MAX_STDERR);

  let resolveExit!: (value: { exitCode: number | null; signal?: NodeJS.Signals }) => void;
  const exited = new Promise<{ exitCode: number | null; signal?: NodeJS.Signals }>((resolve) => {
    resolveExit = resolve;
  });
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamClosed = false;
  const closeStream = () => {
    if (streamClosed) return;
    streamClosed = true;
    try {
      streamController?.close();
    } catch {
      // читатель уже отменил поток
    }
  };

  let child: ReturnType<typeof spawn> | undefined;
  try {
    if (line === null) throw new Error("not found on PATH");
    child = spawn(line.file, line.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !IS_WIN,
      windowsHide: true,
      windowsVerbatimArguments: line.verbatim,
    });
  } catch (err) {
    child = undefined;
    stderr.push(`failed to start ${command}: ${(err as Error).message}`);
  }
  const proc = child;
  const pid = proc?.pid;
  if (IS_WIN && pid !== undefined) winJobs()?.track(pid);

  let settled = false;
  let killed = false;
  const finish = (exitCode: number | null, signal: NodeJS.Signals | null = null) => {
    if (settled) return;
    settled = true;
    if (IS_WIN && pid !== undefined) winJobs()?.forget(pid);
    closeStream();
    resolveExit(signal ? { exitCode, signal } : { exitCode });
  };
  const kill = () => {
    if (killed || settled) return;
    killed = true;
    if (pid !== undefined) killTree(pid);
  };

  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (!proc?.stdout) {
        closeStream();
        return;
      }
      const out = proc.stdout;
      out.on("data", (chunk: Buffer) => {
        if (streamClosed) return;
        controller.enqueue(new Uint8Array(chunk));
        if ((controller.desiredSize ?? 1) <= 0) out.pause();
      });
      out.on("end", closeStream);
      out.on("error", () => closeStream());
    },
    pull() {
      proc?.stdout?.resume();
    },
    cancel() {
      streamClosed = true;
      proc?.stdout?.destroy();
    },
  });

  if (!proc) {
    finish(null);
  } else {
    proc.stdin?.on("error", () => {}); // EPIPE: процесс вышел, не дочитав; видно по `write`
    proc.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    proc.on("error", (err) => {
      // без pid — процесс не запустился; иначе ошибка `kill` и т. п. — только в stderr
      stderr.push(`failed to start ${command}: ${err.message}`);
      if (pid === undefined) finish(null);
    });
    proc.on("close", (code, signal) => finish(code, signal));
    proc.on("exit", (code, signal) => {
      // внук мог унести pipe с собой: не ждать его вечно
      setTimeout(() => {
        if (settled) return;
        if (pid !== undefined) killTree(pid);
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        finish(code, signal);
      }, PIPE_GRACE_MS);
    });
  }

  return {
    pid: pid ?? 0,
    stdout,
    exited,
    stderrText: () => stderr.value(),
    kill,
    write(chunk: string): Promise<void> {
      const stdin = proc?.stdin;
      if (!stdin || settled || stdin.destroyed || stdin.writableEnded) {
        return Promise.reject(new LunaError("process stdin is closed"));
      }
      return new Promise((resolve, reject) => {
        stdin.write(chunk, "utf8", (err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export interface WindowsCommandLine {
  file: string;
  args: string[];
  /** Аргументы уже экранированы для `cmd.exe`: libuv не должен их перекавычивать. */
  verbatim: boolean;
}

/** Значение переменной окружения без учёта регистра имени (как в Windows). */
function winEnvGet(env: Record<string, string | undefined>, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) if (k.toUpperCase() === upper && v) return v;
  return undefined;
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * Полный путь команды Windows: `PATH`×`PATHEXT` (имена переменных без учёта регистра); путь с
 * каталогом — только по нему: абсолютный — как есть, относительный (`.\bin\x.exe`) — от
 * `cwd` запускаемого процесса (без `cwd` — как есть). Текущий каталог для имени без каталога
 * не просматривается (команда из проекта не подменит системную). Не найдено — `null`.
 */
export function resolveWindowsCommand(
  command: string,
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean = isFile,
  cwd?: string,
): string | null {
  const exts = (winEnvGet(env, "PATHEXT") ?? DEFAULT_PATHEXT)
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);
  const lower = command.toLowerCase();
  const hasExt = exts.some((e) => lower.endsWith(e.toLowerCase()));
  const names = [...(hasExt ? [command] : []), ...exts.map((e) => command + e)];
  if (/[\\/]/.test(command)) {
    // относительный путь — от каталога запускаемого процесса, а не процесса Luna
    const base = cwd !== undefined && !win32.isAbsolute(command) ? cwd : undefined;
    for (const name of names) {
      const candidate = base === undefined ? name : win32.resolve(base, name);
      if (exists(candidate)) return candidate;
    }
    return null;
  }
  const dirs = (winEnvGet(env, "PATH") ?? "")
    .split(";")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = win32.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** Метасимволы `cmd.exe` (как `cross-spawn`): экранируются `^`. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** Путь команды для строки `cmd.exe` (`cross-spawn` `escapeCommand`). */
export function escapeCmdCommand(command: string): string {
  return command.replace(CMD_META, "^$1");
}

/**
 * Аргумент для строки `cmd.exe` (`cross-spawn` `escapeArgument`): обратные слэши перед `"` и
 * в конце удваиваются, `"` — `\"`, всё в кавычках, затем каждый метасимвол — `^`. `double` —
 * второй проход: `.cmd`/`.bat` разбирает строку ещё раз (`%*` пересылает её дальше).
 */
export function escapeCmdArgument(arg: string, double: boolean): string {
  let out = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  out = `"${out}"`.replace(CMD_META, "^$1");
  return double ? out.replace(CMD_META, "^$1") : out;
}

/**
 * Как запустить `argv` на Windows: `.exe`/`.com` — напрямую; остальное найденное (`.cmd`,
 * `.bat`) — через `cmd.exe /d /s /c "<строка>"` с экранированными аргументами; не найдено —
 * `null`: такую команду не запускают вовсе (`spawn` искал бы её и в текущем каталоге).
 */
export function windowsCommandLine(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean = isFile,
  cwd?: string,
): WindowsCommandLine | null {
  const [command = "", ...args] = argv;
  const resolved = resolveWindowsCommand(command, env, exists, cwd);
  if (resolved === null) return null;
  if (/\.(?:com|exe)$/i.test(resolved)) return { file: resolved, args: [...args], verbatim: false };
  const shell = [escapeCmdCommand(win32.normalize(resolved))]
    .concat(args.map((a) => escapeCmdArgument(a, true)))
    .join(" ");
  const root = winEnvGet(env, "SYSTEMROOT");
  return {
    file: root ? win32.join(root, "System32", "cmd.exe") : "cmd.exe",
    args: ["/d", "/s", "/c", `"${shell}"`],
    verbatim: true,
  };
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
