/** Решение владельца хранится в самом профиле и переживает замену бинарника. */
import { lstatSync, rmSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { LunaError, readTextBounded, userConfigDir, userStateDir } from "@luna/core";
import { automationsEnabled } from "../config/automation.ts";
import { writePrivate } from "../config/files.ts";
import { piEdition } from "../extensions/pi-pack.ts";
import { dbPath } from "../store.ts";
import { VERSION } from "../version.ts";

export type Env = Record<string, string | undefined>;
export type Platform = "linux" | "darwin" | "win32";
export interface Registration {
  mode: "enabled" | "stopped";
  platform: Platform;
  executable: string;
  fingerprint: number;
  version: string;
  edition: string;
  env: Env;
}

export type ServiceState = Registration | { mode: "disabled" } | null;

export class ServiceError extends LunaError {}

const INVALID = "Повреждены настройки службы Luna. Проверьте service-state.json в профиле.";
const pathOf = (directory: string) => join(directory, "service-state.json");
const policyKeys = ["LUNA_PLUGIN_MODE", "LUNA_PLUGIN_POLICY_FILE"] as const;

function localPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !/^[\\/]{2}|[\r\n\0]/.test(value);
}

/** Записываем только пути и ограничения запуска, без ключей, прокси и проектных настроек. */
export function serviceEnvironment(env: Env, platform: Platform, executable: string): Env {
  const home = platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME;
  const fields: Env = {
    HOME: home,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: env.XDG_STATE_HOME,
    LUNA_DB: dbPath(env),
    LUNA_PERSONAL_DIR: env.LUNA_PERSONAL_DIR,
    LUNA_LEGACY_PERSONAL_DIR: env.LUNA_LEGACY_PERSONAL_DIR,
    LUNA_PLUGIN_POLICY_FILE: env.LUNA_PLUGIN_POLICY_FILE,
  };
  if (platform === "win32") {
    fields.USERPROFILE = home;
    fields.APPDATA = env.APPDATA;
    fields.LOCALAPPDATA = env.LOCALAPPDATA;
  }
  if (
    !home ||
    !localPath(executable) ||
    Object.values(fields).some((value) => value !== undefined && !localPath(value))
  ) {
    throw new ServiceError("Для службы нужны абсолютные локальные пути к Luna, HOME и профилю.");
  }
  const mode = env.LUNA_PLUGIN_MODE;
  if (mode !== undefined && !["local", "intranet", "online"].includes(mode)) {
    throw new ServiceError("Проверьте ограничение LUNA_PLUGIN_MODE.");
  }
  fields.LUNA_PLUGIN_MODE = mode;
  // Сохраняем только ограничение. Не копируем произвольную строку из окружения.
  fields.LUNA_AUTOMATIONS_V1 = automationsEnabled(env) ? undefined : "0";
  const defaults = platform === "win32" ? [] : ["/usr/local/bin", "/usr/bin", "/bin"];
  const paths = (env.PATH ?? env.Path ?? "").split(delimiter).filter(localPath);
  fields.PATH = [...new Set([dirname(executable), ...paths, ...defaults])].join(delimiter);
  return fields;
}

export function readService(env: Env, directory = userConfigDir(env)): ServiceState {
  const path = pathOf(directory);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw new Error();
    const value = JSON.parse(readTextBounded(path, 65536));
    if (value.mode === "disabled") return { mode: "disabled" };
    if (
      (value.mode !== "enabled" && value.mode !== "stopped") ||
      !["linux", "darwin", "win32"].includes(value.platform) ||
      !Number.isFinite(value.fingerprint) ||
      typeof value.version !== "string" ||
      typeof value.edition !== "string" ||
      typeof value.env?.PATH !== "string" ||
      !localPath(value.env.LUNA_DB)
    )
      throw new Error();
    // Не переносим из файла неизвестные поля в окружение процесса.
    const saved = serviceEnvironment(value.env, value.platform, value.executable);
    if (resolve(userConfigDir(saved)) !== resolve(directory)) throw new Error();
    return { ...value, env: saved };
  } catch {
    throw new ServiceError(INVALID);
  }
}

export function writeService(env: Env, state: ServiceState): void {
  const path = pathOf(userConfigDir(env));
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new ServiceError(INVALID);
  if (state === null) rmSync(path, { force: true });
  else writePrivate(path, JSON.stringify(state));
}

export function managed(state: ServiceState): state is Registration {
  return state !== null && state.mode !== "disabled";
}

export function sameProfile(entry: Registration, env: Env): boolean {
  return (
    entry.edition === piEdition() &&
    (env.LUNA_AUTOMATIONS_V1 === undefined ||
      automationsEnabled(env) === automationsEnabled(entry.env)) &&
    entry.env.LUNA_DB === dbPath(env) &&
    (!env.LUNA_PERSONAL_DIR || entry.env.LUNA_PERSONAL_DIR === env.LUNA_PERSONAL_DIR) &&
    userStateDir(entry.env) === userStateDir(env) &&
    policyKeys.every((key) => !env[key] || env[key] === entry.env[key])
  );
}

export function compatible(entry: Registration, fingerprint: number | undefined): boolean {
  return entry.version === VERSION && entry.fingerprint === fingerprint;
}

/** Планировщик Windows не задаёт Environment. Восстанавливаем тот же профиль до открытия БД. */
export function serviceLaunch(env: Env, directory: string): boolean {
  if (!localPath(directory)) throw new ServiceError(INVALID);
  const entry = readService(env, directory);
  if (!managed(entry) || entry.mode !== "enabled") return false;
  if (
    entry.platform !== process.platform ||
    entry.executable !== process.execPath ||
    entry.edition !== piEdition() ||
    (!automationsEnabled(env) && automationsEnabled(entry.env)) ||
    policyKeys.some((key) => env[key] && env[key] !== entry.env[key])
  ) {
    throw new ServiceError(
      "Изменились путь к Luna, редакция или политика запуска. Повторите luna service install.",
    );
  }
  for (const [key, value] of Object.entries(entry.env)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  if (resolve(userConfigDir(env)) !== resolve(directory)) throw new ServiceError(INVALID);
  return true;
}
