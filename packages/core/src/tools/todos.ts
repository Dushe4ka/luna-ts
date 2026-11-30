/** `write_todos`: видимый план агента (перенос `PY/.../luna_core/tools/todos.py`). */
import { pyStr, strip } from "../policy/pystr.ts";
import { argsPreview, fail, ok, type Tool, type ToolContext, type ToolOutput } from "./base.ts";

export const TODO_STATUSES = ["pending", "in_progress", "completed"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export type Todo = {
  content: string;
  status: TodoStatus;
};

const NAME = "write_todos";
const DESCRIPTION = "Keep a short plan for multi-step work; send the whole list each time.";
const SCHEMA = {
  type: "object",
  properties: {
    todos: {
      type: "array",
      description: "The full, updated plan.",
      items: {
        type: "object",
        properties: {
          content: { type: "string" },
          status: { type: "string", enum: [...TODO_STATUSES] },
        },
        required: ["content", "status"],
      },
    },
  },
  required: ["todos"],
  additionalProperties: false,
};

const isStatus = (value: unknown): value is TodoStatus =>
  typeof value === "string" && (TODO_STATUSES as readonly string[]).includes(value);

/** Проверить, сохранить и объявить план агента. */
function writeTodosImpl(ctx: ToolContext, args: Record<string, unknown>): ToolOutput {
  const todos = args.todos;
  if (!Array.isArray(todos)) return fail("todos must be a list");
  const clean: Todo[] = [];
  for (const item of todos) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return fail("each todo needs non-empty content");
    }
    const record = item as Record<string, unknown>;
    // Python `str(item.get("content", ""))`: `None` — это «None», а не пустая строка
    const content = Object.hasOwn(record, "content") ? strip(pyStr(record.content)) : "";
    if (!content) return fail("each todo needs non-empty content");
    if (!isStatus(record.status)) return fail(`status must be one of ${TODO_STATUSES.join(", ")}`);
    clean.push({ content, status: record.status });
  }
  ctx.state.todos = clean;
  ctx.emit({ event: "todos", todos: clean.map((t) => ({ ...t })) });
  const done = clean.filter((t) => t.status === "completed").length;
  return ok(`plan updated: ${done}/${clean.length} done`, `todos ${done}/${clean.length}`);
}

/** Аргументы проверяет сам обработчик (Python `raw=True`), схема — дословно из Python. */
export const writeTodos: Tool = {
  name: NAME,
  description: DESCRIPTION,
  mutating: false,
  spec: { name: NAME, description: DESCRIPTION, parameters: SCHEMA },
  describe: argsPreview,
  async invoke(ctx, args) {
    try {
      return writeTodosImpl(ctx, args);
    } catch (err) {
      const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return fail(`${NAME} failed: ${text}`);
    }
  },
};
