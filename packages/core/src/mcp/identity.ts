/** Ключи привязок OAuth. В путях и указателях нет адресов, имён проектов и аккаунтов. */
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { userConfigDir } from "../platform/paths.ts";

export interface ConnectionIdentity {
  id: string;
  scope: string;
  resource: string;
  issuer?: string;
  clientId?: string;
  account?: string;
  scopes?: readonly string[];
  /** Ограничение потребителя, не часть стабильного ключа хранилища. */
  expectedLogin?: string;
}

export function connectionKey(identity: ConnectionIdentity): string {
  const { id, scope, resource, issuer, clientId, account, scopes } = identity;
  if (!id || !scope) throw new Error("Нужны идентификатор и область подключения");
  const rights = [
    ...new Set(scopes?.flatMap((group) => group.split(/\s+/)).filter(Boolean)),
  ].sort();
  return createHash("sha256")
    .update(
      JSON.stringify([
        id,
        scope,
        new URL(resource).href,
        issuer ? new URL(issuer).href : null,
        clientId,
        account,
        rights,
      ]),
    )
    .digest("hex");
}

export function credentialPath(dir: string, key: string): string {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Некорректный ключ подключения");
  return resolve(dir, "connections", `${key}.json`);
}

const sessions = new Map<string, Set<() => void>>();
export function watchConnection(path: string, stop: () => void, signal: AbortSignal): void {
  signal.throwIfAborted();
  const active = sessions.get(path) ?? new Set();
  sessions.set(path, active);
  active.add(stop);
  signal.addEventListener(
    "abort",
    () => {
      active.delete(stop);
      if (!active.size) sessions.delete(path);
    },
    { once: true },
  );
}

export function stopConnections(path: string): void {
  for (const stop of [...(sessions.get(path) ?? [])]) stop();
}

/** Локальный выход. Отзыв у поставщика выполняется отдельно пользователем. */
export async function forgetConnection(
  key: string,
  tokenDir = join(userConfigDir(), "mcp-tokens"),
): Promise<void> {
  const path = credentialPath(tokenDir, key);
  stopConnections(path);
  rmSync(path, { force: true });
}
