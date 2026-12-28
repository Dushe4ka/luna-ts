import type { Tool, ToolContext } from "@luna/core";
import {
  Agent,
  loadBody,
  McpManager,
  type McpManagerOptions,
  type McpServerSpec,
  Policy,
  Workspace,
} from "@luna/core";
import { AutomationValue } from "@luna/protocol";
import { builtinSkills } from "../../extensions/builtin-skills.ts";
import { mcpRedactions, mcpRevision, mcpSnapshot, methodRevision } from "../../extensions/mcp.ts";
import { effectiveBuiltin } from "../../extensions/skill-editor.ts";
import { skillDirs } from "../../extensions/skills.ts";
import { protectOperation } from "../../plugins/operations.ts";
import { resolvePluginPolicy } from "../../plugins/policy.ts";
import { PluginRuntime, selectRuntimeParts } from "../../plugins/runtime.ts";
import { filterMcpTools } from "../../profiles/capabilities.ts";
import { componentKey } from "../../profiles/inventory.ts";
import type { ServerState } from "../app.ts";
import { sensitiveEventText } from "../events/sensitive.ts";
import {
  type ActionSource,
  actionSources,
  catalog,
  extensionSnapshot,
  sourceKey,
  type ToolBinding,
} from "./catalog.ts";

export type RunContext = {
  context: ToolContext;
  /** Повторно разрешить текущий профиль, адресата и ревизию подключения. */
  current(): ActionSource | undefined;
  /** Методы именно этого подключения. Для плагинов — PluginRuntime.forAutomation. */
  connect(source: ActionSource, signal: AbortSignal): Promise<readonly Tool[]>;
  authorize(binding: ToolBinding, input: AutomationValue): boolean;
  /** Атомарно поглотить одноразовое решение конкретного запуска и шага. */
  consumeApproval(digest: string, revision: string): boolean;
};
export type Outcome =
  | { status: "attention" | "uncertain" }
  | { status: "approval"; digest: string; revision: string }
  | { status: "succeeded"; value: AutomationValue };
/** Проверка формы до подключения. Полную JSON Schema проверяет сам сервер MCP. */
function matchesShape(schema: unknown, value: unknown): boolean {
  if (schema === true) return true;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  const {
    type,
    properties,
    required,
    items,
    additionalProperties,
    enum: choices,
  } = schema as Record<string, unknown>;
  const kind = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (
    type !== undefined &&
    !(Array.isArray(type) ? type : [type]).some(
      (t) => t === kind || (t === "integer" && Number.isSafeInteger(value)),
    )
  )
    return false;
  if (Array.isArray(choices) && !choices.some((x) => JSON.stringify(x) === JSON.stringify(value)))
    return false;
  if (Array.isArray(value))
    return items === undefined || value.every((v) => matchesShape(items, v));
  if (value && typeof value === "object") {
    if (
      required !== undefined &&
      (!Array.isArray(required) ||
        required.some((k) => typeof k !== "string" || !Object.hasOwn(value, k)))
    )
      return false;
    const fields = properties ?? {};
    if (typeof fields !== "object" || Array.isArray(fields)) return false;
    for (const [k, v] of Object.entries(value)) {
      const child = Object.hasOwn(fields, k)
        ? (fields as Record<string, unknown>)[k]
        : additionalProperties;
      if (child !== undefined && !matchesShape(child, v)) return false;
    }
  }
  return true;
}

export async function callBound(
  binding: ToolBinding,
  input: AutomationValue,
  ctx: RunContext,
): Promise<Outcome> {
  let submitted = false;
  const attention = { status: "attention" } as const;
  try {
    const { context } = ctx;
    const { session, signal } = context;
    const args = AutomationValue.parse(input);
    if (
      !session ||
      session.id !== context.sessionId ||
      !args ||
      typeof args !== "object" ||
      sensitiveEventText(JSON.stringify(args)) ||
      Array.isArray(args)
    )
      return attention;
    const current = () => {
      const s = ctx.current();
      if (
        !s ||
        s.sessionId !== session.id ||
        s.unavailable ||
        sourceKey(s) !== binding.source ||
        signal.aborted ||
        ctx.authorize(binding, structuredClone(args)) !== true
      )
        return;
      if (
        catalog({ sources: [s] }).some(
          (c) =>
            c.binding &&
            mcpRevision(c.binding) === mcpRevision(binding) &&
            matchesShape(c.parameters, args),
        )
      )
        return s;
      return;
    };
    const s = current();
    if (!s) return attention;
    const matches = (await ctx.connect(s, signal)).filter((t) => t.name === binding.name);
    const raw = matches[0];
    if (!raw || matches.length !== 1 || methodRevision(raw) !== binding.schema || !current())
      return attention;
    const tool = raw.reviewOperation
      ? raw
      : protectOperation(raw, { id: binding.source, recipient: s.name });
    const review = await tool.reviewOperation?.(session, args, signal);
    if (!review || !current() || methodRevision(raw) !== binding.schema) return attention;
    const { revision } = review;
    const digest = mcpRevision({
      binding,
      args,
      revision,
      sessionId: session.id,
      call: context.callId,
      run: context.runId,
    });
    if (ctx.consumeApproval(digest, revision) !== true)
      return { status: "approval", digest, revision };
    signal.throwIfAborted();
    submitted = true;
    const result = await tool.invoke({ ...context, operationRevision: revision }, args);
    if (result.isError || signal.aborted) return { status: "uncertain" };
    const [block] = result.content;
    if (
      block?.type !== "text" ||
      result.content.length !== 1 ||
      Buffer.byteLength(block.text) > 1048576 ||
      sensitiveEventText(block.text)
    )
      return { status: "uncertain" };
    let value: AutomationValue = block.text;
    try {
      const decoded = JSON.parse(block.text);
      if (decoded && typeof decoded === "object") value = AutomationValue.parse(decoded);
    } catch {
      /* Сохраняем непрозрачный текст. */
    }
    return { status: "succeeded", value };
  } catch {
    return submitted ? { status: "uncertain" } : attention;
  }
}

