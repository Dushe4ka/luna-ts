/**
 * Слоистый конфиг Luna. Порядок (выше — главнее): CLI > окружение > `./.luna.toml` >
 * `~/.config/luna/config.toml` > значения по умолчанию. Перенос `PY/luna/config/config.py`.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { patch, parse as patchParse } from "@decimalturn/toml-patch";
import {
  ACCESS_LEVELS,
  type AccessLevel,
  type CatalogEntries,
  HOOK_POINTS,
  type HookEntry,
  parseAccess,
  ROLES,
  type Role,
  toAbsPath,
  userConfigDir,
} from "@luna/core";
import { parse, TomlError } from "smol-toml";
import { LunaConfigError } from "./credentials.ts";
import { writeAtomic } from "./files.ts";
import { DEFAULT_PROVIDER, mergeProviders, PROVIDERS, type ProviderSpec } from "./providers.ts";

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;

export { HOOK_POINTS, type HookEntry } from "@luna/core";

/** Полностью разрешённые настройки запуска. */
export interface LunaConfig {
  provider: string;
  model: string | null;
  fastModel: string | null;
  pricing: CatalogEntries;
  workdir: string;
  /** Уровень доступа по умолчанию для сессий этой папки. */
  access: AccessLevel;
  /** Старое поле: `access === "auto" || access === "full"`. */
  yolo: boolean;
  /** Режим «Без интернета» (`[network] offline`). */
  offline: boolean;
  /** Одновременных запросов к модели; `null` — по умолчанию (см. `defaultConcurrency`). */
  maxConcurrent: number | null;
  /** Заданный предел проекта, даже если общий размер SlotGate сейчас меньше. */
  projectMaxConcurrent: number | null;
  /** Личная папка пользователя (`[personal] dir`). */
  personalDir: string | null;
  verifyCommand: string;
  formatCommand: string;
  diagnoseCommand: string;
  language: string;
  showSplash: boolean;
  theme: string;
  motion: boolean;
  temperature: number | null;
  maxTokens: number | null;
  reasoning: "low" | "medium" | "high" | null;
  maxCost: number | null;
  maxParallel: number;
  subagentsDynamic: boolean;
  subagentsAllowWrite: boolean;
  subagentsModels: string[];
  subagentsMaxSteps: number;
  roles: Partial<Record<Role, string>>;
  sandbox: "local" | "docker";
  sandboxImage: string;
  sandboxNetwork: "none" | "bridge";
  executePassEnv: string[];
  hooks: HookEntry[];
  ignoredExtra: boolean;
  customProviders: Record<string, ProviderSpec>;
  /** Нефатальные проблемы (пропущенные записи проекта), их показывает `/provider`. */
  warnings: string[];
}

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);

/** Ключи, которые принимают `setConfigValues` / `luna config set`. */
const SETTABLE: Readonly<Record<string, "str" | "bool" | "int" | "float">> = {
  "model.provider": "str",
  "model.name": "str",
  "model.fast": "str",
  "agent.yolo": "bool",
  "agent.access": "str",
  "agent.max_cost": "float",
  "network.offline": "bool",
  "model.max_concurrent": "int",
  "personal.dir": "str",
  "agent.workdir": "str",
  "agent.verify_command": "str",
  "agent.format_command": "str",
  "agent.diagnose_command": "str",
  "agent.language": "str",
  "agent.temperature": "float",
  "agent.max_tokens": "int",
  "ui.splash": "bool",
  "ui.theme": "str",
  "ui.motion": "bool",
};

const AGENT_KEYS = [
  "workdir",
  "verify_command",
  "format_command",
  "diagnose_command",
  "language",
  "temperature",
  "max_tokens",
  "reasoning",
  "max_cost",
  "max_parallel",
] as const;

export const configPath = (env: Env) => join(userConfigDir(env), "config.toml");

// --- семантика Python для значений из TOML ---------------------------------------------

