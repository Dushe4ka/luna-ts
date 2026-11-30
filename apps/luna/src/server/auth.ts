/**
 * Авторизация локального сервера: файл токена, который читают TUI и CLI (порт
 * `PY/luna/server/auth.py`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { userConfigDir } from "@luna/core";
import { writePrivate } from "../config/files.ts";

type Env = Record<string, string | undefined>;

/** Содержимое `server.json`. */
export interface TokenFile {
  port: number;
  token: string;
  pid: number;
  /** Отпечаток кода сервера на момент запуска (см. `ensureRunning`); нет — не записан. */
  fingerprint?: number;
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
  data: { port: number; token: string; pid: number; fingerprint?: number | null },
  env: Env,
): void {
  const out: TokenFile = { port: data.port, token: data.token, pid: data.pid };
  if (data.fingerprint !== undefined && data.fingerprint !== null) {
    out.fingerprint = data.fingerprint;
  }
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
