import { readFileSync } from "node:fs";
import { join } from "node:path";
import { realpathLoose, userConfigDir } from "@luna/core";
import type { ExtensionItem } from "@luna/protocol";
import { LunaConfigError } from "../config/credentials.ts";
import { withFileLock, writePrivate } from "../config/files.ts";

type Env = Record<string, string | undefined>;
type Key = Pick<ExtensionItem, "kind" | "name"> & { scope: ExtensionItem["scope"] | "builtin" };

function file(env: Env): string {
  return join(userConfigDir(env), "disabled-extensions.json");
}

function read(env: Env): Set<string> {
  try {
    const keys: unknown = JSON.parse(readFileSync(file(env), "utf8"));
    if (Array.isArray(keys) && keys.every((k) => typeof k === "string")) return new Set(keys);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
  }
  throw new LunaConfigError("Cannot read extension switches");
}

function key(root: string, { scope, kind, name }: Key): string {
  return JSON.stringify([
    scope === "project" ? root : scope === "builtin" ? "builtin" : null,
    kind,
    name,
  ]);
}

/** Снимок на время жизни агента. Проект не может изменить глобальный переключатель файлом в репозитории. */
export function switches(workdir: string, env: Env) {
  const disabled = read(env);
  const root = realpathLoose(workdir);
  // Встроенные расширения требуют явного включения. Старые ключи содержат
  // только абсолютный путь либо null в первой позиции.
  return (item: Key) => disabled.has(key(root, item)) === (item.scope === "builtin");
}

export function setEnabled(workdir: string, env: Env, item: Key, enabled: boolean): void {
  const path = file(env);
  withFileLock(`${path}.lock`, () => {
    const disabled = read(env);
    const id = key(realpathLoose(workdir), item);
    if (enabled !== (item.scope === "builtin")) disabled.delete(id);
    else disabled.add(id);
    writePrivate(path, `${JSON.stringify([...disabled])}\n`);
  });
}
