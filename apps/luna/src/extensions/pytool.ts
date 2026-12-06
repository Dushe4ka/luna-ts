/**
 * Инструмент приложения по JSON Schema (порт `luna_core.tools.base` `@tool`: `_bind` /
 * `_check` и `Tool.invoke`). `defineTool` ядра описывает аргументы через zod, а у приложения
 * zod в зависимостях нет — инструменты расширений задают схему JSON, как в Python.
 */
import { fail, failure, pyStr, type Tool, type ToolContext, type ToolOutput } from "@luna/core";

/** Свойство схемы аргумента (подмножество, которое порождает Python `_schema_for`). */
export interface ArgSchema {
  type: "string" | "integer" | "number" | "boolean" | "array" | "object";
  description?: string;
  enum?: readonly unknown[];
  items?: ArgSchema;
  default?: unknown;
}

export interface PyToolDef {
  name: string;
  description: string;
  properties: Record<string, ArgSchema>;
  required?: readonly string[];
  mutating: boolean;
  /** Описание действия для подтверждения (аргументы уже проверены). */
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
export function checkArgs(def: PyToolDef, args: Record<string, unknown>): string | null {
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

/** Инструмент: проверка аргументов, отмена, любая ошибка — результат `<name> failed: …`. */
export function pyTool(def: PyToolDef): Tool {
  const required = def.required ?? [];
  const parameters = {
    type: "object",
    properties: def.properties,
    required: [...required],
    additionalProperties: false,
  };
  return {
    name: def.name,
    description: def.description,
    mutating: def.mutating,
    spec: { name: def.name, description: def.description, parameters },
    describe: (args) => def.describe(checkArgs(def, args) === null ? args : {}),
    async invoke(ctx, args) {
      if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
      const problem = checkArgs(def, args);
      if (problem !== null) return fail(`invalid arguments for ${def.name}: ${problem}`);
      try {
        return await def.run(args, ctx);
      } catch (err) {
        if (ctx.signal.aborted) return fail(`${def.name} cancelled by the user`);
        return failure(def.name, err);
      }
    },
  };
}

/** Строковый аргумент или `undefined` (Python `None`); пустая строка — как есть. */
export const optStr = (args: Record<string, unknown>, key: string): string | undefined =>
  typeof args[key] === "string" ? (args[key] as string) : undefined;
