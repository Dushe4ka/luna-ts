/**
 * Профили субагентов (порт `luna_core.subagents`: `SubagentSpec`, `BUILTIN_SUBAGENTS`,
 * `load_subagents`, `child_prompt`, `SubagentResult.render`).
 *
 * Отличия от Python (Решения задачи 2 фазы 6b):
 * - `isolation = "none"` у пишущего профиля загружается с предупреждением, но не действует:
 *   пишущие субагенты всегда работают в git worktree;
 * - `max_steps`/`version` — `Number.isInteger`: TOML `30.0` принимается как `30`;
 * - блок про изменения в {@link renderResult} называет patch-файл и команду `git apply`.
 */
import { parse, TomlDate } from "smol-toml";
import { LunaError } from "../errors.ts";
import { comparePy, pyRepr, pyStr, rstrip, strip } from "../policy/pystr.ts";
import { readTextBounded } from "../util/fsx.ts";

export const READ_ONLY: readonly string[] = Object.freeze(["ls", "read_file", "glob", "grep"]);
export const WRITE_TOOLS: readonly string[] = Object.freeze([
  "write_file",
  "edit_file",
  "delete",
  "execute",
]);
export const VALID_TOOLS: ReadonlySet<string> = new Set([
  ...READ_ONLY,
  ...WRITE_TOOLS,
  "write_todos",
]);
/** Никогда не даётся субагенту: без делегирования и правки расширений (глубина 1). */
export const CHILD_FORBIDDEN: ReadonlySet<string> = new Set([
  "ask_user",
  "delegate",
  "apply_assignment",
  "task",
  "task_status",
  "task_cancel",
  "manage_mcp",
  "manage_skills",
  "save_skill",
]);
/** Имена разовых поручений зарезервированы за хостом, вне каталога task. */
export const ASSIGNMENT_PREFIX = "luna-d7-";
export const ISOLATION = ["auto", "none", "worktree"] as const;
export type Isolation = (typeof ISOLATION)[number];

/** Предел размера `subagents.toml`. */
export const MAX_SUBAGENTS_TOML_BYTES = 1024 * 1024;

export class SubagentConfigError extends LunaError {
  override name = "SubagentConfigError";
}

export interface SubagentSpec {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly tools: readonly string[];
  readonly model: string | null;
  readonly unsafe: boolean;
  readonly isolation: Isolation;
  readonly maxSteps: number;
  readonly maxCost: number | null;
  readonly skills: readonly string[];
  readonly context: string;
  readonly auto: boolean;
  readonly disabled: boolean;
  readonly version: number;
}

type SpecRest = Partial<Omit<SubagentSpec, "name" | "description" | "prompt">>;

export function makeSpec(
  name: string,
  description: string,
  prompt: string,
  rest: SpecRest = {},
): SubagentSpec {
  return Object.freeze({
    name,
    description,
    prompt,
    tools: Object.freeze([...(rest.tools ?? READ_ONLY)]),
    model: rest.model ?? null,
    unsafe: rest.unsafe ?? false,
    isolation: rest.isolation ?? "auto",
    maxSteps: rest.maxSteps ?? 30,
    maxCost: rest.maxCost ?? null,
    skills: Object.freeze([...(rest.skills ?? [])]),
    context: rest.context ?? "",
    auto: rest.auto ?? false,
    disabled: rest.disabled ?? false,
    version: rest.version ?? 1,
  });
}

/** Python `SubagentSpec.writes`: может менять файлы или запускать команды. */
export function specWrites(spec: SubagentSpec): boolean {
  return writes(spec.tools, spec.unsafe);
}

const writes = (tools: readonly string[], unsafe: boolean): boolean =>
  unsafe || tools.some((t) => WRITE_TOOLS.includes(t));

