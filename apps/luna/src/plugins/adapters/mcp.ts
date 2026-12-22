import { PluginPart } from "@luna/protocol";
import type { ReadonlyPackage } from "../archive.ts";
import { checkText, invalid, json, type Layout, object, relativePath, secret } from "./common.ts";

const binding = "Требуется отдельная привязка параметров или секретов.";
const unsupported = "Неподдерживаемый транспорт или параметры MCP.";
const variable = /\$|%[^%]+%|\p{Cc}/u;

function safeFields(input: unknown, headers: boolean) {
  if (!object(input)) return;
  const entries = Object.entries(input);
  for (const [key, value] of entries) {
    if (typeof value !== "string" || variable.test(value)) return;
    if (headers) {
      if (
        !/^(?:accept|content-type|accept-language)$/i.test(key) ||
        !/^[\w.*+ ,;=/-]{1,128}$/.test(value)
      )
        return;
    } else if (
      !/^(?:LANG|LC_ALL|LOG_LEVEL|NODE_ENV|NO_COLOR|TZ)$/.test(key) ||
      !/^[\w./+-]{1,64}$/.test(value)
    )
      return;
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) as Record<
    string,
    string
  >;
}

function local(value: string, claude: boolean) {
  if (value === "." || value === "./" || (claude && /^\$\{CLAUDE_PLUGIN_ROOT\}$/.test(value)))
    return ".";
  return `./${relativePath(value, claude)}`;
}
function argument(arg: string, claude: boolean) {
  const option = arg.match(/^(--?[\w-]+=)/)?.[0] ?? "";
  const value = arg.slice(option.length);
  if (/^(?:[.~]|\$\{CLAUDE_PLUGIN_ROOT\}|[a-z]:|[\\/])/i.test(value) || /[\\/]/.test(value))
    return option + local(value, claude);
  if (variable.test(arg) || value === "..") invalid();
  return arg;
}

