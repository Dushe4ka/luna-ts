/**
 * Курируемый реестр MCP-серверов и скилов и пользовательские дополнения (порт
 * `PY/luna/extensions/registry.py`). Встроенные записи — в `registry.toml` рядом,
 * пользовательские — в `registry.toml` каталога настроек Luna: они дополняют встроенные и
 * перекрывают их по имени (запись целиком).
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

type Kind = "mcp" | "skills";

/** Таблица `[<kind>.*]` как `Map` (имя `__proto__` из TOML — обычный ключ). */
function kindTable(data: Table, kind: Kind, source: string): Map<string, Table> {
  const out = new Map<string, Table>();
  const entries = Object.hasOwn(data, kind) ? data[kind] : undefined;
  if (entries === undefined) return out;
  if (!isTable(entries)) {
    throw new LunaConfigError(`Cannot read ${source}: [${kind}] is not a table`);
  }
  for (const [name, entry] of Object.entries(entries)) {
    if (!isTable(entry)) {
      throw new LunaConfigError(`Cannot read ${source}: [${kind}.${name}] is not a table`);
    }
    out.set(name, structuredClone(entry));
  }
  return out;
}

/** Встроенные MCP-серверы (Python `MCP_REGISTRY`). */
export const MCP_REGISTRY: ReadonlyMap<string, Readonly<Table>> = kindTable(
  packaged,
  "mcp",
  "registry.toml",
);

/** Встроенные скилы (Python `SKILL_REGISTRY`). */
export const SKILL_REGISTRY: ReadonlyMap<string, Readonly<Table>> = kindTable(
  packaged,
  "skills",
  "registry.toml",
);

/** Путь пользовательского `registry.toml`. */
export const registryPath = (env: Env): string => join(userConfigDir(env), "registry.toml");

/** Записи `kind` из пользовательского `registry.toml` (нет файла — пусто). */
function loadUser(env: Env, kind: Kind): Map<string, Table> {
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
  return kindTable(isTable(data) ? data : {}, kind, path);
}

/** Скилы из пользовательского `registry.toml` (нет файла — пусто). */
export const loadUserSkills = (env: Env): Map<string, Table> => loadUser(env, "skills");

/** MCP-серверы из пользовательского `registry.toml` (нет файла — пусто). */
export const loadUserMcp = (env: Env): Map<string, Table> => loadUser(env, "mcp");

function merged(env: Env, kind: Kind): Map<string, Table> {
  const builtin = kind === "mcp" ? MCP_REGISTRY : SKILL_REGISTRY;
  const out = new Map<string, Table>();
  for (const [name, entry] of builtin) out.set(name, structuredClone(entry) as Table);
  for (const [name, entry] of loadUser(env, kind)) out.set(name, entry);
  return out;
}

/** Имена всех известных MCP-серверов (встроенные + пользовательские), по порядку Python. */
export function knownMcp(env: Env): string[] {
  return [...merged(env, "mcp").keys()].sort(comparePy);
}

/** Описание MCP-сервера `name` из реестра; неизвестный — `LunaConfigError`. */
export function resolveMcp(name: string, env: Env): Table {
  const reg = merged(env, "mcp");
  const entry = reg.get(name);
  if (entry === undefined) {
    const known = [...reg.keys()].sort(comparePy).join(", ");
    throw new LunaConfigError(
      `Unknown MCP server ${pyRepr(name)}. Known: ${known}. ` +
        `Or pass an explicit command: luna mcp add ${name} -- npx -y <pkg>`,
    );
  }
  return entry;
}

/** Имена всех известных скилов (встроенные + пользовательские), по порядку Python. */
export function knownSkills(env: Env): string[] {
  return [...merged(env, "skills").keys()].sort(comparePy);
}

/** `{ repo, path }` скила `name`; неизвестный — `LunaConfigError`. */
export function resolveSkill(name: string, env: Env): Table {
  const reg = merged(env, "skills");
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