/** Python `to_dict`: ключи snake_case (`max_steps`, `max_cost`) — так их хранят журнал и метаданные сессии. */
export function specToDict(spec: SubagentSpec): Record<string, unknown> {
  return {
    name: spec.name,
    description: spec.description,
    prompt: spec.prompt,
    tools: [...spec.tools],
    model: spec.model,
    unsafe: spec.unsafe,
    isolation: spec.isolation,
    max_steps: spec.maxSteps,
    max_cost: spec.maxCost,
    skills: [...spec.skills],
    context: spec.context,
    auto: spec.auto,
    disabled: spec.disabled,
    version: spec.version,
  };
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === "number";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isIsolation = (v: unknown): v is Isolation =>
  isStr(v) && (ISOLATION as readonly string[]).includes(v);

/**
 * Обратное к {@link specToDict}: неизвестные ключи пропускаются, недостающие — по умолчанию
 * (`name`/`description`/`prompt` обязательны). Неверный тип — `TypeError`.
 */
export function specFromDict(data: Record<string, unknown>): SubagentSpec {
  const get = <T>(key: string, check: (v: unknown) => v is T, what: string): T | undefined => {
    if (!Object.hasOwn(data, key) || data[key] === undefined) return undefined;
    const value = data[key];
    if (!check(value)) throw new TypeError(`subagent spec: ${key} must be ${what}`);
    return value;
  };
  const required = (key: string): string => {
    const value = get(key, isStr, "a string");
    if (value === undefined) throw new TypeError(`subagent spec: missing ${key}`);
    return value;
  };
  const nullable = <T>(key: string, check: (v: unknown) => v is T, what: string) =>
    data[key] === null ? null : get(key, check, what);
  const rest: { -readonly [K in keyof SpecRest]: SpecRest[K] } = {};
  const assign = <K extends keyof SpecRest>(key: K, value: SpecRest[K] | undefined) => {
    if (value !== undefined) rest[key] = value;
  };
  assign("tools", get("tools", isStrList, "a list of strings"));
  assign("model", nullable("model", isStr, "a string or null"));
  assign("unsafe", get("unsafe", isBool, "a boolean"));
  assign("isolation", get("isolation", isIsolation, `one of ${ISOLATION.join(", ")}`));
  assign("maxSteps", get("max_steps", isInt, "an integer"));
  assign("maxCost", nullable("max_cost", isNum, "a number or null"));
  assign("skills", get("skills", isStrList, "a list of strings"));
  assign("context", get("context", isStr, "a string"));
  assign("auto", get("auto", isBool, "a boolean"));
  assign("disabled", get("disabled", isBool, "a boolean"));
  assign("version", get("version", isInt, "an integer"));
  return makeSpec(required("name"), required("description"), required("prompt"), rest);
}

export const BUILTIN_SUBAGENTS: Readonly<Record<string, SubagentSpec>> = Object.freeze({
  researcher: makeSpec(
    "researcher",
    "Investigate the codebase, docs or a question and report back. Read-only.",
    "You explore and report. You never modify files or run mutating commands. " +
      "End with a concise report: findings, evidence (paths and lines), open questions.",
  ),
  reviewer: makeSpec(
    "reviewer",
    "Review a diff or files for bugs, risks and simplifications. Read-only.",
    "You review code critically and return concrete, prioritised findings " +
      "with paths and lines.",
  ),
  "general-purpose": makeSpec(
    "general-purpose",
    "Do a self-contained multi-step task end to end; " +
      "may edit files (in its own git worktree when possible).",
    "You complete the delegated task end to end, verify it (tests when they exist), " +
      "and finish with a short report of what changed and what is left.",
    { tools: [...READ_ONLY, ...WRITE_TOOLS, "write_todos"], unsafe: true },
  ),
});

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof TomlDate);

/** Python `repr` значения из TOML. */
function tomlRepr(value: unknown): string {
  if (typeof value === "string") return pyRepr(value);
  if (value instanceof TomlDate) return value.toISOString();
  return pyStr(value);
}

/** Python `sorted(...)` в f-строке: `['a', 'b']`. */
const sortedRepr = (names: Iterable<string>): string => pyStr([...names].sort(comparePy));

const TYPE_CHECKS: ReadonlyArray<readonly [string, (v: unknown) => boolean, string]> = [
  ["description", isStr, "a string"],
  ["prompt", isStr, "a string"],
  ["model", isStr, "a string"],
  ["unsafe", isBool, "a boolean (unsafe = true or unsafe = false)"],
  ["isolation", isStr, "a string"],
  ["max_steps", isInt, "an integer"],
  ["max_cost", isNum, "a number"],
  ["context", isStr, "a string"],
  ["auto", isBool, "a boolean (auto = true or auto = false)"],
  ["disabled", isBool, "a boolean (disabled = true or disabled = false)"],
  ["version", isInt, "an integer"],
];

