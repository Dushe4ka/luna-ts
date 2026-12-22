import { packagePath, type ReadonlyPackage } from "../archive.ts";

export type Json = Record<string, unknown>;
export interface Layout {
  skills: string[];
  mcp: (string | Json)[];
  apps?: boolean;
  schema?: string;
  unsupported?: string[];
  blocked?: string;
}
export function object(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function invalid(): never {
  throw new Error("Недопустимый манифест или путь компонента.");
}
export class PackageSecretError extends Error {}
export function secret(): never {
  throw new PackageSecretError(
    "В пакете найден секрет. Замените значение на локальную ссылку до установки.",
  );
}

const sensitive =
  /(?:authorization|cookie|password|passwd|api[-_]?key|private[-_]?key|token|secret|credentials?)$/i;
const reference = /^(?:(?:Bearer|Basic) )?\$\{[A-Za-z_][\w]*\}$/i;

export function checkText(value: string) {
  if (
    /(?:\b(?:Bearer|Basic)\s+[\w+/.=-]+|\bsk-[\w-]{16,}|\bgh[pousr]_[\w]{20,}|PRIVATE KEY-----|(?:token|password|api[_-]?key|secret)\s*[:=]\s*[^$\s]|https?:\/\/[^/\s]+@)/i.test(
      value,
    )
  )
    secret();
}

function checkConfig(value: unknown, depth = 0) {
  if (depth > 32) invalid();
  if (typeof value === "string") checkText(value);
  if (!object(value) && !Array.isArray(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (sensitive.test(key) && typeof item === "string" && item && !reference.test(item)) secret();
    checkConfig(item, depth + 1);
  }
}

export function text(tree: ReadonlyPackage, path: string) {
  const data = tree.get(path);
  if (!data || data.length > 1024 * 1024) invalid();
  try {
    return new TextDecoder("utf8", { fatal: true }).decode(data);
  } catch {
    return invalid();
  }
}
export function json(tree: ReadonlyPackage, path: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(text(tree, path));
  } catch {
    return invalid();
  }
  if (!object(value)) invalid();
  checkConfig(value);
  return value;
}
export function relativePath(path: string, claude = false) {
  const local = claude ? path.replace(/^\$\{CLAUDE_PLUGIN_ROOT\}(?=[\\/]|$)/, ".") : path;
  if (/[$%~]/.test(local)) invalid();
  return packagePath(local.replace(/^\.[\\/]/, "").replace(/[\\/]$/, ""));
}
export function roots(value: unknown, claude = false) {
  if (value === undefined) return ["skills"];
  if (Array.isArray(value) && value.length > 256) invalid();
  return (Array.isArray(value) ? value : [value]).map((v) =>
    typeof v === "string" ? relativePath(v, claude) : invalid(),
  );
}
export function mcpSources(tree: ReadonlyPackage, value: unknown, claude = false) {
  const refs = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (refs.length > 256) invalid();
  const result = new Set<string | Json>();
  for (const ref of refs) {
    if (typeof ref === "string") result.add(relativePath(ref, claude));
    else if (object(ref)) result.add(ref);
    else invalid();
  }
  if (tree.has(".mcp.json")) result.add(".mcp.json");
  return [...result];
}