function serverPart(name: string, spec: unknown, claude: boolean): PluginPart {
  checkText(name);
  const skip = (issue = unsupported): PluginPart => ({ kind: "unsupported", name, issue });
  if (
    !object(spec) ||
    !/^[\w.-]{1,128}$/.test(name) ||
    ["__proto__", "constructor", "prototype"].includes(name)
  )
    return skip();
  const type =
    spec.type !== undefined
      ? spec.type
      : spec.transport !== undefined
        ? spec.transport
        : spec.url !== undefined
          ? "http"
          : "stdio";
  if (typeof type !== "string") return skip();
  const allowed =
    type === "stdio" ? ["command", "args", "cwd", "env"] : ["url", "headers", "oauth"];
  if (
    Object.keys(spec).some(
      (key) => !["type", "transport", "disabled", "description", ...allowed].includes(key),
    )
  )
    return skip(binding);
  if (
    (spec.type !== undefined && spec.transport !== undefined && spec.type !== spec.transport) ||
    (spec.disabled !== undefined && spec.disabled !== false)
  )
    return skip();
  let server: NonNullable<PluginPart["server"]>;
  let issue: string | undefined;
  if (
    type === "stdio" &&
    typeof spec.command === "string" &&
    spec.url === undefined &&
    spec.headers === undefined
  ) {
    const args = spec.args === undefined ? [] : spec.args;
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string") || !spec.command.trim())
      return skip();
    let needsBinding = false;
    for (const [index, arg] of args.entries()) {
      const flag =
        /^--?(?:password|token|api[-_]?key|secret|auth|access[-_]?token)(?:=(.*))?$/i.exec(arg);
      if (!flag) continue;
      if (!/^\$\{[A-Za-z_]\w*\}$/.test(flag[1] ?? args[index + 1] ?? "")) secret();
      needsBinding = true;
    }
    if (needsBinding) return skip(binding);
    if (spec.cwd !== undefined && typeof spec.cwd !== "string") return skip();
    const env = spec.env === undefined ? undefined : safeFields(spec.env, false);
    if (!env && spec.env !== undefined) return skip(binding);
    try {
      const command = /^[\w+-][\w.+-]*$/.test(spec.command)
        ? spec.command
        : local(spec.command, claude);
      if (command === ".") return skip();
      server = {
        type: "stdio",
        command,
        args: args.map((a) => argument(a, claude)),
        ...(spec.cwd !== undefined ? { cwd: local(spec.cwd, claude) } : {}),
        ...(env ? { env } : {}),
      };
    } catch {
      return skip("Путь или переменная вне поддерживаемого корня пакета.");
    }
  } else if (
    ["http", "streamable-http", "streamable_http"].includes(type) &&
    typeof spec.url === "string" &&
    spec.command === undefined &&
    spec.env === undefined &&
    spec.args === undefined &&
    spec.cwd === undefined
  ) {
    if (variable.test(spec.url) || !/^https?:\/\//i.test(spec.url)) return skip();
    let url: URL;
    try {
      url = new URL(spec.url);
    } catch {
      return skip();
    }
    if (url.username || url.password || url.search || url.hash) secret();
    const headers = spec.headers === undefined ? undefined : safeFields(spec.headers, true);
    if (spec.headers !== undefined && !headers) return skip(binding);
    server = {
      type: "http",
      url: url.href,
      ...(headers ? { headers } : {}),
      ...(spec.oauth === true ? { oauth: true } : {}),
    };
    if (spec.oauth !== undefined && typeof spec.oauth !== "boolean")
      issue = "Для OAuth нужна отдельная авторизация в Luna.";
  } else return skip();
  const part = PluginPart.safeParse({ kind: "mcp", name, server, issue });
  return part.success ? part.data : skip();
}

export function commandIssue(tree: ReadonlyPackage, command: string, present?: boolean) {
  if (command.startsWith("./")) {
    if (!tree.has(command.slice(2))) return "Не найдена программа MCP в пакете.";
    if (process.platform !== "win32")
      return "Встроенная программа MCP на этой ОС сохраняется без права запуска.";
    return;
  }
  if (present === undefined) return "Требуется проверка программы MCP.";
  if (!present) return "Не найдена программа MCP.";
}

export function servers(tree: ReadonlyPackage, layout: Layout, claude: boolean): PluginPart[] {
  const parts = new Map<string, PluginPart>();
  for (const source of layout.mcp) {
    if (typeof source === "string" && !tree.has(source)) {
      parts.set(source, { kind: "unsupported", name: "MCP", issue: "Нет указанного файла MCP." });
      continue;
    }
    const doc = typeof source === "string" ? json(tree, source) : source;
    if (
      doc.$schema !== undefined &&
      (layout.schema
        ? doc.$schema !== layout.schema
        : typeof doc.$schema !== "string" ||
          !/^https:\/\/agent-plugins\.org\/schemas\/1\.[01]\.0\/mcp\.schema\.json$/.test(
            doc.$schema,
          ))
    ) {
      parts.set("schema", { kind: "unsupported", name: "MCP", issue: "Неизвестная схема MCP." });
      continue;
    }
    const entries = Object.hasOwn(doc, "mcpServers") ? doc.mcpServers : doc;
    if (!object(entries)) invalid();
    for (const [name, spec] of Object.entries(entries)) {
      if (name === "$schema") continue;
      const part: PluginPart =
        layout.schema && object(spec) && spec.type === undefined && spec.transport === undefined
          ? { kind: "unsupported", name, issue: "В переносимом пакете нужен явный транспорт MCP." }
          : serverPart(name, spec, claude);
      const command = part.server?.command;
      if (command) part.issue = commandIssue(tree, command);
      const prev = parts.get(name);
      if (prev && JSON.stringify(prev) !== JSON.stringify(part)) invalid();
      parts.set(name, part);
      if (parts.size > 256) invalid();
    }
  }
  return [...parts.values()];
}