/** Python `_check_types`: неверный тип известного ключа — ошибка с файлом и ключом. */
function checkTypes(path: string, name: string, cfg: Table): void {
  const fail = (key: string, label: string, value: unknown): never => {
    throw new SubagentConfigError(
      `${path}: [subagent.${name}] ${key} must be ${label}, got ${tomlRepr(value)}`,
    );
  };
  for (const [key, check, label] of TYPE_CHECKS) {
    if (Object.hasOwn(cfg, key) && !check(cfg[key])) fail(key, label, cfg[key]);
  }
  for (const key of ["tools", "skills"]) {
    if (Object.hasOwn(cfg, key) && !isStrList(cfg[key])) {
      fail(key, "a list of strings", cfg[key]);
    }
  }
}

/** Python `data.get("subagent") or {}`: ложные значения — пустая таблица. */
const orEmpty = (v: unknown): unknown =>
  v === undefined || v === false || v === 0 || v === "" || (Array.isArray(v) && v.length === 0)
    ? {}
    : v;

/**
 * Разбор одного `subagents.toml` (`text` — его содержимое) поверх `base`: таблицы
 * `[subagent.<name>]` добавляют и заменяют профили, `disabled = true` убирает профиль.
 * Битый файл — {@link SubagentConfigError}.
 */
