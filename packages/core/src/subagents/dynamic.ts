/** Динамические субагенты: профиль из полей вызова `task` (порт `luna_core.dynamic`). */
import { LunaError } from "../errors.ts";
import { comparePy, pyRepr, pyStr, strip } from "../policy/pystr.ts";
import { ROLES } from "../roles.ts";
import type { Tool } from "../tools/base.ts";
import { CHILD_FORBIDDEN, type SubagentSpec, WRITE_TOOLS } from "./spec.ts";

/** `[subagents]`: может ли родитель собирать субагентов и в каких пределах. */
export interface DynamicSettings {
  enabled: boolean;
  allowWrite: boolean;
  models: readonly string[];
  maxSteps: number;
}

export const DEFAULT_DYNAMIC: DynamicSettings = Object.freeze({
  enabled: true,
  allowWrite: false,
  models: Object.freeze([]) as readonly string[],
  maxSteps: 30,
});

export const DYNAMIC_FIELDS: readonly string[] = Object.freeze([
  "prompt",
  "tools",
  "skills",
  "model",
  "context",
]);

/** Родитель попросил субагента, которого ему нельзя; текст — для модели. */
export class SubagentRequestError extends LunaError {
  override name = "SubagentRequestError";
}

/** Инструмент меняет файлы, запускает команды или помечен мутирующим. */
export function isWriting(name: string, parentTools: ReadonlyMap<string, Tool>): boolean {
  return WRITE_TOOLS.includes(name) || parentTools.get(name)?.mutating === true;
}

const present = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  value !== "" &&
  !(Array.isArray(value) && value.length === 0);

/** Python `repr` значения из JSON-аргументов. */
const repr = (value: unknown): string => (typeof value === "string" ? pyRepr(value) : pyStr(value));

const sortedRepr = (names: Iterable<string>): string => pyStr([...names].sort(comparePy));

/** Список строк без повторов, порядок сохраняется. */
function stringList(args: Record<string, unknown>, key: string, what: string): string[] {
  const value = args[key];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new SubagentRequestError(`${key} must be a list of ${what}, got ${repr(value)}`);
  }
  return [...new Set(value as string[])];
}

const given = (args: Record<string, unknown>, key: string): boolean =>
  Object.hasOwn(args, key) && args[key] !== null && args[key] !== undefined;

/**
 * Профиль, который просит вызов, и признак динамической сборки.
 * Бросает {@link SubagentRequestError} с текстом, по которому модель может исправиться.
 */
export function resolveSpec(
  base: SubagentSpec,
  args: Record<string, unknown>,
  opts: {
    parentTools: ReadonlyMap<string, Tool>;
    skills: Iterable<string>;
    settings: DynamicSettings;
  },
): { spec: SubagentSpec; dynamic: boolean } {
  const { parentTools, settings } = opts;
  const dynamic = DYNAMIC_FIELDS.some((key) => Object.hasOwn(args, key) && present(args[key]));
  // Явный пустой список — тоже запрос: он должен упасть, а не тихо взять профиль.
  if (Array.isArray(args.tools) && args.tools.length === 0) {
    throw new SubagentRequestError("tools must name at least one tool");
  }
  const changes: { -readonly [K in keyof SubagentSpec]?: SubagentSpec[K] } = {};
  if (given(args, "max_steps")) {
    const steps = args.max_steps;
    if (
      typeof steps !== "number" ||
      !Number.isInteger(steps) ||
      steps < 1 ||
      steps > settings.maxSteps
    ) {
      throw new SubagentRequestError(
        `max_steps must be an integer between 1 and ${settings.maxSteps}, got ${repr(steps)}`,
      );
    }
    changes.maxSteps = steps;
  }
  if (!dynamic) {
    return { spec: Object.keys(changes).length > 0 ? replace(base, changes) : base, dynamic };
  }
  if (!settings.enabled) {
    throw new SubagentRequestError(
      "dynamic subagents are disabled ([subagents] dynamic = false); " +
        "call task with subagent_type only",
    );
  }
  // Потолок пользователя действует и без max_steps в вызове.
  changes.maxSteps ??= Math.min(base.maxSteps, settings.maxSteps);

  if (given(args, "prompt")) {
    const prompt = args.prompt;
    if (typeof prompt !== "string" || !strip(prompt)) {
      throw new SubagentRequestError("prompt must be a non-empty string");
    }
    changes.prompt = strip(prompt);
  }

  let names: string[];
  if (given(args, "tools")) {
    if (!Array.isArray(args.tools)) {
      throw new SubagentRequestError(`tools must be a list of tool names, got ${repr(args.tools)}`);
    }
    names = stringList(args, "tools", "tool names");
    const forbidden = names.filter((n) => CHILD_FORBIDDEN.has(n));
    if (forbidden.length > 0) {
      throw new SubagentRequestError(
        `a subagent cannot get ${sortedRepr(forbidden)}: ` +
          "subagents do not delegate or change extensions",
      );
    }
    const unknown = names.filter((n) => !parentTools.has(n));
    if (unknown.length > 0) {
      throw new SubagentRequestError(
        `unknown tools ${sortedRepr(unknown)}; a subagent can get only your own tools`,
      );
    }
    const writes = names.filter((n) => isWriting(n, parentTools));
    if (writes.length > 0 && !settings.allowWrite) {
      throw new SubagentRequestError(
        `${sortedRepr(writes)} change files or run commands; dynamic subagents are read-only ` +
          "unless the user sets [subagents] allow_write = true",
      );
    }
  } else {
    names = base.tools.filter(
      (n) => !CHILD_FORBIDDEN.has(n) && (settings.allowWrite || !isWriting(n, parentTools)),
    );
  }
  changes.tools = names;
  changes.unsafe = names.some((n) => isWriting(n, parentTools));

  if (given(args, "skills")) {
    const wanted = stringList(args, "skills", "skill names");
    const available = new Set(opts.skills);
    const unknown = wanted.filter((s) => !available.has(s));
    if (unknown.length > 0) {
      const list = [...available].sort(comparePy).join(", ") || "none";
      throw new SubagentRequestError(`unknown skills ${sortedRepr(unknown)}; available: ${list}`);
    }
    changes.skills = wanted;
  }

  if (given(args, "model")) {
    const model = args.model;
    const allowed: readonly string[] = [...ROLES, ...settings.models];
    if (typeof model !== "string" || !allowed.includes(model)) {
      throw new SubagentRequestError(
        `model ${repr(model)} is not allowed; use one of: ${allowed.join(", ")}`,
      );
    }
    changes.model = model;
  }

  if (given(args, "context")) {
    if (typeof args.context !== "string") {
      throw new SubagentRequestError("context must be a string");
    }
    changes.context = strip(args.context);
  }

  return { spec: replace(base, changes), dynamic };
}

/** Python `dataclasses.replace`. */
function replace(base: SubagentSpec, changes: Partial<SubagentSpec>): SubagentSpec {
  const spec = { ...base, ...changes };
  return Object.freeze({
    ...spec,
    tools: Object.freeze([...spec.tools]),
    skills: Object.freeze([...spec.skills]),
  });
}
