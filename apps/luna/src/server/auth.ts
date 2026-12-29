/**
 * Авторизация локального сервера: файл токена, который читают TUI и CLI (порт
 * `PY/luna/server/auth.py`).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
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
  /** Снимок доверенного запуска. Сервер старого формата нельзя переиспользовать. */
  profileFingerprint?: string;
  policyFingerprint?: string;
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
  data: Omit<TokenFile, "fingerprint"> & { fingerprint?: number | null },
  env: Env,
): void {
  const out: TokenFile = { port: data.port, token: data.token, pid: data.pid };
  if (data.fingerprint !== undefined && data.fingerprint !== null) {
    out.fingerprint = data.fingerprint;
  }
  if (data.keys !== undefined) out.keys = data.keys;
  if (data.policyFingerprint !== undefined) out.policyFingerprint = data.policyFingerprint;
  if (data.profileFingerprint !== undefined) out.profileFingerprint = data.profileFingerprint;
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

// Отдельно от server.json и окружения, которые доступны обычным клиентам.
const sourceKeys = new WeakMap<object, Buffer>();

/** Публикуем ключ только после успешного listen, до объявления готовности сервера. */
export function startSourceAuth(state: { env: Env }, port: number): () => void {
  const path = join(userConfigDir(state.env), "server-source.key");
  const key = randomBytes(32);
  const data = JSON.stringify({ port, secret: key.toString("hex") });
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw new Error("Недоступен файл подтверждения выбора");
  writePrivate(path, data);
  sourceKeys.set(state, key);
  return () => {
    if (sourceKeys.get(state) !== key) return;
    sourceKeys.delete(state);
    try {
      if (readFileSync(path, "utf8") === data) unlinkSync(path);
    } catch {
      // При аварийном выходе старый файл всё равно не даёт прав в новом процессе.
    }
  };
}

/** Проверяет подтверждение main и возвращает проверку срока жизни этого запуска. */
export function authorizeSource(
  state: object,
  value: string | undefined,
): (() => boolean) | undefined {
  const key = sourceKeys.get(state);
  if (
    !key ||
    !value ||
    !/^[a-f0-9]{64}$/.test(value) ||
    !timingSafeEqual(key, Buffer.from(value, "hex"))
  )
    return;
  return () => sourceKeys.get(state) === key;
}
