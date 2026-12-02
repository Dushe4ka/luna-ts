/**
 * Авторизация локального сервера: файл токена, который читают TUI и CLI (порт
 * `PY/luna/server/auth.py`).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { userConfigDir } from "@luna/core";
import { writePrivate } from "../config/files.ts";
import { PROVIDERS } from "../config/providers.ts";

type Env = Record<string, string | undefined>;

/** Содержимое `server.json`. */
export interface TokenFile {
  port: number;
  token: string;
  pid: number;
  /** Отпечаток кода сервера на момент запуска (см. `ensureRunning`); нет — не записан. */
  fingerprint?: number;
  /**
   * Отпечатки ключей провайдеров в окружении сервера: имя переменной → {@link keyFingerprint}.
   * Самих ключей в файле нет. Нет поля — сервер старый, сверять не с чем.
   */
  keys?: Record<string, string>;
  /** База `luna.db` сервера (клиент с другой предупреждается). Нет — сервер старый. */
  dbPath?: string;
  /** Каталог состояния сервера (журналы /undo). Нет — сервер старый. */
  stateDir?: string;
}

/**
 * Короткий отпечаток значения ключа: первые 8 hex SHA-256. Им сверяют, тот ли ключ у
 * работающего сервера, что у клиента, не записывая сам ключ.
 */
export function keyFingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}

/** Переменные окружения ключей всех пресетов. */
export function presetKeyVars(): string[] {
  return Object.values(PROVIDERS).flatMap((spec) => (spec.envVar ? [spec.envVar] : []));
}

/** Отпечаток ключа из переменной `name` записывается в `server.json` (см. `keyFingerprints`). */
export function fingerprinted(name: string): boolean {
  return name.endsWith("_API_KEY") || presetKeyVars().includes(name);
}

/**
 * Отпечатки ключей провайдеров в окружении `env`: переменные `envVars` (ключи пресетов) и все
 * `*_API_KEY`, если заданы и не пусты.
 */
export function keyFingerprints(env: Env, envVars: Iterable<string>): Record<string, string> {
  const names = new Set(envVars);
  for (const name of Object.keys(env)) if (fingerprinted(name)) names.add(name);
  const out: Record<string, string> = {};
  for (const name of [...names].sort()) {
    const value = env[name];
    if (value) out[name] = keyFingerprint(value);
  }
  return out;
}

/** Путь к файлу токена локального сервера. */
export function tokenPath(env: Env): string {
  return join(userConfigDir(env), "server.json");
}

/**
 * Записать файл токена: права 0600 с рождения, атомарная замена. `fingerprint` — отпечаток
 * кода запущенного сервера, по которому более новая сборка поймёт, что сервер устарел.
 */
export function writeTokenFile(
  data: {
    port: number;
    token: string;
    pid: number;
    fingerprint?: number | null;
    keys?: Record<string, string>;
    dbPath?: string;
    stateDir?: string;
  },
  env: Env,
): void {
  const out: TokenFile = { port: data.port, token: data.token, pid: data.pid };
  if (data.fingerprint !== undefined && data.fingerprint !== null) {
    out.fingerprint = data.fingerprint;
  }
  if (data.keys !== undefined) out.keys = data.keys;
  if (data.dbPath !== undefined) out.dbPath = data.dbPath;
  if (data.stateDir !== undefined) out.stateDir = data.stateDir;
  writePrivate(tokenPath(env), JSON.stringify(out));
}

/** `{port, token, pid}` или `null`, если файла нет или он не читается. */
export function readTokenFile(env: Env): TokenFile | null {
  try {
    const data: unknown = JSON.parse(readFileSync(tokenPath(env), "utf8"));
    return typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as TokenFile)
      : null;
  } catch {
    return null;
  }
}
