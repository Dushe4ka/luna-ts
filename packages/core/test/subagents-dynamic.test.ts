import { expect, test } from "bun:test";
import {
  BUILTIN_SUBAGENTS,
  builtinTools,
  DEFAULT_DYNAMIC,
  DYNAMIC_FIELDS,
  type DynamicSettings,
  isWriting,
  jsonTool,
  LunaError,
  makeSpec,
  ok,
  READ_ONLY,
  resolveSpec,
  SubagentRequestError,
  type SubagentSpec,
  specWrites,
  type Tool,
} from "@luna/core";

const mcpTool = (name: string, mutating: boolean): Tool =>
  jsonTool({
    name,
    description: name,
    properties: { sql: { type: "string" } },
    required: ["sql"],
    mutating,
    describe: () => name,
    run: async () => ok("ok"),
  });

const parentTools: ReadonlyMap<string, Tool> = new Map(
  [
    ...builtinTools(),
    mcpTool("mcp__db__write", true),
    mcpTool("mcp__db__query", false),
    // у родителя он есть; ребёнку — никогда
    mcpTool("task", false),
  ].map((t) => [t.name, t] as const),
);
const settings: DynamicSettings = { ...DEFAULT_DYNAMIC };

function resolve(
  args: Record<string, unknown>,
  opts: { base?: string; skills?: string[]; settings?: Partial<DynamicSettings> } = {},
) {
  return resolveSpec(BUILTIN_SUBAGENTS[opts.base ?? "researcher"] as SubagentSpec, args, {
    parentTools,
    skills: opts.skills ?? ["sql"],
    settings: { ...settings, ...opts.settings },
  });
}

test("constants", () => {
  expect(DYNAMIC_FIELDS).toEqual(["prompt", "tools", "skills", "model", "context"]);
  expect(new SubagentRequestError("x")).toBeInstanceOf(LunaError);
  expect(isWriting("edit_file", new Map())).toBe(true);
  expect(isWriting("mcp__db__write", parentTools)).toBe(true);
  expect(isWriting("mcp__db__query", parentTools)).toBe(false);
  expect(isWriting("nope", parentTools)).toBe(false);
});

test("plain call returns the base unchanged", () => {
  const base = BUILTIN_SUBAGENTS.researcher as SubagentSpec;
  const got = resolveSpec(base, { description: "x" }, { parentTools, skills: [], settings });
  expect(got).toEqual({ spec: base, dynamic: false });
  expect(got.spec).toBe(base);
});

test("max_steps alone is not dynamic", () => {
  const { spec, dynamic } = resolve({ max_steps: 5 });
  expect([spec.maxSteps, dynamic]).toEqual([5, false]);
});

test("fields override the base", () => {
  const { spec, dynamic } = resolve({
    prompt: "You audit SQL.",
    tools: ["read_file", "mcp__db__query"],
    skills: ["sql"],
    model: "fast",
    context: "postgres 16",
    max_steps: 12,
  });
  expect(dynamic).toBe(true);
  expect(spec.prompt).toBe("You audit SQL.");
  expect(spec.tools).toEqual(["read_file", "mcp__db__query"]);
  expect([spec.skills, spec.model, spec.context, spec.maxSteps]).toEqual([
    ["sql"],
    "fast",
    "postgres 16",
    12,
  ]);
  expect(spec.name).toBe("researcher");
  expect(spec.unsafe).toBe(false);
});

test.each<[Record<string, unknown>, string]>([
  [
    { tools: ["read_file", "task"] },
    "a subagent cannot get ['task']: subagents do not delegate or change extensions",
  ],
  [{ tools: ["teleport"] }, "unknown tools ['teleport']; a subagent can get only your own tools"],
  [
    { tools: ["edit_file"] },
    "['edit_file'] change files or run commands; dynamic subagents are read-only unless the user sets [subagents] allow_write = true",
  ],
  [{ tools: ["mcp__db__write"] }, "allow_write"],
  [{ tools: [] }, "tools must name at least one tool"],
  [{ tools: "read_file" }, "tools must be a list of tool names, got 'read_file'"],
  [{ tools: ["read_file", 1] }, "tools must be a list of tool names, got ['read_file', 1]"],
  [{ prompt: "   " }, "prompt must be a non-empty string"],
  [{ prompt: 5 }, "prompt must be a non-empty string"],
  [{ skills: ["nope"] }, "unknown skills ['nope']; available: sql"],
  [{ skills: "sql" }, "skills must be a list of skill names, got 'sql'"],
  [
    { model: "gpt-9" },
    "model 'gpt-9' is not allowed; use one of: fast, plan, vision, summarize, strong",
  ],
  [{ max_steps: 31 }, "max_steps must be an integer between 1 and 30, got 31"],
  [{ max_steps: 0 }, "max_steps must be an integer between 1 and 30, got 0"],
  [{ max_steps: 2.5 }, "max_steps must be an integer between 1 and 30, got 2.5"],
  [{ max_steps: true }, "max_steps must be an integer between 1 and 30, got True"],
  [{ max_steps: "5" }, "max_steps must be an integer between 1 and 30, got '5'"],
  [{ context: 5 }, "context must be a string"],
])("bad request %p is explained", (args, message) => {
  expect(() => resolve(args)).toThrow(SubagentRequestError);
  expect(() => resolve(args)).toThrow(message);
});