type ExtensionHandle = {
  active: () => boolean;
  connect: () => Promise<readonly Tool[]>;
  skill: () => Promise<string>;
  workspace: Workspace;
  agent: Agent;
};

/** Ограниченный владелец PluginRuntime. Не загружает провайдера и другие серверы. */
export async function withExtension<T>(
  state: ServerState,
  source: ActionSource,
  signal: AbortSignal,
  work: (handle: ExtensionHandle) => Promise<T>,
) {
  const { sessionId, packageId, partName, name } = source;
  const key = sourceKey(source);
  const active = () =>
    !signal.aborted &&
    !source.unavailable &&
    actionSources(state, sessionId).some((s) => sourceKey(s) === key);
  const snapshot = extensionSnapshot(state, sessionId);
  if (!snapshot || !active()) throw Error();
  const { info, context, resolved, plugins } = snapshot;
  const { root, env, config } = context;
  const dir = root ?? info.workdir;
  const workspace = new Workspace(info.workdir);
  const agent = new Agent({
    workspace,
    policy: new Policy({ workspace }),
    tools: [],
    model: "",
    system: "",
    provider: {
      name: "disabled",
      stream() {
        throw Error("model_disabled");
      },
    },
  });
  const policy = resolvePluginPolicy({ env, offline: config.offline });
  const options: McpManagerOptions = { cwd: info.workdir, env, policy, onWarn: () => {} };
  let manager: McpManager | undefined;
  let runtime: PluginRuntime | undefined;
  const parts = packageId && plugins ? selectRuntimeParts(plugins, signal) : undefined;
  if (parts && plugins) runtime = new PluginRuntime(plugins, parts, options);
  const checkNetwork = (spec: McpServerSpec) => {
    if (typeof spec.url !== "string") return;
    const url = spec.url;
    const network = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(url).hostname)
      ? "local"
      : policy.targets?.mcp || policy.mode === "intranet"
        ? "internal"
        : "public";
    if (
      !state.environment.allows({
        id: key,
        revision: source.revision,
        url,
        purpose: "mcp",
        network,
      })
    )
      throw Error();
  };
  async function connect() {
    if (!active() || source.kind === "skill") throw Error();
    let tools: readonly Tool[];
    if (runtime && packageId && partName) {
      const server = parts?.servers.find(
        (b) => b.item.card.id === packageId && b.part.name === partName,
      )?.part.server;
      if (!server) throw Error();
      checkNetwork(server);
      tools = await runtime.forAutomation(agent, sessionId, signal, packageId, partName);
    } else {
      if (source.kind !== "mcp") throw Error();
      const { servers } = mcpSnapshot(dir, env, undefined, !!root, resolved);
      const spec = Object.hasOwn(servers, name) ? servers[name] : undefined;
      if (!spec || mcpRevision(spec) !== source.revision) throw Error();
      checkNetwork(spec);
      manager = new McpManager(
        { [name]: spec },
        { ...options, redactions: mcpRedactions(dir, env, !!root) },
      );
      tools = await manager.start();
    }
    if (!active()) throw Error();
    return resolved ? filterMcpTools(tools, resolved) : tools;
  }
  async function skill() {
    if (!active() || source.kind !== "skill") throw Error();
    if (runtime && packageId && partName) return runtime.skillBody(partName, signal, packageId);
    const local = skillDirs(dir, env).find(
      (d) =>
        (root || d.scope !== "project") &&
        componentKey({ kind: "skill", scope: d.scope, name }) === source.id,
    );
    const builtin = builtinSkills.find((s) => s.name === name);
    const body = local
      ? loadBody(name, [local])
      : builtin
        ? effectiveBuiltin(builtin, env).body
        : undefined;
    if (!body || mcpRevision({ body }) !== source.revision) throw Error();
    return body;
  }
  const close = async () => {
    await manager?.close();
    await runtime?.close();
  };
  const abort = () => void close().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await work({ active, connect, skill, workspace, agent });
  } finally {
    signal.removeEventListener("abort", abort);
    await close();
  }
}
