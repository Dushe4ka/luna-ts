/** Проверки до DNS и запуска. Изоляцию самого дочернего процесса обеспечивает ОС. */
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";

export type PluginMode = "local" | "intranet" | "online";
export type TargetPurpose = "mcp" | "oauth" | "result" | "catalog" | "model";
interface LaunchRule {
  command: string;
  sha256: string;
  cwd: string;
  args: readonly string[];
  env: readonly string[];
}
export interface PluginPolicy {
  mode: PluginMode;
  targets?: Partial<Record<TargetPurpose, readonly string[]>>;
  catalogDigests?: Readonly<Record<string, string>>;
  launchers?: readonly LaunchRule[];
  /** Только от хоста. Источник — исходный объект, до преобразования транспорта. */
  builtin?: (source: object, spec: LaunchSpec) => boolean;
}
export class PluginPolicyError extends Error {
  constructor(target: string) {
    super(`Нет доступа к ${target}. Запросите разрешение у администратора.`);
  }
}

/** Совпадение пути точное, query (в т. ч. PKCE и state) не является адресом. */
export function assertTarget(
  policy: PluginPolicy,
  purpose: TargetPurpose,
  input: URL | string,
): void {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new PluginPolicyError("адресу");
  }
  const { hostname, protocol, origin, pathname } = url;
  const local =
    hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  const valid =
    !url.username &&
    !url.password &&
    !url.hash &&
    (protocol === "https:" ||
      (protocol === "http:" && (local || purpose === "mcp" || purpose === "model")));
  if (valid) {
    if (local) return;
    if (policy.mode === "online" && !policy.targets) return;
    if (
      (policy.mode === "intranet" || policy.mode === "online") &&
      policy.targets?.[purpose]?.some((raw) => {
        const target = new URL(raw);
        return target.origin === origin && target.pathname === pathname;
      })
    )
      return;
  }
  throw new PluginPolicyError(origin === "null" ? "адресу" : origin);
}

export interface LaunchSpec {
  command: string;
  cwd: string;
  args: readonly string[];
  env?: Record<string, string>;
}

function digest(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const block = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = readSync(fd, block);
      if (!n) return hash.digest("hex");
      hash.update(block.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

export function assertLaunch(policy: PluginPolicy, spec: LaunchSpec, source?: object): void {
  const builtin = source && policy.builtin?.(source, spec);
  if (builtin && !policy.launchers) return;
  if (policy.mode === "online" && !policy.launchers) return;
  const denied = new PluginPolicyError("запуску MCP");
  if (!isAbsolute(spec.command) || !isAbsolute(spec.cwd) || !policy.launchers?.length) throw denied;
  const program = basename(spec.command)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, "");
  if (
    /^(npx|uvx|bunx|pnpm|yarn|npm|pnpx|pipx|uv|corepack|deno)$/.test(program) ||
    (program === "bun" &&
      spec.args.some((arg) => ["x", "bunx", "install", "add", "create"].includes(arg)))
  )
    throw denied;
  const rules = policy.launchers.filter(
    (rule) =>
      rule.command === spec.command &&
      rule.cwd === spec.cwd &&
      rule.args.length === spec.args.length &&
      rule.args.every((arg, i) => arg === spec.args[i]) &&
      Object.keys(spec.env ?? {}).every((key) => rule.env.includes(key)),
  );
  if (!rules.length) throw denied;
  try {
    if (
      realpathSync.native(spec.command) !== spec.command ||
      realpathSync.native(spec.cwd) !== spec.cwd ||
      !statSync(spec.command).isFile() ||
      !statSync(spec.cwd).isDirectory()
    )
      throw denied;
    const sha = digest(spec.command);
    if (rules.some((rule) => rule.sha256 === sha)) return;
  } catch {
    throw denied;
  }
  throw denied;
}

const modes = ["local", "intranet", "online"] as const;
export const pluginModeSchema = z.enum(modes);
const endpoint = z.url().refine((raw) => {
  const url = URL.parse(raw);
  return (
    !!url &&
    ["https:", "http:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
});
const path = z.string().refine(isAbsolute);
export const pluginPolicySchema = z.strictObject({
  mode: pluginModeSchema,
  targets: z
    .partialRecord(z.enum(["mcp", "oauth", "result", "catalog", "model"]), z.array(endpoint))
    .optional(),
  catalogDigests: z.record(z.string().min(1), z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  launchers: z
    .array(
      z.strictObject({
        command: path,
        cwd: path,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        args: z.array(z.string()),
        env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)),
      }),
    )
    .optional(),
});
