/**
 * Курируемый реестр скилов и пользовательские дополнения (порт скиловой части
 * `PY/luna/extensions/registry.py`; MCP-часть — фаза 6). Встроенные записи — в
 * `registry.toml` рядом, пользовательские — в `registry.toml` каталога настроек Luna:
 * они дополняют встроенные и перекрывают их по имени.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { comparePy, pyRepr, userConfigDir } from "@luna/core";
import { parse } from "smol-toml";
import { LunaConfigError } from "../config/credentials.ts";
import packaged from "./registry.toml";

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Таблица `[skills.*]` как `Map` (имя `__proto__` из TOML — обычный ключ). */
function skillTable(data: Table, source: string): Map<string, Table> {
  const out = new Map<string, Table>();
  const skills = Object.hasOwn(data, "skills") ? data.skills : undefined;
  if (skills === undefined) return out;
  if (!isTable(skills)) throw new LunaConfigError(`Cannot read ${source}: [skills] is not a table`);
  for (const [name, entry] of Object.entries(skills)) {
    if (!isTable(entry)) {
      throw new LunaConfigError(`Cannot read ${source}: [skills.${name}] is not a table`);
    }
    out.set(name, { ...entry });
  }
  return out;
}

/** Встроенные скилы (Python `SKILL_REGISTRY`). */
export const SKILL_REGISTRY: ReadonlyMap<string, Readonly<Table>> = skillTable(
  packaged,
  "registry.toml",
);

/** Путь пользовательского `registry.toml`. */
export const registryPath = (env: Env): string => join(userConfigDir(env), "registry.toml");

/** Скилы из пользовательского `registry.toml` (нет файла — пусто). */
export function loadUserSkills(env: Env): Map<string, Table> {
  const path = registryPath(env);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return new Map();
    throw new LunaConfigError(`Cannot read ${path}: ${code ?? String(err)}`);
  }
  let data: unknown;
  try {
    data = parse(text);
  } catch (err) {
    throw new LunaConfigError(
      `Cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return skillTable(isTable(data) ? data : {}, path);
}

function merged(env: Env): Map<string, Table> {
  const out = new Map<string, Table>(SKILL_REGISTRY as Map<string, Table>);
  for (const [name, entry] of loadUserSkills(env)) out.set(name, entry);
  return out;
}

/** Имена всех известных скилов (встроенные + пользовательские), по порядку Python. */
export function knownSkills(env: Env): string[] {
  return [...merged(env).keys()].sort(comparePy);
}

/** `{ repo, path }` скила `name`; неизвестный — `LunaConfigError`. */
export function resolveSkill(name: string, env: Env): Table {
  const reg = merged(env);
  const entry = reg.get(name);
  if (entry === undefined) {
    const known = [...reg.keys()].sort(comparePy).join(", ");
    throw new LunaConfigError(
      `Unknown skill ${pyRepr(name)}. Known: ${known}. ` +
        "Or pass a repo: luna skills add owner/repo[/subdir]",
    );
  }
  return { ...entry };
}