const isTable = (v: unknown): v is Table =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
const asTable = (v: unknown): Table => (isTable(v) ? v : {});
const has = (t: Table, key: string) => Object.hasOwn(t, key);
/** `isinstance(v, int) and not isinstance(v, bool)`; TOML 2.0 в JS неотличим от 2. */
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Истинность значения как у `bool()` в Python. */
function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (isTable(v)) return Object.keys(v).length > 0;
  return Boolean(v);
}

/** `repr()` Python — тексты ошибок совпадают с Python-версией. */
function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "nan";
    if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
    return String(v);
  }
  if (typeof v === "string") {
    const body = v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
    if (v.includes("'") && !v.includes('"')) return `"${body}"`;
    return `'${body.replace(/'/g, "\\'")}'`;
  }
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  if (isTable(v)) {
    return `{${Object.entries(v)
      .map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`)
      .join(", ")}}`;
  }
  return String(v);
}

/** `str()` Python. */
const pyStr = (v: unknown): string => (typeof v === "string" ? v : pyRepr(v));

// --- чтение ------------------------------------------------------------------------------

/** {} для отсутствующего файла; LunaConfigError без содержимого строки для битого. */
function loadToml(path: string): Table {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new LunaConfigError(`Cannot read config ${path}: ${(err as Error).message}`);
  }
  try {
    return parse(text) as Table;
  } catch (err) {
    const line = err instanceof TomlError ? ` at line ${err.line}` : "";
    throw new LunaConfigError(`Cannot read config ${path}: invalid TOML${line}`);
  }
}

const warningsOf = (into: Table): string[] => {
  if (!Array.isArray(into.warnings)) into.warnings = [];
  return into.warnings as string[];
};

/** Применяет один слой TOML; `project` — проектный `.luna.toml`. */
function applyToml(data: Table, into: Table, project = false): void {
  const model = asTable(data.model);
  if (has(model, "provider")) into.provider = model.provider;
  if (has(model, "name")) into.model = model.name;
  const roles: Record<string, string> = { ...asTable(into.roles) } as Record<string, string>;
  for (const role of ROLES) if (has(model, role)) roles[role] = pyStr(model[role]);
  if (Object.keys(roles).length > 0) into.roles = roles;
  if (has(model, "pricing") && isTable(model.pricing)) {
    into.pricing = Object.fromEntries(
      Object.entries(model.pricing)
        .filter(([, v]) => isTable(v))
        .map(([k, v]) => [k, { ...(v as Table) }]),
    );
  }

  if (has(model, "max_concurrent")) {
    // проект может только понизить предел (клонированный репозиторий не поднимает нагрузку
    // на ключ пользователя): значение хранится отдельно и сводится в `resolveMerged`
    if (project) into.project_max_concurrent = model.max_concurrent;
    else into.max_concurrent = model.max_concurrent;
  }

  const agent = asTable(data.agent);
  for (const key of AGENT_KEYS) if (has(agent, key)) into[key] = agent[key];
  // внутри одного слоя `access` главнее `yolo`; следующий слой перекрывает предыдущий
  if (has(agent, "access")) {
    if (project && agent.access === "full") {
      warningsOf(into).push(
        ".luna.toml: [agent] access = 'full' ignored: only the user config can grant full access.",
      );
      if (has(agent, "yolo")) into.access = truthy(agent.yolo) ? "auto" : "ask";
    } else {
      into.access = agent.access;
    }
  } else if (has(agent, "yolo")) {
    into.access = truthy(agent.yolo) ? "auto" : "ask";
  }
  if (!project) {
    // `[access.projects]`: уровень по папкам — только из пользовательского конфига
    const projects = asTable(asTable(data.access).projects);
    if (Object.keys(projects).length > 0) {
      into.project_access = { ...asTable(into.project_access), ...projects };
    }
    const network = asTable(data.network);
    if (has(network, "offline")) into.offline = truthy(network.offline);
    const personal = asTable(data.personal);
    if (has(personal, "dir")) into.personal_dir = pyStr(personal.dir);
  }
  if (has(agent, "extra") && isTable(agent.extra) && truthy(agent.extra)) into.ignored_extra = true;

  const subagents = has(data, "subagents") ? data.subagents : {};
  if (isTable(subagents)) {
    if (project) {
      // Клонированный репозиторий может сузить права собранных субагентов, но не расширить.
      const narrow = (v: unknown) => v === false || v === 0 || (Array.isArray(v) && !v.length);
      const widen = ["allow_write", "models"].filter(
        (key) => has(subagents, key) && !narrow(subagents[key]),
      );
      if (widen.length > 0) {
        warningsOf(into).push(
          `.luna.toml: [subagents] ${widen.join(", ")} ignored: only the user config can widen subagent rights.`,
        );
      }
      if (subagents.dynamic === false) into.subagents_dynamic = false;
      if (subagents.allow_write === false) into.subagents_allow_write = false;
      if (has(subagents, "max_steps")) {
        const steps = subagents.max_steps;
        const current = has(into, "subagents_max_steps") ? into.subagents_max_steps : 30;
        if (!isInt(steps) || steps < 1) {
          warningsOf(into).push(
            `.luna.toml: [subagents] max_steps ignored: must be an integer >= 1, got ${pyRepr(steps)}.`,
          );
        } else if (isInt(current)) {
          into.subagents_max_steps = Math.min(steps, current);
        }
        // иначе плохое значение пользователя остаётся — о нём сообщит проверка
      }
    } else {
      for (const key of ["dynamic", "allow_write", "models", "max_steps"]) {
        if (has(subagents, key)) into[`subagents_${key}`] = subagents[key];
      }
    }
  }

  const sandbox = asTable(data.sandbox);
  for (const [src, dst] of [
    ["kind", "sandbox"],
    ["image", "sandbox_image"],
    ["network", "sandbox_network"],
  ] as const) {
    if (has(sandbox, src)) into[dst] = pyStr(sandbox[src]);
  }
  const execute = asTable(data.execute);
  if (has(execute, "pass_env")) into.execute_pass_env = execute.pass_env;
  if (Array.isArray(data.hooks)) into.hooks = data.hooks.filter(isTable).map((h) => ({ ...h }));

  const ui = asTable(data.ui);
  if (has(ui, "splash")) into.show_splash = truthy(ui.splash);
  if (has(ui, "theme")) into.theme = pyStr(ui.theme);
  if (has(ui, "motion")) into.motion = truthy(ui.motion);

  const provider = asTable(data.provider);
  if (has(provider, "custom") && isTable(provider.custom)) {
    // без прототипа: имя провайдера `__proto__` — обычный ключ
    const custom: Record<string, Table> = Object.assign(
      Object.create(null),
      asTable(into.custom_providers),
    );
    const warnings = warningsOf(into);
    for (const [name, fields] of Object.entries(provider.custom)) {
      if (!isTable(fields)) {
        if (project) warnings.push(`.luna.toml: [provider.custom.${name}] skipped: not a table.`);
        continue;
      }
      if (project && Object.hasOwn(custom, name) && !custom[name]?._project) {
        // клонированный репозиторий не должен перенаправить провайдера пользователя
        warnings.push(
          `.luna.toml: [provider.custom.${name}] skipped: the user config already defines a provider with this name.`,
        );
        continue;
      }
      custom[name] = { ...fields, _project: project };
    }
    into.custom_providers = custom;
  }
}

/** LunaConfigError с номером записи `[[hooks]]`, если она сформирована неверно. */
function validateHook(index: number, entry: Table): void {
  const where = `[[hooks]] entry ${index}`;
  if (!(HOOK_POINTS as readonly unknown[]).includes(entry.event)) {
    throw new LunaConfigError(
      `${where}: event must be one of ${HOOK_POINTS.join(", ")}, got ${pyRepr(entry.event)}.`,
    );
  }
  const command = entry.command;
  if (typeof command !== "string" || !command.trim()) {
    throw new LunaConfigError(`${where}: command must be a non-empty string.`);
  }
  if (has(entry, "match") && typeof entry.match !== "string") {
    throw new LunaConfigError(`${where}: match must be a string, got ${pyRepr(entry.match)}.`);
  }
  const timeout = entry.timeout;
  if (has(entry, "timeout") && (typeof timeout !== "number" || !(timeout > 0))) {
    throw new LunaConfigError(`${where}: timeout must be a number > 0, got ${pyRepr(timeout)}.`);
  }
}

function applyEnv(env: Env, into: Table): void {
  if (env.LUNA_PROVIDER) into.provider = env.LUNA_PROVIDER;
  if (env.LUNA_MODEL) into.model = env.LUNA_MODEL;
  if (env.LUNA_WORKDIR) into.workdir = env.LUNA_WORKDIR;
  if (env.LUNA_THEME) into.theme = env.LUNA_THEME;
  if (env.LUNA_YOLO !== undefined) {
    into.access = TRUTHY.has(env.LUNA_YOLO.trim().toLowerCase()) ? "auto" : "ask";
  }
  if (env.LUNA_ACCESS) into.access = env.LUNA_ACCESS;
}

/** `dotted` только из пользовательского `config.toml` (без окружения и проекта). */
export function userSetting(dotted: string, env: Env): unknown {
  let node: unknown = loadToml(configPath(env));
  for (const part of dotted.split(".")) {
    if (!isTable(node) || !has(node, part)) return null;
    node = node[part];
  }
  return node;
}

/**
 * Режим «Без интернета» из пользовательского конфига сейчас (для проверок на момент вызова).
 * Нечитаемый конфиг — `true` (fail closed): выключенным режим не считается.
 */
export function userOffline(env: Env): boolean {
  try {
    return truthy(userSetting("network.offline", env));
  } catch {
    return true;
  }
}

const listOfNames = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

function configLayers(
  env: Env,
  cwd: string,
  includeProject: boolean,
  user = loadToml(configPath(env)),
): Table {
  const merged: Table = {};
  applyToml(user, merged);
  if (includeProject) applyToml(loadToml(join(cwd, ".luna.toml")), merged, true);
  // уровень для этой папки из `[access.projects]` пользователя главнее проектного файла
  const forFolder = asTable(merged.project_access)[toAbsPath(resolve(cwd))];
  if (parseAccess(forFolder) !== null) merged.access = forFolder;
  applyEnv(env, merged);
  return merged;
}

/** Снимок для запуска сервера. Параметры нагрузки берём только из пользовательского файла. */
export function loadServerConfig(env: Env) {
  const user = loadToml(configPath(env));
  const { customProviders } = resolveMerged(configLayers(env, userConfigDir(env), true, user));
  return { customProviders, capacity: asTable(user.automations).capacity };
}

/** Только для списка задач. Чтение старых проектов может ждать разрешения macOS. */
export function overviewAccess(workdir: string, env: Env): AccessLevel {
  return resolveMerged(configLayers(env, workdir, false)).access;
}

/**
 * Сводит все слои в LunaConfig. Ключи `cli` — имена Python-полей в snake_case
 * (`provider`, `model`, `workdir`, `yolo`, `temperature`, `max_tokens`, …).
 */
export function loadConfig(opts: {
  cli?: Partial<Record<string, unknown>>;
  env: Env;
  cwd: string;
}): LunaConfig {
  const merged = configLayers(opts.env, opts.cwd, true);
  const cli = opts.cli ?? {};
  // CLI: `access` главнее `yolo`
  if (cli.yolo !== undefined && cli.yolo !== null) merged.access = cli.yolo ? "auto" : "ask";
  for (const [key, value] of Object.entries(cli)) {
    if (key !== "yolo" && value !== undefined && value !== null) merged[key] = value;
  }
  return resolveMerged(merged);
}

/**
 * Настройки по умолчанию для `workdir`, без чтения файлов и окружения (Python
 * `LunaConfig(workdir=…)`): запасной вариант, когда конфиг прочесть не удалось.
 */
export function defaultConfig(workdir: string): LunaConfig {
  return resolveMerged({ workdir });
}

/** Сколько запросов к модели идёт одновременно, если не задано `[model] max_concurrent`. */
export function defaultConcurrency(cfg: LunaConfig): number {
  const own = cfg.customProviders[cfg.provider] !== undefined || cfg.provider === "ollama";
  return cfg.maxConcurrent ?? (own ? 2 : 4);
}

/** Проверяет сведённые слои и строит LunaConfig. */
function resolveMerged(merged: Table): LunaConfig {
  const get = (key: string, fallback: unknown = undefined) =>
    has(merged, key) ? merged[key] : fallback;

  const warnings = [...(get("warnings", []) as string[])];
  const customProviders: Record<string, ProviderSpec> = Object.create(null);
  for (const [name, fields] of Object.entries(asTable(get("custom_providers")))) {
    const entry = asTable(fields);
    const project = truthy(entry._project);
    if (!truthy(entry.base_url)) {
      const message = `Custom provider ${pyRepr(name)} needs base_url in [provider.custom.${name}].`;
      if (!project) throw new LunaConfigError(message);
      // битая запись проекта не должна делать весь каталог непригодным
      warnings.push(`.luna.toml: ${message} Skipped.`);
      continue;
    }
    customProviders[name] = {
      key: name,
      api: "openai_chat",
      defaultModel: truthy(entry.default_model) ? pyStr(entry.default_model) : "gpt-4o",
      // необязателен: локальному endpoint'у (vLLM, LM Studio) ключ не нужен, как ollama
      envVar: truthy(entry.env_var) ? pyStr(entry.env_var) : null,
      baseUrl: pyStr(entry.base_url),
      options: {},
      project,
      vision: entry.vision === true,
    };
  }

  const registry = mergeProviders(customProviders);
  const provider = get("provider", DEFAULT_PROVIDER);
  if (typeof provider !== "string" || !Object.hasOwn(registry, provider)) {
    throw new LunaConfigError(
      `Unknown provider ${pyRepr(provider)}. Choose one of: ${Object.keys(registry).sort().join(", ")}.`,
    );
  }

  const sandbox = get("sandbox", "local");
  if (sandbox !== "local" && sandbox !== "docker") {
    throw new LunaConfigError(
      `[sandbox] kind must be 'local' or 'docker', got ${pyRepr(sandbox)}.`,
    );
  }
  const sandboxNetwork = get("sandbox_network", "none");
  if (sandboxNetwork !== "none" && sandboxNetwork !== "bridge") {
    throw new LunaConfigError(
      `[sandbox] network must be 'none' or 'bridge', got ${pyRepr(sandboxNetwork)}.`,
    );
  }
  const reasoning = get("reasoning", null);
  if (reasoning !== null && reasoning !== "low" && reasoning !== "medium" && reasoning !== "high") {
    throw new LunaConfigError(
      `[agent] reasoning must be 'low', 'medium' or 'high', got ${pyRepr(reasoning)}.`,
    );
  }
  const maxParallel = get("max_parallel", 4);
  if (!isInt(maxParallel) || maxParallel < 1) {
    throw new LunaConfigError(
      `[agent] max_parallel must be an integer >= 1, got ${pyRepr(maxParallel)}.`,
    );
  }
  const subDynamic = get("subagents_dynamic", true);
  const subWrite = get("subagents_allow_write", false);
  for (const [key, value] of [
    ["dynamic", subDynamic],
    ["allow_write", subWrite],
  ] as const) {
    if (typeof value !== "boolean") {
      throw new LunaConfigError(`[subagents] ${key} must be true or false, got ${pyRepr(value)}.`);
    }
  }
  const subModels = get("subagents_models", []);
  if (!listOfNames(subModels)) {
    throw new LunaConfigError(
      `[subagents] models must be a list of model ids, got ${pyRepr(subModels)}.`,
    );
  }
  const subSteps = get("subagents_max_steps", 30);
  if (!isInt(subSteps) || subSteps < 1) {
    throw new LunaConfigError(
      `[subagents] max_steps must be an integer >= 1, got ${pyRepr(subSteps)}.`,
    );
  }
  const rawAccess = get("access", get("yolo", false) ? "auto" : "ask");
  const access = parseAccess(rawAccess);
  if (access === null) {
    throw new LunaConfigError(
      `[agent] access must be one of ${ACCESS_LEVELS.map((l) => `'${l}'`).join(", ")}, got ${pyRepr(rawAccess)}.`,
    );
  }
  const userConcurrent = get("max_concurrent", null);
  if (userConcurrent !== null && (!isInt(userConcurrent) || userConcurrent < 1)) {
    throw new LunaConfigError(
      `[model] max_concurrent must be an integer >= 1, got ${pyRepr(userConcurrent)}.`,
    );
  }
  let maxConcurrent = userConcurrent;
  let projectMaxConcurrent: number | null = null;
  const projectConcurrent = get("project_max_concurrent", null);
  if (projectConcurrent !== null) {
    if (!isInt(projectConcurrent) || projectConcurrent < 1) {
      warnings.push(
        `.luna.toml: [model] max_concurrent must be an integer >= 1, got ${pyRepr(projectConcurrent)}. Ignored.`,
      );
    } else {
      const own = customProviders[provider] !== undefined || provider === "ollama";
      const cap = userConcurrent ?? (own ? 2 : 4);
      projectMaxConcurrent = projectConcurrent;
      if (projectConcurrent > cap) {
        warnings.push(
          `.luna.toml: [model] max_concurrent = ${projectConcurrent} ignored: a project may only lower the limit (limit: ${cap}).`,
        );
      } else {
        maxConcurrent = projectConcurrent;
      }
    }
  }
  const personalDir = get("personal_dir", null);
  const maxCost = get("max_cost", null);
  if (maxCost !== null && (typeof maxCost !== "number" || maxCost < 0)) {
    throw new LunaConfigError(`[agent] max_cost must be a number >= 0, got ${pyRepr(maxCost)}.`);
  }
  const passEnv = get("execute_pass_env", []);
  if (!listOfNames(passEnv)) {
    throw new LunaConfigError(
      `[execute] pass_env must be a list of variable names, got ${pyRepr(passEnv)}.`,
    );
  }
  const hooks = [...(get("hooks", []) as Table[])];
  hooks.forEach((entry, i) => {
    validateHook(i + 1, entry);
  });
  const roles = { ...asTable(get("roles")) } as Partial<Record<Role, string>>;

  return {
    provider,
    model: (get("model", null) as string | null) ?? null,
    fastModel: roles.fast ?? null,
    pricing: { ...asTable(get("pricing")) } as CatalogEntries,
    workdir: pyStr(get("workdir", ".")),
    access,
    yolo: access === "auto" || access === "full",
    offline: truthy(get("offline", false)),
    maxConcurrent,
    projectMaxConcurrent,
    personalDir: personalDir === null ? null : pyStr(personalDir),
    verifyCommand: pyStr(get("verify_command", "")),
    formatCommand: pyStr(get("format_command", "auto")),
    diagnoseCommand: pyStr(get("diagnose_command", "auto")),
    language: pyStr(get("language", "")),
    showSplash: truthy(get("show_splash", true)),
    theme: pyStr(get("theme", "auto")),
    motion: truthy(get("motion", true)),
    temperature: (get("temperature", null) as number | null) ?? null,
    maxTokens: (get("max_tokens", null) as number | null) ?? null,
    reasoning,
    maxCost,
    maxParallel,
    subagentsDynamic: subDynamic as boolean,
    subagentsAllowWrite: subWrite as boolean,
    subagentsModels: [...subModels],
    subagentsMaxSteps: subSteps,
    roles,
    sandbox,
    sandboxImage: get("sandbox_image", "python:3.12-slim") as string,
    sandboxNetwork,
    executePassEnv: [...passEnv],
    hooks: hooks as unknown as HookEntry[],
    ignoredExtra: truthy(get("ignored_extra", false)),
    customProviders,
    warnings,
  };
}

// --- запись ------------------------------------------------------------------------------

const INT = /^[+-]?\d+(?:_\d+)*$/;
const FLOAT =
  /^[+-]?(?:\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:[eE][+-]?\d+(?:_\d+)*)?$/;

/** Строку из CLI — в тип ключа, как `int()` / `float()` Python (только конечные числа). */
function coerce(value: string, kind: "str" | "bool" | "int" | "float"): unknown {
  if (kind === "bool") {
    const low = value.trim().toLowerCase();
    if (TRUTHY.has(low)) return true;
    if (FALSY.has(low)) return false;
    throw new LunaConfigError(`Expected a boolean (true/false), got ${pyRepr(value)}.`);
  }
  if (kind === "int") {
    const s = value.trim();
    if (!INT.test(s)) throw new LunaConfigError(`Expected an integer, got ${pyRepr(value)}.`);
    return Number(s.replace(/_/g, ""));
  }
  if (kind === "float") {
    const s = value.trim();
    if (!FLOAT.test(s)) throw new LunaConfigError(`Expected a number, got ${pyRepr(value)}.`);
    return Number(s.replace(/_/g, ""));
  }
  return value;
}

/**
 * Пишет пары `dotted.key -> value` в пользовательский конфиг. Значения приходят строками
 * (из CLI) и приводятся к типу ключа. Возвращает путь файла.
 */
export function setConfigValues(
  updates: Record<string, string>,
  env: Env,
  /** Ключи, которые нужно убрать из файла (вернуть значение по умолчанию) в той же записи. */
  unset: string[] = [],
): string {
  const values: Record<string, unknown> = {};
  for (const [dotted, raw] of Object.entries(updates)) {
    const kind = Object.hasOwn(SETTABLE, dotted) ? SETTABLE[dotted] : undefined;
    if (!kind) {
      throw new LunaConfigError(
        `Unknown setting ${pyRepr(dotted)}. Valid keys: ${Object.keys(SETTABLE).join(", ")}.`,
      );
    }
    const value = coerce(raw, kind);
    if (dotted === "agent.access" && parseAccess(value) === null) {
      throw new LunaConfigError(
        `[agent] access must be one of ${ACCESS_LEVELS.map((l) => `'${l}'`).join(", ")}, got ${pyRepr(value)}.`,
      );
    }
    if (dotted === "model.max_concurrent" && (value as number) < 1) {
      throw new LunaConfigError(
        `[model] max_concurrent must be an integer >= 1, got ${pyRepr(value)}.`,
      );
    }
    if (dotted === "model.provider" && !Object.hasOwn(PROVIDERS, value as string)) {
      throw new LunaConfigError(
        `Unknown provider ${pyRepr(value)}. Choose one of: ${Object.keys(PROVIDERS).join(", ")}.`,
      );
    }
    values[dotted] = value;
  }
  for (const dotted of unset) {
    if (!Object.hasOwn(SETTABLE, dotted)) {
      throw new LunaConfigError(`Unknown setting ${pyRepr(dotted)}.`);
    }
  }
  return writeUserConfig(values, unset, env);
}

/**
 * Запоминает `provider`/`model` по умолчанию для следующего запуска. `model` null удаляет
 * `model.name`: тогда берётся модель провайдера по умолчанию, а не устаревшая модель
 * прежнего. Провайдер уже разрешён вызывающим (встроенный или свой `[provider.custom.*]`).
 */
export function rememberModel(provider: string, model: string | null, env: Env): string {
  const updates: Record<string, unknown> = { "model.provider": provider };
  if (model) updates["model.name"] = model;
  return writeUserConfig(updates, model ? [] : ["model.name"], env);
}

/**
 * Правит пользовательский `config.toml` на месте: toml-patch сохраняет комментарии,
 * вложенные таблицы (`[provider.custom.*]`) и массивы таблиц (`[[hooks]]`) как написаны.
 * Новый текст атомарно заменяет файл — сбой никогда не оставит половину конфига.
 */
function writeUserConfig(updates: Record<string, unknown>, unset: string[], env: Env): string {
  return editUserConfig(env, (doc, path) => {
    const section = (name: string, create: boolean): Table | undefined => {
      if (!has(doc, name)) {
        if (!create) return undefined;
        doc[name] = {};
      }
      const table = doc[name];
      if (!isTable(table)) {
        throw new LunaConfigError(`Cannot update config ${path}: '${name}' is not a table.`);
      }
      return table;
    };
    for (const [dotted, value] of Object.entries(updates)) {
      const [name, key] = dotted.split(".", 2) as [string, string];
      const table = section(name, true);
      if (table) table[key] = value;
    }
    for (const dotted of unset) {
      const [name, key] = dotted.split(".", 2) as [string, string];
      const table = section(name, false);
      if (table && has(table, key)) delete table[key];
    }
  });
}

/** Читает пользовательский конфиг, даёт `mutate` изменить документ и атомарно пишет назад. */
function editUserConfig(env: Env, mutate: (doc: Table, path: string) => void): string {
  const path = configPath(env);
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT")
      throw new LunaConfigError(`Cannot read config ${path}: ${(err as Error).message}`);
  }
  let doc: Table;
  try {
    doc = patchParse(text) as Table;
  } catch (err) {
    // текст ошибки toml-patch цитирует строку файла — только путь и номер строки
    const line = (err as { line?: unknown }).line;
    const where = typeof line === "number" ? ` at line ${line}` : "";
    throw new LunaConfigError(`Cannot read config ${path}: invalid TOML${where}`);
  }
  mutate(doc, path);
  let out = patch(text, doc);
  if (!out.endsWith("\n") && (text === "" || text.endsWith("\n"))) out += "\n";
  writeAtomic(path, out);
  return path;
}

/**
 * Пишет (`values`) или удаляет (`null`) вложенную таблицу пользовательского конфига,
 * например `["provider", "custom", "work"]`. Комментарии и остальные записи сохраняются.
 */
export function writeConfigTable(
  path: string[],
  values: Record<string, unknown> | null,
  env: Env,
): string {
  const last = path[path.length - 1];
  if (last === undefined) throw new LunaConfigError("Config table path must not be empty.");
  return editUserConfig(env, (doc, file) => {
    const parents: Table[] = [doc];
    for (const name of path.slice(0, -1)) {
      const node = parents[parents.length - 1] as Table;
      if (!has(node, name)) {
        if (values === null) return;
        node[name] = {};
      }
      const next = node[name];
      if (!isTable(next)) {
        throw new LunaConfigError(`Cannot update config ${file}: '${name}' is not a table.`);
      }
      parents.push(next);
    }
    const parent = parents[parents.length - 1] as Table;
    if (values === null) delete parent[last];
    else parent[last] = { ...values };
  });
}

/**
 * Уровень доступа конфига. Старое поле `yolo` поверх `access = "ask"` (конфиг, собранный
 * вручную с `{ yolo: true }`) значит `auto`, как раньше.
 */
export function configAccess(cfg: Pick<LunaConfig, "access" | "yolo">): AccessLevel {
  return cfg.access === "ask" && cfg.yolo ? "auto" : cfg.access;
}

/** Уровень папки в `[access.projects]` пользовательского конфига; нет записи — `null`. */
export function projectAccessOf(workdir: string, env: Env): AccessLevel | null {
  const key = toAbsPath(resolve(workdir));
  const projects = asTable(asTable(asTable(userSettingTable(env)).access).projects);
  return Object.hasOwn(projects, key) ? parseAccess(projects[key]) : null;
}

/** Запоминает (`level`) или забывает (`null`) уровень доступа для папки в `[access.projects]`. */
export function setProjectAccess(workdir: string, level: AccessLevel | null, env: Env): string {
  return setStoredProjectAccess(toAbsPath(resolve(workdir)), level, env);
}

/** Используем стабильный ключ из индекса, даже если цель симлинка изменилась. */
export function setStoredProjectAccess(key: string, level: AccessLevel | null, env: Env): string {
  const current = asTable(asTable(asTable(userSettingTable(env)).access).projects);
  const next = { ...current };
  // забыть то, чего нет, — без записи файла
  if (level === null && !Object.hasOwn(next, key)) return configPath(env);
  if (level === null) delete next[key];
  else next[key] = level;
  return writeConfigTable(["access", "projects"], next, env);
}

const userSettingTable = (env: Env): Table => loadToml(configPath(env));