export function parseSubagentsToml(
  path: string,
  text: string,
  base: Readonly<Record<string, SubagentSpec>>,
  opts: { onWarn?: (text: string) => void } = {},
): Record<string, SubagentSpec> {
  let data: Table;
  try {
    // tomllib (TOML 1.0) не принимает BOM; smol-toml его пропускает
    if (text.startsWith("﻿")) throw new Error("Invalid statement (at line 1, column 1)");
    data = parse(text) as Table;
  } catch (err) {
    throw new SubagentConfigError(`cannot read ${path}: ${errorText(err)}`);
  }
  const table = orEmpty(data.subagent);
  if (!isTable(table)) {
    throw new SubagentConfigError(`${path}: 'subagent' must be a table of [subagent.<name>]`);
  }
  const specs = new Map(Object.entries(base));
  for (const [name, cfg] of Object.entries(table)) {
    if (!isTable(cfg)) throw new SubagentConfigError(`${path}: [subagent.${name}] must be a table`);
    checkTypes(path, name, cfg);
    const tools = (cfg.tools as string[] | undefined) ?? READ_ONLY;
    const forbidden = tools.filter((t) => CHILD_FORBIDDEN.has(t));
    if (forbidden.length > 0) {
      throw new SubagentConfigError(
        `subagent ${pyRepr(name)} cannot use ${sortedRepr(new Set(forbidden))}: ` +
          "subagents do not delegate or change extensions",
      );
    }
    const mutating = tools.filter((t) => WRITE_TOOLS.includes(t));
    if (mutating.length > 0 && cfg.unsafe !== true) {
      throw new SubagentConfigError(
        `subagent ${pyRepr(name)} requests ${sortedRepr(new Set(mutating))}; add 'unsafe = true' ` +
          `to [subagent.${name}] to allow it to change the repository`,
      );
    }
    if (mutating.length > 0) {
      opts.onWarn?.(
        `subagent ${pyRepr(name)} may change files or run commands ` +
          "(rules, approvals and undo still apply)",
      );
    }
    const isolation = cfg.isolation ?? "auto";
    if (!isIsolation(isolation)) {
      throw new SubagentConfigError(
        `subagent ${pyRepr(name)}: isolation must be one of ('auto', 'none', 'worktree')`,
      );
    }
    if (cfg.disabled === true) {
      specs.delete(name);
      continue;
    }
    const unsafe = (cfg.unsafe as boolean | undefined) ?? false;
    if (isolation === "none" && writes(tools, unsafe)) {
      opts.onWarn?.(
        `subagent ${pyRepr(name)}: isolation = "none" is ignored: ` +
          "subagents that change files always run in a git worktree",
      );
    }
    specs.set(
      name,
      makeSpec(
        name,
        (cfg.description as string | undefined) ?? name,
        (cfg.prompt as string | undefined) ?? `You are the ${name} subagent.`,
        {
          tools,
          model: (cfg.model as string | undefined) ?? null,
          unsafe,
          isolation,
          maxSteps: (cfg.max_steps as number | undefined) ?? 30,
          maxCost: (cfg.max_cost as number | undefined) ?? null,
          skills: (cfg.skills as string[] | undefined) ?? [],
          context: (cfg.context as string | undefined) ?? "",
          auto: (cfg.auto as boolean | undefined) ?? false,
          version: (cfg.version as number | undefined) ?? 1,
        },
      ),
    );
  }
  return Object.fromEntries(specs);
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Встроенные субагенты, переопределённые/дополненные таблицами `[subagent.<name>]` из `files`. */
export function loadSubagents(
  files: readonly string[],
  opts: { onWarn?: (text: string) => void } = {},
): Record<string, SubagentSpec> {
  let specs: Record<string, SubagentSpec> = { ...BUILTIN_SUBAGENTS };
  for (const path of files) {
    let text: string;
    try {
      text = readTextBounded(path, MAX_SUBAGENTS_TOML_BYTES);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new SubagentConfigError(`cannot read ${path}: ${errorText(err)}`);
    }
    specs = parseSubagentsToml(path, text, specs, opts);
  }
  return specs;
}

/** Системный промпт субагента: роль, контекст от родителя, скилы. */
export function childPrompt(
  spec: SubagentSpec,
  skillBodies: ReadonlyArray<readonly [string, string]>,
): string {
  const parts = [rstrip(spec.prompt)];
  const context = strip(spec.context);
  if (context) parts.push(`# Context from the parent agent\n\n${context}`);
  for (const [name, body] of skillBodies) parts.push(`# Skill: ${name}\n\n${strip(body)}`);
  return parts.join("\n\n");
}

export interface SubagentResult {
  name: string;
  ok: boolean;
  text: string;
  error: string;
  branch: string | null;
  base: string | null;
  diffstat: string;
  /** Patch-файлы относительно проекта: все изменения и (после resume) новые с прошлого запуска. */
  patch: string | null;
  newPatch: string | null;
  sessionId: string;
  steps: number;
  cost: number;
  hitMaxSteps: boolean;
  cancelled: boolean;
  dynamic: boolean;
  spec: SubagentSpec | null;
  /** Вершина ветки до возобновлённого запуска: откуда начинаются его новые изменения. */
  prevTip: string | null;
  /** В корне проекта есть `.git`: подсказка применения — `git apply --3way` с запасным вариантом. */
  gitProject: boolean;
}

export function subagentResult(
  name: string,
  ok: boolean,
  text: string,
  error = "",
  rest: Partial<SubagentResult> = {},
): SubagentResult {
  return {
    name,
    ok,
    text,
    error,
    branch: null,
    base: null,
    diffstat: "",
    patch: null,
    newPatch: null,
    sessionId: "",
    steps: 0,
    cost: 0,
    hitMaxSteps: false,
    cancelled: false,
    dynamic: false,
    spec: null,
    prevTip: null,
    gitProject: false,
    ...rest,
  };
}

/** Python `SubagentResult.render`: текст для родительской модели. */
export function renderResult(result: SubagentResult): string {
  let head = strip(result.text) || "(the subagent gave no answer)";
  if (!result.ok) head = `subagent ${result.name} failed: ${result.error}\n\n${head}`;
  if (result.branch && result.patch) head += `\n\n${changesBlock(result, result.patch)}`;
  if (result.sessionId && !result.name.startsWith(ASSIGNMENT_PREFIX)) {
    head +=
      `\n\n[subagent session ${result.sessionId}; ` +
      "pass it as resume to continue this subagent]";
  }
  return head;
}

function changesBlock(result: SubagentResult, patch: string): string {
  const apply = result.gitProject ? "git apply --3way --binary" : "git apply --binary";
  const lines = [
    `[changes are committed on branch ${result.branch} in Luna's subagent repository; diff stat:`,
    result.diffstat || "no changes",
  ];
  const fresh = result.newPatch;
  if (fresh) {
    lines.push(
      "apply them to the main working tree with:",
      `new changes since the last run: ${apply} ${fresh}`,
      `all changes: ${apply} ${patch}`,
    );
  } else if (result.gitProject) {
    lines.push("apply them to the main working tree with:", `${apply} ${patch}`);
  } else {
    lines.push(`apply them to the main working tree with: ${apply} ${patch}`);
  }
  if (result.gitProject) {
    lines.push(
      "(--3way merges them with later edits and stages the result; if git says a blob is " +
        `missing or the files are not tracked, use: git apply --binary ${fresh ?? patch})`,
    );
  }
  return `${lines.join("\n")}]`;
}
