import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import {
  assertTarget,
  type McpServerSpec,
  type PluginPolicy,
  PluginPolicyError,
  pluginModeSchema,
  pluginPolicySchema,
  readTextBounded,
} from "@luna/core";

import {
  closedEdition,
  piEdition,
  piOrigin,
  piPack,
  piSpec,
  type Service,
} from "../extensions/pi-pack.ts";

export type { PluginPolicy } from "@luna/core";
export interface PolicyContext {
  /** Только окружение запуска Luna, до слияния с проектом и spec.env. */
  env: Readonly<Record<string, string | undefined>>;
  offline: boolean;
  /** Только штатный пакет рядом с бинарником (в тестах — локальная фикстура). */
  pack?: typeof piPack;
}

// Тот же объект окружения передаётся сборщику агента, проверке модели и каналам.
// Ограничение действует до конца жизни сервера, в том числе после правки файла политики.
const localOnlyHosts = new WeakSet<PolicyContext["env"]>();
export function restrictToLocalOnly(env: PolicyContext["env"]): void {
  localOnlyHosts.add(env);
}

/** Без административных правил доверяем только явно введённым в настройках подключениям. */
export function allowsConfiguredServers(env: PolicyContext["env"], root = piPack?.root) {
  return (
    !localOnlyHosts.has(env) &&
    env.LUNA_PLUGIN_POLICY_FILE === undefined &&
    env.LUNA_PLUGIN_MODE === undefined &&
    piEdition(root) === "closed"
  );
}

// Исключение для встроенного сервиса связано с объектом из формы или защищённого профиля.
// Спецификация из mcp.json или окружения его не наследует даже при том же имени и URL.
const configuredServices = new WeakSet<object>();
export function configuredServiceSpec(
  root: string,
  service: Service,
  fields: Record<string, string | undefined>,
) {
  const spec = piSpec(root, service.name, {}, fields, service);
  configuredServices.add(spec);
  return spec;
}

/** Потолок поставки и абсолютный путь к политике задаёт доверенный запускатель. */
export function resolvePluginPolicy({ env, offline, pack = piPack }: PolicyContext): PluginPolicy {
  const closed = closedEdition(pack?.root);
  const policy = resolveLimits(env, offline || localOnlyHosts.has(env), closed);
  if (pack) {
    policy.builtin = (source, spec) => {
      const name = piOrigin(source);
      if (!name) {
        // Разрешение на штатный Python не должно превращаться в доступ из mcp.json.
        if (
          (policy.mode !== "online" || policy.launchers || policy.targets) &&
          spec.command === join(pack.root, "python", "python.exe")
        )
          throw new PluginPolicyError("запуску встроенного MCP");
        return false;
      }
      const original = source as McpServerSpec;
      const denied = new PluginPolicyError("запуску встроенного MCP");
      if (
        spec.cwd !== pack.root ||
        spec.command !== join(pack.root, "python", "python.exe") ||
        original.command !== spec.command ||
        original.cwd !== spec.cwd ||
        JSON.stringify(original.args) !== JSON.stringify(spec.args) ||
        JSON.stringify(original.env) !== JSON.stringify(spec.env ?? {})
      )
        throw denied;
      const paths = [pack.root, spec.command];
      if (name === pack.service?.name) {
        const script = join(pack.root, `${name}-mcp`, "server.py");
        if (spec.args.at(-1) !== script) throw denied;
        paths.push(script);
        const url = spec.env?.[`${pack.service.prefix}BASE_URL`];
        if (!url || !configuredServices.has(source) || !allowsConfiguredServers(env, pack.root))
          assertTarget(policy, "mcp", url ?? pack.service.url);
      } else if (name === "ida") {
        const dir = spec.env?.IDADIR;
        if (dir) paths.push(dir, join(dir, "ida.exe"), join(dir, "idalib.dll"));
      } else if (name === "wireshark") {
        for (const [key, path] of Object.entries(spec.env ?? {})) {
          const tool = /^WIRESHARK_MCP_([A-Z0-9]+)_PATH$/.exec(key)?.[1];
          if (!tool) continue;
          if (basename(path).toLowerCase() !== `${tool.toLowerCase()}.exe`) throw denied;
          paths.push(path);
        }
      } else throw denied;
      try {
        if (
          paths.some(
            (path) =>
              !isAbsolute(path) || /^[\\/]{2}/.test(path) || realpathSync.native(path) !== path,
          ) ||
          !statSync(spec.command).isFile()
        )
          throw denied;
      } catch {
        throw denied;
      }
      return true;
    };
  }
  return policy;
}

function resolveLimits(env: PolicyContext["env"], offline: boolean, closed: boolean): PluginPolicy {
  try {
    const mode = pluginModeSchema.parse(env.LUNA_PLUGIN_MODE ?? "online");
    const ceiling = closed && mode === "online" ? "intranet" : mode;
    const file = env.LUNA_PLUGIN_POLICY_FILE;
    if (file === undefined) return { mode: offline || ceiling !== "online" ? "local" : "online" };
    if (!isAbsolute(file)) return { mode: "local" };
    const admin = pluginPolicySchema.parse(JSON.parse(readTextBounded(file, 256 * 1024)));
    const effective =
      offline || ceiling === "local"
        ? "local"
        : ceiling === "intranet" && admin.mode === "online"
          ? "intranet"
          : admin.mode;
    return {
      mode: effective,
      ...(admin.catalogDigests ? { catalogDigests: admin.catalogDigests } : {}),
      ...(admin.targets ? { targets: admin.targets } : {}),
      ...(admin.launchers ? { launchers: admin.launchers } : {}),
    };
  } catch {
    return { mode: "local" };
  }
}

/** Обычный пользовательский offline исторически не запрещает сохранённую внутреннюю модель. */
export function hasModelPolicy(env: PolicyContext["env"]): boolean {
  return (
    localOnlyHosts.has(env) ||
    env.LUNA_PLUGIN_POLICY_FILE !== undefined ||
    (env.LUNA_PLUGIN_MODE !== undefined && env.LUNA_PLUGIN_MODE !== "online") ||
    closedEdition(piPack?.root)
  );
}
