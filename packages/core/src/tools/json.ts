/**
 * Инструмент по JSON Schema (порт `luna_core.tools.base` `@tool`: `_bind` / `_check` и
 * `Tool.invoke`). `defineTool` описывает аргументы через zod; `jsonTool` — для тех, кто задаёт
 * схему JSON, как в Python (инструменты расширений приложения, субагенты).
 *
 * Отличия от бывшего `pytool.ts` приложения: ожидание `run` ограничено отменой хода
 * (`untilAborted`, как у `defineTool`), `ToolError` — результат `<name>: <текст>`, а описание
 * для подтверждения при неверных аргументах — {@link argsPreview}.
 */
import { ToolError } from "../errors.ts";
import { pyStr } from "../policy/pystr.ts";
import { untilAborted } from "../util/abort.ts";
import {
  argsPreview,
  fail,
  failure,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from "./base.ts";

/** Свойство схемы аргумента (подмножество, которое порождает Python `_schema_for`). */
export interface ArgSchema {
  type: "string" | "integer" | "number" | "boolean" | "array" | "object";
  description?: string;
  enum?: readonly unknown[];
  items?: ArgSchema;
  default?: unknown;
  minimum?: number;
}

export interface JsonToolDef {
  name: string;
  description: string;
  properties: Record<string, ArgSchema>;
  required?: readonly string[];
  mutating: boolean;
  /** Описание для подтверждения; вызывается только с проверенными аргументами. */
  describe(args: Record<string, unknown>): string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>;
}

const TYPES: Record<ArgSchema["type"], (v: unknown) => boolean> = {
  string: (v) => typeof v === "string",
  integer: (v) => typeof v === "number" && Number.isInteger(v),
  number: (v) => typeof v === "number",
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => typeof v === "object" && v !== null && !Array.isArray(v),
};

/** Python `_bind`: текст ошибки аргументов или `null`. */
export function checkArgs(
  def: Pick<JsonToolDef, "properties" | "required">,
  args: Record<string, unknown>,
): string | null {
  const unknown = Object.keys(args)
    .filter((k) => !Object.hasOwn(def.properties, k))
    .sort();
  if (unknown.length > 0) return `unknown argument(s): ${unknown.join(", ")}`;
  const missing = (def.required ?? []).filter((k) => !Object.hasOwn(args, k));
  if (missing.length > 0) return `missing required argument(s): ${missing.join(", ")}`;
  for (const [name, value] of Object.entries(args)) {
    // Python `_check`: None допустим для любого аргумента
    if (value === null || value === undefined) continue;
    const prop = def.properties[name] as ArgSchema;
    if (!TYPES[prop.type](value)) return `${name} must be ${prop.type}`;
    if (prop.enum !== undefined && !prop.enum.includes(value)) {
      return `${name} must be one of ${pyStr(prop.enum)}`;
    }
  }
  return null;
}

/**
 * Инструмент: проверка аргументов, отмена (в том числе `run`, проигнорировавшего signal),
 * `ToolError` — `<name>: <текст>`, прочая ошибка — `<name> failed: <Тип>: <текст>`.
 */
export function jsonTool(def: JsonToolDef): Tool {
  const parameters = {
    type: "object",
    properties: def.properties,
    required: [...(def.required ?? [])],
    additionalProperties: false,
  };
  return {
    name: def.name,
    description: def.description,
    mutating: def.mutating,
    spec: { name: def.name, description: def.description, parameters },
    describe: (args) => (checkArgs(def, args) === null ? def.describe(args) : argsPreview(args)),
    async invoke(ctx, args) {
      if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
      const problem = checkArgs(def, args);
      if (problem !== null) return fail(`invalid arguments for ${def.name}: ${problem}`);
      try {
        return await untilAborted(def.run(args, ctx), ctx.signal);
      } catch (err) {
        if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
        if (err instanceof ToolError) return fail(`${def.name}: ${err.message}`);
        return failure(def.name, err);
      }
    },
  };
}

/** Строковый аргумент или `undefined` (Python `None`); пустая строка — как есть. */
export const optStr = (args: Record<string, unknown>, key: string): string | undefined =>
  typeof args[key] === "string" ? (args[key] as string) : undefined;
