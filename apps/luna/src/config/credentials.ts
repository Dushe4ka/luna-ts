import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LunaError, userConfigDir } from "@luna/core";
import { parse, stringify, TomlError } from "smol-toml";
import { withFileLock, writePrivate } from "./files.ts";
import type { ProviderSpec } from "./providers.ts";
import { normalizeBaseUrl } from "./url.ts";

export class LunaConfigError extends LunaError {
  override name = "LunaConfigError";
}
/** В ключе есть символы, которых не бывает в API-ключах. */
export class BadApiKeyError extends LunaConfigError {
  override name = "BadApiKeyError";
}

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;
const PROVIDER_NAME = /^[A-Za-z0-9_.-]+$/;
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);

const lockOpts = {
  onTimeout: (lockPath: string) =>
    new LunaConfigError(
      `Timed out waiting for the credentials lock ${lockPath}; remove it if no other luna process is running.`,
    ),
};

export const credentialsPath = (env: Env) => join(userConfigDir(env), "credentials.toml");

/** Ключ без пробелов по краям; только печатный ASCII без пробелов внутри. */
export function checkApiKey(raw: string): string {
  const key = raw.trim();
  if (!key) throw new LunaConfigError("API key must not be empty.");
  if (!/^[!-~]+$/.test(key))
    throw new BadApiKeyError("API key may contain only printable ASCII characters without spaces.");
  return key;
}

export function loadCredentials(env: Env): Record<string, Table> {
  const path = credentialsPath(env);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new LunaConfigError(
      `Cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? "error"}`,
    );
  }
  let data: Table;
  try {
    data = parse(text) as Table;
  } catch (err) {
    // Текст ошибки и фрагмент TomlError могут содержать часть ключа — только файл и строка.
    const line = err instanceof TomlError ? ` at line ${err.line}` : "";
    throw new LunaConfigError(`invalid TOML in ${path}${line}`);
  }
  const out: Record<string, Table> = Object.create(null) as Record<string, Table>;
  for (const [k, v] of Object.entries(data))
    if (typeof v === "object" && v !== null && !Array.isArray(v)) out[k] = v as Table;
  return out;
}

/** Ключ из уже прочитанных данных. */
export function apiKeyOf(data: Record<string, Table>, provider: string): string | null {
  const section = Object.hasOwn(data, provider) ? data[provider] : undefined;
  const key = section?.api_key;
  return typeof key === "string" && key.trim() ? key.trim() : null;
}

export function getApiKey(provider: string, env: Env): string | null {
  return apiKeyOf(loadCredentials(env), provider);
}

/** Сохраняет ключ под межпроцессной блокировкой. Возвращает путь файла. */
export function setApiKey(
  provider: string,
  apiKey: string,
  opts: { env: Env; registry: Readonly<Record<string, ProviderSpec>> },
): string {
  if (!Object.hasOwn(opts.registry, provider)) {
    throw new LunaConfigError(
      `Unknown provider '${provider}'. Choose one of: ${Object.keys(opts.registry).sort().join(", ")}.`,
    );
  }
  if (!PROVIDER_NAME.test(provider) || RESERVED_NAMES.has(provider)) {
    throw new LunaConfigError(
      `Provider name '${provider}' may contain only letters, digits, '_', '.' and '-' (and must not be a reserved name).`,
    );
  }
  const key = checkApiKey(apiKey);
  const path = credentialsPath(opts.env);
  const spec = opts.registry[provider];
  withFileLock(
    `${path}.lock`,
    () => {
      const data = loadCredentials(opts.env);
      const section: Table = { ...(data[provider] ?? {}), api_key: key };
      if (spec?.project) section.base_url = normalizeBaseUrl(spec.baseUrl);
      else delete section.base_url;
      data[provider] = section;
      writePrivate(path, `${stringify(data).trimEnd()}\n`);
    },
    lockOpts,
  );
  return path;
}

export function unsetApiKey(provider: string, opts: { env: Env }): boolean {
  const path = credentialsPath(opts.env);
  if (!existsSync(path)) return false;
  return withFileLock(
    `${path}.lock`,
    () => {
      const data = loadCredentials(opts.env);
      if (!Object.hasOwn(data, provider)) return false;
      delete data[provider];
      writePrivate(path, `${stringify(data).trimEnd()}\n`);
      return true;
    },
    lockOpts,
  );
}

export function maskKey(apiKey: string): string {
  const tail = apiKey.trim().slice(-4);
  return `****${tail}`;
}
