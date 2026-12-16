/**
 * Конфиг MCP-серверов (Claude-совместимый `mcp.json`, Python `luna_core.mcp`): чтение,
 * слияние, подстановка `${VAR}`, правка и определение транспорта.
 */
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { LunaError } from "../errors.ts";
import { pyRepr } from "../policy/pystr.ts";
import { isWithin, readTextBounded } from "../util/fsx.ts";
import { ensureProjectDir, writeProjectFile } from "../util/projectwrite.ts";
import { Workspace } from "../workspace.ts";

/** Описание сервера как в `mcpServers`; поля проверяет {@link transportOf}. */
export type McpServerSpec = Record<string, unknown>;

/** Окружение для `${VAR}`: `undefined` — переменной нет. */
export type Environ = Record<string, string | undefined>;

/** Определение MCP-сервера или файл конфига неверны (Python `MCPConfigError`). */
export class McpConfigError extends LunaError {
  override name = "McpConfigError";
}

/**
 * Битый JSON в файле, который правят `addServer`/`removeServer` (в Python — исходный
 * `ValueError`, приложение пишет «Invalid JSON in <path>: <detail>»). `detail` — текст
 * ошибки разбора.
 */
export class McpJsonError extends McpConfigError {
  override name = "McpJsonError";
  constructor(
    readonly path: string,
    readonly detail: string,
  ) {
    super(`cannot read ${path}: ${detail}`);
  }
}

/** Больше этого `mcp.json` не читается. */
export const MAX_MCP_CONFIG_BYTES = 1024 * 1024;

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** Более короткие значения не редактируются: замена исказила бы обычный текст. */
const MIN_REDACTED = 4;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Своё свойство даже для имени `__proto__` (как ключ словаря Python). */
function setOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Заменить `${VAR}` в строках рекурсивно (ключи не трогаются); неизвестные остаются. */
export function expandEnv(value: unknown, environ: Environ): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_REF, (whole, name: string) =>
      Object.hasOwn(environ, name) ? (environ[name] ?? whole) : whole,
    );
  }
  if (Array.isArray(value)) return value.map((v) => expandEnv(v, environ));
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) setOwn(out, k, expandEnv(v, environ));
    return out;
  }
  return value;
}

function referencedVars(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === "string") {
    for (const m of value.matchAll(ENV_REF)) into.add(m[1] as string);
  } else if (Array.isArray(value)) {
    for (const v of value) referencedVars(v, into);
  } else if (isObject(value)) {
    for (const v of Object.values(value)) referencedVars(v, into);
  }
  return into;
}

/**
 * Значения, подставленные вместо `${VAR}` в `files`, → `"${VAR}"`: ими редактируются
 * предупреждения и ошибки, повторяющие развёрнутый секрет. Значения короче 4 символов
 * пропускаются.
 */
export function envRedactions(files: readonly string[], environ: Environ): Map<string, string> {
  const names = new Set<string>();
  for (const path of files) referencedVars(readServers(path), names);
  return redactionsFor(names, environ);
}

/** Как {@link envRedactions}, но для одного описания (ещё не развёрнутого) сервера. */
export function specRedactions(spec: unknown, environ: Environ): Map<string, string> {
  return redactionsFor(referencedVars(spec, new Set()), environ);
}

function redactionsFor(names: ReadonlySet<string>, environ: Environ): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of [...names].sort()) {
    const value = environ[name] ?? "";
    if (value.length >= MIN_REDACTED) out.set(value, `\${${name}}`);
  }
  return out;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/** Разобранный документ или `undefined`, если файла нет. Ошибка разбора — `McpJsonError`. */
function readDoc(path: string): unknown {
  let text: string;
  try {
    text = readTextBounded(path, MAX_MCP_CONFIG_BYTES);
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw new McpConfigError(`cannot read ${path}: ${errorText(err)}`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new McpJsonError(path, errorText(err));
  }
}

/** Только пользовательский конфиг. Переменные встроенного сервера не наследует проектный. */
export function builtinEnv(path: string, name: string, environ: Environ): Record<string, string> {
  const doc = readDoc(path);
  if (!isObject(doc) || !isObject(doc.builtinEnv) || !Object.hasOwn(doc.builtinEnv, name))
    return {};
  const values = expandEnv(doc.builtinEnv[name], environ);
  if (!isObject(values)) throw new McpConfigError("Invalid builtinEnv");
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
        throw new McpConfigError("Invalid builtinEnv value");
      return [key, String(value)];
    }),
  );
}

/** `mcpServers` файла: нет файла или не объект — `{}` (Python `_read`). */
function readServers(path: string): Record<string, unknown> {
  const doc = readDoc(path);
  const servers = isObject(doc) ? (doc.mcpServers ?? {}) : {};
  return isObject(servers) ? servers : {};
}

/** Слить `mcpServers` из `files` (позже — побеждает) и развернуть `${VAR}`. */
export function loadMcpConfig(
  files: readonly string[],
  environ: Environ,
): Record<string, McpServerSpec> {
  const merged: Record<string, unknown> = {};
  for (const path of files) {
    for (const [name, spec] of Object.entries(readServers(path))) setOwn(merged, name, spec);
  }
  const out: Record<string, McpServerSpec> = {};
  for (const [name, spec] of Object.entries(merged)) {
    setOwn(out, name, expandEnv(spec, environ));
  }
  return out;
}

