/** Где идут команды `execute`: на этой машине или в Docker-контейнере сессии. */

import { isAbsolute, relative, sep } from "node:path";
import { LunaError } from "./errors.ts";
import { type AbsPath, realpathLoose } from "./platform/paths.ts";
import { type RunResult, runArgv, runCommand, ShellNotFound } from "./platform/process.ts";
import { fnmatchcase } from "./policy/fnmatch.ts";
import { pyRepr, splitlines, strip } from "./policy/pystr.ts";

/**
 * Имена переменных, которые команды `execute` по умолчанию не получают. Команда модели может
 * напечатать своё окружение (`env`), а вывод уходит в транскрипт, журнал и провайдеру — поэтому
 * ключи, токены и секреты отбрасываются. Шаблоны — `fnmatch`, сравниваются с учётом регистра
 * с именем в верхнем регистре. Пропустить конкретную переменную — `envPassthrough` песочницы.
 */
export const SECRET_ENV_PATTERNS: readonly string[] = Object.freeze([
  "*_API_KEY",
  "*_TOKEN",
  "*_SECRET",
  "*_SECRET_*",
  "*_PASSWORD",
  "*_CREDENTIALS",
  "GIGACHAT_*",
  "LUNA_SERVER_TOKEN",
]);

/** `name` подходит под один из секретных шаблонов. */
export function isSecretEnv(
  name: string,
  patterns: Iterable<string> = SECRET_ENV_PATTERNS,
): boolean {
  // Python `str.upper()`: для имён переменных окружения хватает `toUpperCase`
  const upper = name.toUpperCase();
  for (const p of patterns) if (fnmatchcase(upper, p)) return true;
  return false;
}

/** Копия `env` без секретных переменных, кроме имён из `passthrough`. */
export function scrubEnv(
  env: Record<string, string | undefined>,
  opts: { passthrough?: Iterable<string>; patterns?: Iterable<string> } = {},
): Record<string, string> {
  const keep = new Set(opts.passthrough ?? []);
  const patterns = [...(opts.patterns ?? SECRET_ENV_PATTERNS)];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (keep.has(k) || !isSecretEnv(k, patterns)) out[k] = v;
  }
  return out;
}

/** Итог одной команды; вывод — stdout и stderr вместе, уже обрезанный по `maxOutput`. */
export interface SandboxResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
}

export interface SandboxRunOptions {
  cwd: AbsPath;
  timeoutMs: number;
  /** Дополнительные переменные команды (секретные отбрасываются). */
  env?: Record<string, string>;
  signal?: AbortSignal | undefined;
}

/** Запускает команды инструмента `execute`. */
export interface Sandbox {
  run(command: string, opts: SandboxRunOptions): Promise<SandboxResult>;
  /** Освободить ресурсы (контейнер). */
  close(): Promise<void>;
}

const DEFAULT_SANDBOX_OUTPUT = 200_000;
const DOCKER_CONTROL_OUTPUT = 10_000;
const DOCKER_START_TIMEOUT_MS = 120_000;
const DOCKER_RM_TIMEOUT_MS = 60_000;

const toResult = (r: RunResult): SandboxResult => ({
  exitCode: r.exitCode,
  output: r.output,
  timedOut: r.timedOut,
  aborted: r.aborted,
});

export interface LocalSandboxOptions {
  maxOutput?: number;
  envPassthrough?: Iterable<string>;
  /** Префикс argv оболочки (по умолчанию `findShell()`); бросает `ShellNotFound`. */
  shell?: () => readonly string[];
}

/**
 * Команды на этой машине, в своей группе процессов (убивается целиком по таймауту и отмене).
 * Окружение — окружение процесса без секретов ({@link SECRET_ENV_PATTERNS}); имена из
 * `envPassthrough` сохраняются.
 */
export class LocalSandbox implements Sandbox {
  readonly maxOutput: number;
  readonly envPassthrough: readonly string[];
  private readonly shell: (() => readonly string[]) | undefined;

  constructor(opts: LocalSandboxOptions = {}) {
    this.maxOutput = opts.maxOutput ?? DEFAULT_SANDBOX_OUTPUT;
    this.envPassthrough = [...(opts.envPassthrough ?? [])];
    this.shell = opts.shell;
  }

