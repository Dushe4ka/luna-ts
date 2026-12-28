import { dirname, resolve } from "node:path";
import {
  type Agent,
  canonicalPath,
  fail,
  isWithin,
  McpManager,
  type McpManagerOptions,
  type McpServerSpec,
  ok,
  parseFrontmatter,
  readTextBounded,
  type Tool,
  type ToolContext,
} from "@luna/core";
import { LunaConfigError } from "../config/credentials.ts";
import { canonicalMcp, mcpRevision, pluginLaunch, toolFingerprint } from "../extensions/mcp.ts";
import { tokenAccess, usesToken } from "../extensions/mcp-token.ts";
import { pluginIdentity, pluginTokenKey } from "../extensions/probe.ts";
import { type Binding, type EffectivePlugins, resolveBindings } from "./bindings.ts";
import { protectOperation } from "./operations.ts";
import { resolvePluginPolicy } from "./policy.ts";
import { acquirePlugin, installed, verifyInstalled } from "./store.ts";

const changed = () =>
  new LunaConfigError("Настройки или состав плагина изменились. Проверьте профиль.");
const unavailable = "Плагин недоступен. Проверьте права, подключение и состав инструментов.";
export function selectRuntimeParts(effective: EffectivePlugins, signal: AbortSignal) {
  signal.throwIfAborted();
  if (effective.blocked.length || effective.missing.length) throw changed();
  const skills = effective.parts
    .filter((b) => b.part.kind === "skill")
    .map(({ item, part }) => {
      const file = resolve(item.dir, part.path ?? "");
      if (!isWithin(file, item.dir) || !file.endsWith("SKILL.md")) throw changed();
      return {
        item,
        file,
        info: {
          name: part.name,
          description: part.description ?? part.name,
          scope: "plugin",
          path: dirname(file),
        },
      };
    });
  const servers = effective.parts.filter((b) => b.part.kind === "mcp");
  return { skills, servers };
}
export type RuntimeParts = ReturnType<typeof selectRuntimeParts>;

type Connection = { start(): Promise<Tool[]>; close(): Promise<void>; alive?(): boolean };
type Slot = {
  controller: AbortController;
  users: number;
  ready: Promise<Tool[]>;
  connection?: Connection;
  timer?: ReturnType<typeof setTimeout>;
};

// Две очереди старта на весь процесс. Живые соединения остаются внутри бандла.
const lanes = [Promise.resolve(), Promise.resolve()];
let nextLane = 0;
function schedule<T>(start: () => Promise<T>) {
  const i = nextLane++ % 2;
  const ready = (lanes[i] ?? Promise.resolve()).then(start);
  lanes[i] = ready.then(
    () => {},
    () => {},
  );
  return ready;
}
function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let cancel = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  return Promise.race([work, cancelled]).finally(() => signal.removeEventListener("abort", cancel));
}

/** Каждый ожидающий имеет свой сигнал. Последний ушедший прерывает незавершённый старт. */
export class ConnectionPool {
  private readonly slots = new Map<string, Slot>();
  private closed = false;
  private readonly closing = new Set<Promise<void>>();
  constructor(
    private readonly create: (id: string, revision: string, signal: AbortSignal) => Connection,
    private readonly idleMs = 600_000,
  ) {}
  private async drop(key: string, slot: Slot) {
    if (this.slots.get(key) !== slot) return;
    this.slots.delete(key);
    clearTimeout(slot.timer);
    slot.controller.abort();
    if (slot.connection) {
      const work = slot.connection.close().catch(() => {});
      this.closing.add(work);
      try {
        await work;
      } finally {
        this.closing.delete(work);
      }
    }
  }
  async disconnect(id: string, revision: string) {
    const key = JSON.stringify([id, revision]);
    const slot = this.slots.get(key);
    if (slot) await this.drop(key, slot);
  }
  async acquireConnection(id: string, revision: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed) throw changed();
    const key = JSON.stringify([id, revision]);
    let current = this.slots.get(key);
    if (current?.connection?.alive?.() === false) {
      await this.drop(key, current);
      signal.throwIfAborted();
      if (this.closed) throw changed();
      current = this.slots.get(key);
    }
    if (!current) {
      const controller = new AbortController();
      const fresh: Slot = {
        controller,
        users: 0,
        ready: schedule(async () => {
          controller.signal.throwIfAborted();
          const connection = this.create(id, revision, controller.signal);
          fresh.connection = connection;
          const tools = await waitFor(connection.start(), controller.signal);
          if (!tools.length) throw changed();
          return tools;
        }),
      };
      current = fresh;
      this.slots.set(key, current);
    }
    const slot = current;
    clearTimeout(slot.timer);
    slot.users++;
    try {
      const tools = await waitFor(slot.ready, AbortSignal.any([signal, slot.controller.signal]));
      let released = false;
      return {
        tools,
        release: () => {
          if (released) return;
          released = true;
          if (--slot.users === 0 && !slot.controller.signal.aborted) {
            slot.timer = setTimeout(() => void this.drop(key, slot), this.idleMs);
            slot.timer.unref();
          }
        },
      };
    } catch (error) {
      if (--slot.users === 0) await this.drop(key, slot);
      throw error;
    }
  }
  async close() {
    this.closed = true;
    await this.reset();
  }
  async reset() {
    await Promise.all([...this.slots].map(([key, slot]) => this.drop(key, slot)));
    await Promise.all(this.closing);
  }
}

