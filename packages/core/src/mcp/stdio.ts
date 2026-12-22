/**
 * stdio-транспорт MCP поверх `spawnPiped`: SDK `StdioClientTransport` не используется — все
 * процессы идут через `platform/process.ts` (скрытое окно, группа / Job Object, дерево
 * убивается целиком).
 */
import { resolve } from "node:path";
import {
  deserializeMessage,
  type JSONRPCMessage,
  serializeMessage,
  type Transport,
} from "@modelcontextprotocol/client";
import type { AbsPath } from "../platform/paths.ts";
import { type PipedProcess, spawnPiped } from "../platform/process.ts";

import { assertLaunch, type PluginPolicy } from "./policy.ts";

const IS_WIN = process.platform === "win32";

/**
 * Переменные родителя, которые получает stdio-сервер (остальное — только из `spec.env`):
 * списки SDK 2.4.0 `DEFAULT_INHERITED_ENV_VARS` дословно.
 */
export const SAFE_ENV_VARS: readonly string[] = Object.freeze(
  IS_WIN
    ? [
        "APPDATA",
        "COMSPEC",
        "HOMEDRIVE",
        "HOMEPATH",
        "LOCALAPPDATA",
        "PATH",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMW6432",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "USERNAME",
        "USERPROFILE",
        "WINDIR",
      ]
    : ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"],
);

/** Строка stdout длиннее этого (без `\n`) — ошибка, транспорт закрывается. */
export const MAX_STDIO_LINE_BYTES = 4 * 1024 * 1024;

/** Сколько `send` после отказа записи ждёт выхода процесса ради причины из stderr. */
const SEND_FAILURE_GRACE_MS = 1000;

/**
 * Окружение stdio-сервера: безопасные переменные родителя (на Windows имя без учёта
 * регистра; значения, начинающиеся с `()` — функции bash — пропускаются, как в SDK), поверх —
 * `specEnv`. Весь `process.env` никогда не передаётся.
 */
export function stdioEnv(
  specEnv: Record<string, string> | undefined,
  parent: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  const byName = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(parent)) {
    const key = IS_WIN ? k.toUpperCase() : k;
    if (!byName.has(key)) byName.set(key, v);
  }
  for (const name of SAFE_ENV_VARS) {
    const value = byName.get(name);
    if (value === undefined || value.startsWith("()")) continue;
    env[name] = value;
  }
  // На Windows Path и PATH — одно имя. Иначе при запуске могла победить копия родителя.
  const explicit = Object.entries(specEnv ?? {}).map(([name, value]) => {
    if (!name || /[=\0]/.test(name) || value.includes("\0"))
      throw new Error("Invalid MCP environment entry");
    return [IS_WIN ? name.toUpperCase() : name, value];
  });
  return { ...env, ...Object.fromEntries(explicit) };
}

export interface StdioServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Каталог сервера; относительный — от `opts.cwd`. */
  cwd?: string;
}

export interface StdioTransportOptions {
  policy?: PluginPolicy | undefined;
  source?: object;
  /** Рабочий каталог по умолчанию (и база для относительного `spec.cwd`). */
  cwd: AbsPath;
  /** Окружение родителя: из него берутся только {@link SAFE_ENV_VARS}. */
  parentEnv: Record<string, string | undefined>;
}

/** `Transport` SDK над долгоживущим процессом: JSON-RPC построчно через stdin/stdout. */
export class ProcessStdioTransport implements Transport {
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?: Transport["onmessage"];

  private proc: PipedProcess | undefined;
  private closed = false;

  constructor(
    private readonly spec: StdioServerSpec,
    private readonly opts: StdioTransportOptions,
  ) {}

  /** Хвост stderr сервера (для предупреждений); до запуска — пусто. */
  stderrText(): string {
    return this.proc?.stderrText() ?? "";
  }

  async start(): Promise<void> {
    if (this.proc || this.closed) throw new Error("ProcessStdioTransport already started");
    const cwd = (this.spec.cwd ? resolve(this.opts.cwd, this.spec.cwd) : this.opts.cwd) as AbsPath;
    if (this.opts.policy)
      assertLaunch(
        this.opts.policy,
        { ...this.spec, cwd, args: this.spec.args ?? [] },
        this.opts.source,
      );
    const proc = spawnPiped([this.spec.command, ...(this.spec.args ?? [])], {
      cwd,
      env: stdioEnv(this.spec.env, this.opts.parentEnv),
    });
    this.proc = proc;
    const reading = this.read(proc);
    void proc.exited.then(async () => {
      await reading;
      if (this.closed) return;
      const tail = proc.stderrText().trim();
      const code = (await proc.exited).exitCode;
      this.fail(new Error(tail || `MCP server exited with code ${code}`));
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.proc || this.closed) throw new Error("Not connected");
    const proc = this.proc;
    try {
      await proc.write(serializeMessage(message));
    } catch (err) {
      // процесс не запустился или вышел: причина (`failed to start …`, падение) — в stderr
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        proc.exited,
        new Promise((resolve) => {
          timer = setTimeout(resolve, SEND_FAILURE_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
      const tail = proc.stderrText().trim();
      throw tail ? new Error(tail) : err;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const proc = this.proc;
    proc?.kill();
    if (proc) await proc.exited;
    this.onclose?.();
  }

  /** Ошибка, после которой транспорт закрывается: `onerror`, затем `onclose` (один раз). */
  private fail(error: Error): void {
    if (this.closed) return;
    this.onerror?.(error);
    void this.close();
  }

  private async read(proc: PipedProcess): Promise<void> {
    const reader = proc.stdout.getReader();
    let pending: Uint8Array[] = [];
    let pendingBytes = 0;
    const decoder = new TextDecoder();
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) return;
        let chunk = value;
        let nl = chunk.indexOf(0x0a);
        while (nl !== -1) {
          pending.push(chunk.subarray(0, nl));
          const line = decoder.decode(Buffer.concat(pending)).replace(/\r$/, "");
          pending = [];
          pendingBytes = 0;
          this.dispatch(line);
          if (this.closed) return;
          chunk = chunk.subarray(nl + 1);
          nl = chunk.indexOf(0x0a);
        }
        if (chunk.length > 0) {
          pending.push(chunk);
          pendingBytes += chunk.length;
        }
        if (pendingBytes > MAX_STDIO_LINE_BYTES) {
          this.fail(new Error(`MCP server sent a line longer than ${MAX_STDIO_LINE_BYTES} bytes`));
          return;
        }
      }
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    } finally {
      reader.releaseLock();
    }
  }

  /** Строка — сообщение; не JSON (шум в stdout) — пропускается, как в SDK. */
  private dispatch(line: string): void {
    if (!line.trim()) return;
    let message: JSONRPCMessage;
    try {
      message = deserializeMessage(line);
    } catch (err) {
      if (err instanceof SyntaxError) return;
      this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    this.onmessage?.(message);
  }
}