// Не выдаём клиенту проверяемый офлайн хеш потенциально секретных данных.
const revisionKey = randomBytes(32);
function revision(path: string, name: string, spec: unknown): string {
  return createHmac("sha256", revisionKey)
    .update(JSON.stringify([resolve(path), name, spec]))
    .digest("hex");
}

export function mcpRevisions(path: string): [string, string][] {
  return Object.entries(readServers(path)).map(([name, spec]) => [
    name,
    revision(path, name, spec),
  ]);
}

export class McpRevisionConflict extends McpConfigError {}

export interface McpWriteOptions {
  /** addServer: null — только создание, строка — только замена текущей версии. */
  expectedRevision?: string | null;
  /**
   * Корень проекта: файл пишется безопасным писателем проекта (каталоги по одному через
   * `Workspace`, ссылки наружу — ошибка, на месте файла ссылка заменяется, а не пишется в её
   * цель). Без него — обычная атомарная запись пользовательского файла.
   */
  root?: string;
}

/** Python `json.dumps(doc, indent=2, ensure_ascii=False) + "\n"`. */
function dumpDoc(doc: unknown): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

const tmpName = (name: string) =>
  `.${name}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;

/** Пользовательский файл: tmp рядом (O_EXCL) + rename; ссылка (stow) сохраняется. */
function writeUserFile(path: string, text: string): void {
  let target = path;
  let mode = 0o644;
  try {
    target = realpathSync(path);
    mode = statSync(target).mode & 0o777;
  } catch {
    // файла ещё нет
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = join(dirname(target), tmpName(basename(target)));
  try {
    writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode });
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Файл проекта под `root`: tmp через писатель проекта + rename в разрешённом каталоге. */
function writeProjectConfig(root: string, path: string, text: string): void {
  const absRoot = resolve(root);
  const absDir = dirname(resolve(path));
  if (!isWithin(absDir, absRoot)) throw new Error(`${path} is outside ${root}`);
  const dirParts = relative(absRoot, absDir).split(sep).filter(Boolean);
  const workspace = new Workspace(absRoot);
  const tmp = tmpName(basename(path));
  writeProjectFile(workspace, dirParts, tmp, text, "create");
  const dir = ensureProjectDir(workspace, dirParts);
  try {
    renameSync(join(dir, tmp), join(dir, basename(path)));
  } catch (err) {
    rmSync(join(dir, tmp), { force: true });
    throw err;
  }
}

function writeDoc(path: string, doc: unknown, opts: McpWriteOptions): void {
  const text = dumpDoc(doc);
  if (Buffer.byteLength(text) > MAX_MCP_CONFIG_BYTES)
    throw new McpConfigError("MCP config too large");
  try {
    if (opts.root === undefined) writeUserFile(path, text);
    else writeProjectConfig(opts.root, path, text);
  } catch (err) {
    throw new McpConfigError(`cannot write ${path}: ${errorText(err)}`);
  }
}

/** Записать `mcpServers.<name>` в `path` (каталог создаётся); возвращает `path`. */
export function addServer(
  path: string,
  name: string,
  spec: McpServerSpec,
  opts: McpWriteOptions = {},
): string {
  const doc = readDoc(path) ?? {};
  if (!isObject(doc)) throw new McpConfigError(`cannot read ${path}: not a JSON object`);
  const servers = doc.mcpServers ?? {};
  if (!isObject(servers))
    throw new McpConfigError(`cannot read ${path}: mcpServers is not an object`);
  if (opts.expectedRevision !== undefined) {
    const current = Object.hasOwn(servers, name) ? revision(path, name, servers[name]) : null;
    if (current !== opts.expectedRevision) throw new McpRevisionConflict("MCP revision conflict");
  }
  setOwn(servers, name, spec);
  setOwn(doc, "mcpServers", servers);
  writeDoc(path, doc, opts);
  return path;
}

/** Удалить `mcpServers.<name>` из `path`; `true` — был. */
export function removeServer(path: string, name: string, opts: McpWriteOptions = {}): boolean {
  const doc = readDoc(path);
  if (!isObject(doc)) return false;
  const servers = doc.mcpServers;
  if (!isObject(servers) || !Object.hasOwn(servers, name)) return false;
  delete servers[name];
  writeDoc(path, doc, opts);
  return true;
}

/** Python truthiness для значений JSON. */
function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (isObject(v)) return Object.keys(v).length > 0;
  return Boolean(v);
}

/** `stdio`, `http` или `sse` для описания сервера. */
export function transportOf(name: string, spec: McpServerSpec): "stdio" | "http" | "sse" {
  if (isObject(spec)) {
    // Python `spec.get("type") or spec.get("transport")`
    const kind = truthy(spec.type) ? spec.type : (spec.transport ?? null);
    if (Object.hasOwn(spec, "command") && (kind === null || kind === "stdio")) return "stdio";
    if (
      (kind === "http" || kind === "streamable_http" || kind === "streamable-http") &&
      truthy(spec.url)
    ) {
      return "http";
    }
    if (kind === "sse" && truthy(spec.url)) return "sse";
  }
  throw new McpConfigError(
    `MCP server ${pyRepr(name)}: need a 'command' (stdio) or a 'url' with type 'http' or 'sse'`,
  );
}
