import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  assertTarget,
  connectionKey,
  type McpAccess,
  type PluginPolicy,
  PluginPolicyError,
  readTextBounded,
  stopConnections,
  userConfigDir,
  watchConnection,
} from "@luna/core";
import type { PluginPart } from "@luna/protocol";
import { userOffline } from "../config/config.ts";
import { writePrivate } from "../config/files.ts";
import { resolvePluginPolicy } from "../plugins/policy.ts";
import { services } from "../plugins/services.ts";
import { protect, unprotect } from "./secret-win32.ts";

type Env = Record<string, string | undefined>;
const endpoints = new Map([
  ["y-mail", "https://mcp.360.yandex.net/v1/mail/mcp"],
  ["y-disk", "https://mcp.360.yandex.net/v1/disk/mcp"],
  ["y-calendar", "https://mcp.360.yandex.net/v1/calendar/mcp"],
  ["y-meet", "https://mcp.360.yandex.net/v1/telemost/mcp"],

  ["github", "https://api.githubcopilot.com/mcp/"],
]);

// Удалённая из поставки карточка перестаёт принимать токен. Её старый
// ключ по-прежнему можно вычислить для локального выхода и удаления.
const enabled = new Map<string, string>(
  services.filter((s) => !s.oauth && endpoints.get(s.key) === s.url).map((s) => [s.key, s.url]),
);
const enabledUrls = new Set(enabled.values());

export function tokenEndpoint(name: string, url: string, oauth: boolean) {
  return oauth === false && enabled.get(name) === url;
}

// Только сервер назначает этот идентификатор. Парсер импортированных пакетов
// не переносит connectionId из mcp.json.
export const tokenId = () => `token:${randomUUID()}`;
export const usesToken = (part: PluginPart) => !!part.connectionId?.startsWith("token:");
export function prepareBuiltinToken(part: PluginPart) {
  const server = part.server;
  const url = endpoints.get(part.name);
  if (!url || server?.type !== "http" || server.oauth || server.headers) return;
  if (server.url !== new URL(url).href && server.url !== url) throw denied();
  part.server = { type: "http", url, oauth: false };
  part.connectionId = tokenId();
}

const denied = () => new PluginPolicyError("токену MCP");
export function checkTokenPolicy(policy: PluginPolicy, url: string) {
  if (policy.mode !== "online" || !enabledUrls.has(url)) throw denied();
  assertTarget(policy, "mcp", url);
}

export function tokenKey(id: string, root: string | null, part: PluginPart) {
  const server = part.server;
  if (
    !usesToken(part) ||
    !part.connectionId ||
    server?.type !== "http" ||
    server.headers ||
    !server.url ||
    server.oauth !== false ||
    endpoints.get(part.name) !== server.url
  )
    throw denied();
  return connectionKey({
    id: part.connectionId,
    scope: root === null ? "user" : `project:${root}`,
    resource: server.url,
    account: id,
  });
}

const folder = (env: Env) => join(userConfigDir(env), "mcp-access");
function file(env: Env, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw denied();
  return join(folder(env), `${key}.json`);
}
const windows = process.platform === "win32";
function validate(env: Env, path: string, removing = false) {
  const dir = lstatSync(folder(env), { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw denied();
  if (removing) return; // unlink не переходит по ссылке.
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1 || (!windows && st.mode & 0o077))) throw denied();
}

function read(env: Env, key: string) {
  try {
    const path = file(env, key);
    validate(env, path);
    const raw = readTextBounded(path, 64 * 1024);
    const data = JSON.parse(windows ? unprotect(raw) : raw);
    if (
      data.key === key &&
      typeof data.nonce === "string" &&
      /^[a-f0-9]{64}$/.test(data.nonce) &&
      typeof data.token === "string" &&
      /^[A-Za-z0-9._~+/-]+=*$/.test(data.token) &&
      data.token.length <= 8192
    )
      // Отпечаток всего файла с одноразовым nonce. Подмена даже одного
      // значения аннулирует допуск, одинаковые секреты не связывают профили.
      return {
        generation: createHash("sha256").update(raw).digest("hex"),
        token: data.token as string,
      };
  } catch {
    // Нет файла, повреждён или подменён — доступ закрыт.
  }
}
export const tokenGeneration = (env: Env, key: string) => read(env, key)?.generation;

/** Только под блокировкой индекса. Смена секрета аннулирует старые разрешения. */
export function writeToken(env: Env, key: string, token?: string) {
  const path = file(env, key);
  validate(env, path, token === undefined);
  if (token === undefined) rmSync(path, { force: true });
  else {
    mkdirSync(folder(env), { recursive: true, mode: 0o700 });
    const raw = JSON.stringify({ key, nonce: randomBytes(32).toString("hex"), token });
    writePrivate(path, windows ? protect(raw) : raw);
  }
  stopConnections(path);
}

export function tokenAccess(
  env: Env,
  name: string,
  url: string,
  source: string | { key: string; generation: string },
): McpAccess {
  if (!tokenEndpoint(name, url, false)) throw denied();
  return {
    name,
    url,
    scheme: name === "github" ? "Bearer" : "OAuth",
    watch(stop, signal) {
      if (typeof source !== "string") watchConnection(file(env, source.key), stop, signal);
    },
    read() {
      if (env.LUNA_DISABLE_PLUGINS === "1") throw denied();
      checkTokenPolicy(resolvePluginPolicy({ env, offline: userOffline(env) }), url);
      if (typeof source === "string") return source;
      const current = read(env, source.key);
      if (!current || current.generation !== source.generation) throw denied();
      return current.token;
    },
  };
}