  async run(command: string, opts: SandboxRunOptions): Promise<SandboxResult> {
    const env = scrubEnv({ ...process.env, ...opts.env }, { passthrough: this.envPassthrough });
    const runOpts = {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      env,
      maxOutput: this.maxOutput,
    };
    try {
      const r = this.shell
        ? await runCommand(command, runOpts, this.shell)
        : await runCommand(command, runOpts);
      return toResult(r);
    } catch (err) {
      if (err instanceof ShellNotFound) {
        return { exitCode: 127, output: err.message, timedOut: false, aborted: false };
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    // освобождать нечего
  }
}

export interface DockerSandboxOptions {
  image?: string;
  network?: "none" | "bridge";
  docker?: string;
  extraArgs?: readonly string[];
  maxOutput?: number;
  envPassthrough?: Iterable<string>;
}

/**
 * Один контейнер на сессию; проект смонтирован в `/workspace`.
 *
 * Контейнер не видит окружение этой машины. Секретные переменные ({@link SECRET_ENV_PATTERNS})
 * выбрасываются из явного `env`; переменные из `envPassthrough` передаются по имени
 * (`docker exec -e NAME`), так что их значения никогда не попадают в argv.
 */
export class DockerSandbox implements Sandbox {
  readonly root: AbsPath;
  readonly image: string;
  readonly network: "none" | "bridge";
  readonly docker: string;
  readonly extraArgs: readonly string[];
  readonly maxOutput: number;
  readonly envPassthrough: readonly string[];
  containerId: string | null = null;
  /** Запуск контейнера в процессе: параллельные `start()` ждут один и тот же. */
  private starting: Promise<void> | null = null;

  constructor(root: AbsPath, opts: DockerSandboxOptions = {}) {
    const network = opts.network ?? "none";
    if (network !== "none" && network !== "bridge") {
      throw new LunaError("network must be 'none' or 'bridge'");
    }
    this.root = realpathLoose(root) as AbsPath;
    this.image = opts.image ?? "python:3.12-slim";
    this.network = network;
    this.docker = opts.docker ?? "docker";
    this.extraArgs = [...(opts.extraArgs ?? [])];
    this.maxOutput = opts.maxOutput ?? DEFAULT_SANDBOX_OUTPUT;
    this.envPassthrough = [...(opts.envPassthrough ?? [])];
  }

  /** Запустить контейнер (идемпотентно). */
  async start(): Promise<void> {
    if (this.containerId) return;
    this.starting ??= this.startContainer().finally(() => {
      this.starting = null;
    });
    await this.starting;
  }

  private async startContainer(): Promise<void> {
    const argv = [
      this.docker,
      "run",
      "-d",
      "--rm",
      "--network",
      this.network,
      "-v",
      `${this.root}:/workspace`,
      "-w",
      "/workspace",
      ...this.extraArgs,
      this.image,
      "sleep",
      "infinity",
    ];
    const r = await this.cli(argv, DOCKER_START_TIMEOUT_MS, DOCKER_CONTROL_OUTPUT);
    if (r.exitCode !== 0) throw new LunaError(`docker run failed: ${strip(r.output)}`);
    this.containerId = splitlines(strip(r.output)).at(-1) ?? "";
  }

  async run(command: string, opts: SandboxRunOptions): Promise<SandboxResult> {
    await this.start();
    const explicit = scrubEnv(opts.env ?? {}, { passthrough: this.envPassthrough });
    const envArgs = Object.entries(explicit).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    for (const name of this.envPassthrough) {
      if (!(name in explicit) && process.env[name] !== undefined) envArgs.push("-e", name);
    }
    const argv = [
      this.docker,
      "exec",
      "-w",
      this.workdir(opts.cwd),
      ...envArgs,
      this.containerId ?? "",
      "sh",
      "-lc",
      command,
    ];
    return toResult(await this.cli(argv, opts.timeoutMs, this.maxOutput, opts.signal));
  }

  /** Удалить контейнер. */
  async close(): Promise<void> {
    if (!this.containerId) return;
    const cid = this.containerId;
    this.containerId = null;
    await this.cli([this.docker, "rm", "-f", cid], DOCKER_RM_TIMEOUT_MS, DOCKER_CONTROL_OUTPUT);
  }

  toString(): string {
    const repr = (v: string | null) => (v === null ? "None" : pyRepr(v));
    return (
      `DockerSandbox(image=${repr(this.image)}, network=${repr(this.network)}, ` +
      `container=${repr(this.containerId)})`
    );
  }

  /** Каталог в контейнере, соответствующий `cwd`; вне проекта — `/workspace`. */
  private workdir(cwd: AbsPath): string {
    const rel = relative(this.root, realpathLoose(cwd));
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return "/workspace";
    }
    return `/workspace/${rel.split(sep).join("/")}`;
  }

  /**
   * Вызов docker CLI. Ему нужны имена из `envPassthrough` (`-e NAME` берёт значение из его
   * окружения), остальные секреты он не получает.
   */
  private cli(
    argv: string[],
    timeoutMs: number,
    maxOutput: number,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    return runArgv(argv, {
      cwd: this.root,
      timeoutMs,
      signal,
      env: scrubEnv(process.env, { passthrough: this.envPassthrough }),
      maxOutput,
    });
  }
}