type Descriptor = Pick<Tool, "spec" | "name" | "description" | "mutating" | "requiresApproval"> & {
  method: string;
};
const schemaCache = new Map<string, Descriptor[]>();
function descriptors(tools: readonly Tool[]): Descriptor[] {
  return tools
    .map((tool) => {
      const { spec, name, description, mutating, requiresApproval } = tool;
      return {
        // McpManager.describe({}) содержит полный server.method до нормализации и усечения.
        method: tool.describe({}),
        spec: structuredClone(spec),
        name,
        description,
        mutating,
        requiresApproval: !!requiresApproval,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
type Factory = (servers: Record<string, McpServerSpec>, options: McpManagerOptions) => McpManager;

/** Один владелец на сессию и снимок прав. Между чатами кэшируются только схемы. */
export class PluginRuntime {
  private readonly pool: ConnectionPool;
  private readonly lifetime = new AbortController();
  private readonly ctx;
  private readonly servers = new Map<string, Binding>();
  private readonly methods = new Map<string, Tool[]>();
  private readonly schemas = new Map<string, Descriptor[]>();
  private owner?: Agent;
  constructor(
    private readonly effective: EffectivePlugins,
    readonly parts: RuntimeParts,
    options: McpManagerOptions,
    create: Factory = (servers, opts) => new McpManager(servers, opts),
  ) {
    const { env, root } = effective.context;
    this.ctx = { env, root, sessionId: "" };
    for (const binding of parts.servers) this.servers.set(binding.part.name, binding);
    this.pool = new ConnectionPool((name, _, signal) => {
      const binding = this.servers.get(name);
      if (!binding) throw changed();
      let manager: McpManager | undefined;
      let hold: ReturnType<typeof acquirePlugin> | undefined;
      const abort = () => void this.pool.disconnect(name, effective.revision);
      return {
        start: async () => {
          const { part, item, fingerprint } = binding;
          const server = part.server;
          if (!server) throw changed();
          await verifyInstalled(this.ctx, item, signal, effective.record.ref);
          signal.throwIfAborted();
          this.check();
          hold = acquirePlugin(this.ctx, item, effective.record.ref, false, true);
          hold.signal.addEventListener("abort", abort, { once: true });
          const policy = resolvePluginPolicy({ env, offline: effective.context.config.offline });
          let spec: McpServerSpec = server;
          if (server.type === "stdio") {
            const launch = pluginLaunch(item.dir, server, env, policy);
            if (launch.fingerprint !== fingerprint) throw changed();
            spec = launch.spec;
          }
          const identities = server.url
            ? {
                [name]: {
                  ...pluginIdentity(this.ctx, item.card, part),
                  ...(binding.login ? { expectedLogin: binding.login } : {}),
                },
              }
            : {};
          const access =
            usesToken(part) && server.url && binding.login
              ? tokenAccess(env, name, server.url, {
                  key: pluginTokenKey(this.ctx, item.card, part),
                  generation: binding.login,
                })
              : undefined;
          if (usesToken(part) && !access) throw changed();
          manager = create(
            { [name]: spec },
            {
              ...options,
              policy,
              interactive: false,
              identities,
              ...(access ? { access } : {}),
              onWarn: () => {
                if (manager?.status()[name]?.startsWith("failed: connection closed")) abort();
              },
            },
          );
          const tools = await manager.start();
          hold.signal.throwIfAborted();
          signal.throwIfAborted();
          const pinned = part.fingerprint;
          if (pinned !== undefined && pinned !== toolFingerprint(tools)) throw changed();
          if (new Set(tools.map((t) => t.name)).size !== tools.length) throw changed();
          const actual = descriptors(tools);
          const expected = this.schemas.get(name);
          if (expected && canonicalMcp(expected) !== canonicalMcp(actual)) throw changed();
          return tools;
        },
        alive: () => !manager?.isClosed && !manager?.status()[name]?.startsWith("failed"),
        close: async () => {
          hold?.signal.removeEventListener("abort", abort);
          try {
            await manager?.close();
          } finally {
            await hold?.release();
          }
        },
      };
    });
  }
  private check() {
    if (this.lifetime.signal.aborted) throw changed();
    const { record, context, revision } = this.effective;
    if (
      resolveBindings(record, context, installed(this.ctx), this.effective.reserved).revision !==
      revision
    )
      throw changed();
  }
  async skillBody(name: string, signal: AbortSignal, id?: string) {
    const skill = this.parts.skills.find(
      (s) => s.info.name === name && (!id || s.item.card.id === id),
    );
    if (!skill) throw changed();
    await verifyInstalled(this.ctx, skill.item, signal, this.effective.record.ref);
    signal.throwIfAborted();
    this.check();
    if (!isWithin(canonicalPath(skill.file), canonicalPath(skill.item.dir))) throw changed();
    return parseFrontmatter(readTextBounded(skill.file, 1024 * 1024)).body;
  }
  async skill(ctx: ToolContext, name: string) {
    if (ctx.agent !== this.owner || ctx.sessionId !== this.ctx.sessionId) return fail(unavailable);
    try {
      return ok(await this.skillBody(name, ctx.signal), `skill ${name}`);
    } catch {
      return fail(unavailable);
    }
  }
  private wrap(binding: Binding, description: Descriptor): Tool {
    const { item, part, recipient } = binding;
    const source = { id: `${item.card.id}:${part.name}`, recipient };
    // У T4 переход в submitted означает фактическую отправку, поэтому сначала сверяем схему.
    const methods = new WeakMap<ToolContext, Tool>();
    const { method, ...metadata } = description;
    const protectedTool = protectOperation(
      {
        ...metadata,
        describe: () => method,
        async invoke(ctx, args) {
          const method = methods.get(ctx);
          return method ? method.invoke(ctx, args) : fail(unavailable);
        },
      },
      source,
    );
    return {
      ...protectedTool,
      invoke: async (ctx, args) => {
        try {
          if (
            ctx.agent !== this.owner ||
            ctx.sessionId !== this.ctx.sessionId ||
            !ctx.operationRevision
          )
            return fail(unavailable);
          await verifyInstalled(this.ctx, item, ctx.signal, this.effective.record.ref);
          this.check();
          const signal = AbortSignal.any([ctx.signal, this.lifetime.signal]);
          const lease = await this.pool.acquireConnection(
            part.name,
            this.effective.revision,
            signal,
          );
          try {
            signal.throwIfAborted();
            this.check();
            const tool = lease.tools.find((t) => t.name === description.name);
            if (!tool) return fail(unavailable);
            const grant = acquirePlugin(
              this.ctx,
              item,
              this.effective.record.ref,
              part.server?.type === "http",
            );
            try {
              const call = { ...ctx, signal: AbortSignal.any([signal, grant.signal]) };
              methods.set(call, tool);
              return await protectedTool.invoke(call, args);
            } finally {
              await grant.release();
            }
          } finally {
            lease.release();
          }
        } catch {
          return fail(`Проверьте схему и состав инструментов. ${unavailable}`);
        }
      },
    };
  }
  async prepare(owner: Agent, sessionId: string, signal: AbortSignal) {
    if (this.owner && (this.owner !== owner || this.ctx.sessionId !== sessionId)) throw changed();
    this.owner = owner;
    this.ctx.sessionId = sessionId;
    try {
      this.check();
      const all = await Promise.all(
        [...this.servers].map(async ([name, binding]) => {
          const ready = this.methods.get(name);
          if (ready) return ready;
          const { revision } = this.effective;
          const key = mcpRevision({ revision, name, dir: binding.item.dir });
          let schemas = schemaCache.get(key);
          if (!schemas) {
            const lease = await this.pool.acquireConnection(name, revision, signal);
            try {
              schemas = descriptors(lease.tools);
            } finally {
              lease.release();
            }
            if (schemaCache.size >= 128) schemaCache.delete(schemaCache.keys().next().value ?? "");
            schemaCache.set(key, schemas);
          }
          this.schemas.set(name, schemas);
          const tools = schemas.map((schema) => this.wrap(binding, schema));
          this.methods.set(name, tools);
          return tools;
        }),
      );
      signal.throwIfAborted();
      this.check();
      const tools = all.flat();
      if (new Set(tools.map((t) => t.name)).size !== tools.length) throw changed();
      return tools;
    } catch (error) {
      await this.pool.reset();
      if (signal.aborted) throw signal.reason;
      if (error instanceof LunaConfigError) throw error;
      throw new LunaConfigError(unavailable);
    }
  }
  /** Только защищённые методы выбранной части пакета, с повторной проверкой схемы. */
  async forAutomation(
    owner: Agent,
    sessionId: string,
    signal: AbortSignal,
    packageId: string,
    partName: string,
  ) {
    const binding = this.servers.get(partName);
    if (
      !binding ||
      binding.item.card.id !== packageId ||
      (this.owner && (this.owner !== owner || this.ctx.sessionId !== sessionId))
    )
      throw changed();
    this.owner = owner;
    this.ctx.sessionId = sessionId;
    this.check();
    const lease = await this.pool.acquireConnection(partName, this.effective.revision, signal);
    try {
      signal.throwIfAborted();
      this.check();
      const actual = descriptors(lease.tools);
      const expected = this.schemas.get(partName);
      if (expected && canonicalMcp(expected) !== canonicalMcp(actual)) throw changed();
      this.schemas.set(partName, actual);
      return actual.map((schema) => this.wrap(binding, schema));
    } finally {
      lease.release();
    }
  }
  async close() {
    this.lifetime.abort();
    await this.pool.close();
  }
}