test("unknown skills with none available", () => {
  expect(() => resolve({ skills: ["x"] }, { skills: [] })).toThrow(
    "unknown skills ['x']; available: none",
  );
});

test("write tools need allow_write", () => {
  expect(() => resolve({ tools: ["read_file", "edit_file"] })).toThrow(
    "['edit_file'] change files or run commands; dynamic subagents are read-only unless the user sets [subagents] allow_write = true",
  );
  const { spec } = resolve(
    { tools: ["read_file", "edit_file"] },
    { settings: { allowWrite: true } },
  );
  expect(spec.tools).toEqual(["read_file", "edit_file"]);
  expect(spec.unsafe).toBe(true);
  expect(specWrites(spec)).toBe(true);
});

test("allowed model ids come from settings", () => {
  const { spec } = resolve({ model: "my-model-id" }, { settings: { models: ["my-model-id"] } });
  expect(spec.model).toBe("my-model-id");
  expect(() => resolve({ model: "other" }, { settings: { models: ["my-model-id"] } })).toThrow(
    "model 'other' is not allowed; use one of: fast, plan, vision, summarize, strong, my-model-id",
  );
});

test("dynamic off rejects dynamic fields but not plain calls", () => {
  expect(() => resolve({ prompt: "p" }, { settings: { enabled: false } })).toThrow(
    "dynamic subagents are disabled ([subagents] dynamic = false); call task with subagent_type only",
  );
  expect(resolve({ description: "x" }, { settings: { enabled: false } }).dynamic).toBe(false);
});

test("writer base is reduced to reading without allow_write", () => {
  const { spec, dynamic } = resolve({ prompt: "Summarise." }, { base: "general-purpose" });
  expect(dynamic).toBe(true);
  expect([...spec.tools].sort()).toEqual([...READ_ONLY, "write_todos"].sort());
  expect(spec.unsafe).toBe(false);
  expect(specWrites(spec)).toBe(false);
});

test("writer base keeps its tools with allow_write", () => {
  const { spec } = resolve(
    { prompt: "Fix it." },
    { base: "general-purpose", settings: { allowWrite: true } },
  );
  expect(spec.tools).toContain("edit_file");
  expect(spec.unsafe).toBe(true);
});

test("duplicate tools are collapsed in order", () => {
  expect(resolve({ tools: ["grep", "read_file", "grep"] }).spec.tools).toEqual([
    "grep",
    "read_file",
  ]);
});

test("custom base is kept as the name", () => {
  const base = makeSpec("db", "db work", "p", { tools: ["mcp__db__query"] });
  const { spec } = resolveSpec(base, { context: "c" }, { parentTools, skills: [], settings });
  expect(spec.name).toBe("db");
  expect(spec.tools).toEqual(["mcp__db__query"]);
});

test("empty and null fields are not dynamic", () => {
  expect(resolve({ prompt: "", tools: null, skills: null, model: null }).dynamic).toBe(false);
});

test("settings.maxSteps caps a dynamic call without max_steps", () => {
  const { spec, dynamic } = resolve({ prompt: "x" }, { settings: { maxSteps: 7 } });
  expect(dynamic).toBe(true);
  expect(spec.maxSteps).toBe(7);
  expect(() => resolve({ prompt: "x", max_steps: 8 }, { settings: { maxSteps: 7 } })).toThrow(
    "max_steps must be an integer between 1 and 7, got 8",
  );
});
