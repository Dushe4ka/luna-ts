/**
 * Клиент MCP (Python `luna_core.mcp.MCPManager`): подключение к серверам (stdio / streamable
 * HTTP / SSE), их инструменты как инструменты Luna, редактирование секретов, таймауты и
 * ограниченное по времени закрытие.
 */
import { join } from "node:path";
import type { ResultPart } from "@luna/protocol";
import { pyTruthy } from "@luna/protocol";
import {
  type CallToolResult,
  Client,
  type Tool as McpTool,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type Transport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { directFetch } from "../platform/direct-fetch.ts";
import { type AbsPath, userConfigDir } from "../platform/paths.ts";
import { pyFormatG, pyJsonDumps, pyRepr, pySlice } from "../policy/pystr.ts";
import { argsPreview, fail, type Tool, type ToolOutput } from "../tools/base.ts";
import { McpConfigError, type McpServerSpec, transportOf } from "./config.ts";
import type { ConnectionIdentity } from "./identity.ts";
import { ConnectionLogin, LoginError } from "./login.ts";
import { openBrowser, tokenFile } from "./oauth.ts";
import { assertTarget, type PluginPolicy, PluginPolicyError } from "./policy.ts";
import { ProcessStdioTransport } from "./stdio.ts";

/** Доступ только к одному HTTP-ресурсу. Никогда не входит в specs(). */
export interface McpAccess {
  name: string;
  url: string;
  scheme: "OAuth" | "Bearer";
  read(): string;
  watch?(stop: () => void, signal: AbortSignal): void;
}

export interface McpManagerOptions {
  access?: McpAccess;
  policy?: PluginPolicy;
  identities?: Readonly<Record<string, ConnectionIdentity>>;
  interactive?: boolean;
  onWarn?: (text: string) => void;
  /** Подключение и список инструментов, мс (30 000, явный вход OAuth — 120 000). */
  connectTimeoutMs?: number;
  /** Ожидание одного вызова инструмента, мс (120 000). */
  callTimeoutMs?: number;
  /** Сколько `close` ждёт серверы, прежде чем бросить их, мс (5 000). */
  closeTimeoutMs?: number;
  /** Каталог OAuth-токенов; по умолчанию `join(userConfigDir(env), "mcp-tokens")`. */
  tokenDir?: string;
  /** Открыть ссылку авторизации; по умолчанию — {@link openBrowser}. */
  openBrowser?: (url: string) => void;
  /** Развёрнутое значение `${VAR}` → `"${VAR}"` (см. `envRedactions`). */
  redactions?: ReadonlyMap<string, string>;
  /** Рабочий каталог stdio-серверов без своего `cwd`. */
  cwd: AbsPath;
  env: Record<string, string | undefined>;
  /** Для тестов; по умолчанию — {@link safeFetch}. */
  fetch?: typeof fetch;
  /** Версия Luna в `clientInfo` (`initialize`); `"0.0.0"` — только для тестов ядра. */
  clientVersion?: string;
}

const NAME = /[^A-Za-z0-9_-]/gu;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
const MAX_ITEM = 5000;
const MAX_REDIRECTS = 5;

/** Подключённый (или подключающийся) сервер. */
interface Connection {
  client: Client;
  transport: Transport;
  controller: AbortController;
  login: ConnectionLogin | undefined;
}

/** Ожидание истекло (Python `TimeoutError`: пустой текст — имя типа). */
class McpTimeoutError extends Error {
  override name = "TimeoutError";
}

function errorOf(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** `promise` или `McpTimeoutError` через `ms`; таймер не держит процесс. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new McpTimeoutError("")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Закрыть, не дольше `ms`; ошибки и зависания проглатываются. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  await withTimeout(
    work.catch(() => {}),
    ms,
  ).catch(() => {});
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)]));
}

export interface McpProbeOptions {
  signal: AbortSignal;
  login?: boolean;
  identity?: ConnectionIdentity;
}
export interface McpProbeResult {
  status: "connected" | "needs_login" | "failed" | "denied";
  tools: readonly Tool[];
  message?: string;
  key?: string;
}

async function probeTools(
  client: Client,
  timeout: number,
  signal: AbortSignal,
): Promise<McpTool[]> {
  const cursors = new Set<string>();
  const tools: McpTool[] = [];
  if (!client.getServerCapabilities()?.tools) return tools;
  let cursor: string | undefined;
  let bytes = 0;
  for (let i = 0; i < 64; i++) {
    signal.throwIfAborted();
    const page = await client.request(
      { method: "tools/list", ...(cursor === undefined ? {} : { params: { cursor } }) },
      { timeout, signal },
    );
    bytes += Buffer.byteLength(JSON.stringify(page));
    if (bytes > 4 * 1024 * 1024 || tools.length + page.tools.length > 1024)
      throw new Error("Слишком большой список инструментов.");
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor === undefined) return tools;
    if (cursors.has(cursor)) throw new Error("Сервер повторил курсор.");
    cursors.add(cursor);
  }
  throw new Error("Слишком много страниц инструментов.");
}

export class McpManager {
  private probing = false;
  private readonly probes = new AbortController();
  private probeFailure?: McpProbeResult;

  keyOf(name: string): string | undefined {
    return this.connections.get(name)?.login?.key;
  }

  /** Изолированная проверка без публикации инструментов или вызова tools/call. */
  async probe(
    name: string,
    spec: McpServerSpec,
    options: McpProbeOptions,
  ): Promise<McpProbeResult> {
    const { identity } = options;
    options.signal.throwIfAborted();
    if (this.closed) return { status: "failed", tools: [], message: "Менеджер закрыт." };
    const signal = AbortSignal.any([options.signal, this.probes.signal]);
    const temp = new McpManager(
      { [name]: spec },
      {
        ...this.opts,
        ...(options.login && spec.oauth && this.opts.connectTimeoutMs === undefined
          ? { connectTimeoutMs: 120_000 }
          : {}),
        ...(identity ? { identities: { [name]: identity } } : {}),
        interactive: options.login === true,
        onWarn: () => {},
      },
    );
    temp.probing = true;
    const abort = () => {
      void temp.close();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const tools = await temp.start();
      signal.throwIfAborted();
      if (temp.status()[name] === "connected") {
        const login = temp.connections.get(name)?.login;
        if (login) await login.publish();
        const key = login?.key;
        return { status: "connected", tools, ...(key ? { key } : {}) };
      }
      return (
        temp.probeFailure ?? {
          status: "failed",
          tools: [],
          message: "Не удалось проверить подключение MCP.",
        }
      );
    } finally {
      signal.removeEventListener("abort", abort);
      await temp.close();
    }
  }

  readonly closeTimeoutMs: number;
  readonly connectTimeoutMs: number;
  readonly callTimeoutMs: number;
  readonly tokenDir: string;
  private readonly openBrowser: (url: string) => void;
  private readonly onWarn: (text: string) => void;
  private readonly servers: Record<string, McpServerSpec>;
  private readonly connections = new Map<string, Connection>();
  private readonly statuses = new Map<string, string>();
  private readonly redactions: [string, string][];
  /** Инструменты по серверам, в порядке подключения. */
  private readonly serverTools = new Map<string, Tool[]>();
  /** Последнее подключение каждого имени: устаревшее (заменённое) не публикует инструменты. */
  private readonly attempts = new Map<string, symbol>();
  private closed = false;

  constructor(
    servers: Record<string, McpServerSpec>,
    private readonly opts: McpManagerOptions,
  ) {
    this.servers = { ...servers };
    this.onWarn = opts.onWarn ?? ((text) => console.warn(text));
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 30_000;
    this.callTimeoutMs = opts.callTimeoutMs ?? 120_000;
    this.closeTimeoutMs = opts.closeTimeoutMs ?? 5_000;
    this.tokenDir = opts.tokenDir ?? join(userConfigDir(opts.env), "mcp-tokens");
    this.openBrowser = opts.openBrowser ?? ((url) => openBrowser(url));
    // длинные значения — первыми: короткое могло бы оказаться частью длинного
    this.redactions = [...(opts.redactions ?? new Map<string, string>())].sort(
      (a, b) => b[0].length - a[0].length,
    );
  }

  /** Инструменты всех подключённых серверов. */
  get tools(): readonly Tool[] {
    return [...this.serverTools.values()].flat();
  }

  /** Описания серверов менеджера (после `${VAR}`): с ними его можно переиспользовать. */
  specs(): Record<string, McpServerSpec> {
    return { ...this.servers };
  }

  /** Инструменты одного сервера (не подключён — `[]`). */
  toolsOf(name: string): readonly Tool[] {
    return this.serverTools.get(name) ?? [];
  }

  /**
   * Добавить замены развёрнутых значений (`envRedactions`/`specRedactions`) — для сервера,
   * подключаемого на ходу.
   */
  addRedactions(redactions: ReadonlyMap<string, string>): void {
    const known = new Set(this.redactions.map(([value]) => value));
    for (const pair of redactions) if (!known.has(pair[0])) this.redactions.push(pair);
    this.redactions.sort((a, b) => b[0].length - a[0].length);
  }

  /** `close` уже вызван: менеджер больше ничего не подключит. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** `connected` или `failed: …` для каждого сервера. */
  status(): Record<string, string> {
    return Object.fromEntries(this.statuses);
  }

  /** Подключить все серверы параллельно и собрать их инструменты. */
  async start(): Promise<Tool[]> {
    // порядок инструментов — порядок серверов в конфиге, а не порядок готовности
    for (const name of Object.keys(this.servers)) this.serverTools.set(name, []);
    await Promise.all(Object.entries(this.servers).map(([name, spec]) => this.attach(name, spec)));
    return [...this.tools];
  }

  /**
   * Подключить один сервер (горячее подключение) с теми же таймаутами, статусом, редакцией
   * и предупреждениями, что у {@link start}. Уже подключённое имя сначала отключается.
   * Сбой — `[]`, статус `failed: …` и предупреждение.
   */
  async connect(name: string, spec: McpServerSpec): Promise<Tool[]> {
    if (this.closed) return [];
    if (Object.hasOwn(this.servers, name)) await this.disconnect(name);
    if (this.closed) return [];
    this.servers[name] = spec;
    return this.attach(name, spec);
  }

  /** Отключить один сервер; имена убранных инструментов (не было — `[]`). */
  async disconnect(name: string): Promise<string[]> {
    const removed = (this.serverTools.get(name) ?? []).map((t) => t.name);
    this.serverTools.delete(name);
    this.attempts.delete(name);
    this.statuses.delete(name);
    delete this.servers[name];
    await this.disconnectServer(name);
    return removed;
  }

  /** Отключить все серверы; через `closeTimeoutMs` оставшиеся бросаются. */
  async close(): Promise<void> {
    this.closed = true;
    this.probes.abort();
    this.serverTools.clear();
    this.attempts.clear();
    const names = [...this.connections.keys()];
    await Promise.all(names.map((name) => this.disconnectServer(name)));
  }

  /**
   * Подключить и опубликовать инструменты, если за время подключения имя не отключили, не
   * переподключили и менеджер не закрыли (иначе соединение закрывается).
   */
  private async attach(name: string, spec: McpServerSpec): Promise<Tool[]> {
    const attempt = Symbol(name);
    this.attempts.set(name, attempt);
    const current = () => !this.closed && this.attempts.get(name) === attempt;
    const tools = await this.connectServer(name, spec, current);
    if (!current()) return [];
    this.serverTools.set(name, tools);
    return tools;
  }

  private redact(text: string): string {
    let out = text;
    for (const [value, placeholder] of this.redactions) out = out.split(value).join(placeholder);
    return out;
  }

  /**
   * Подключить один сервер; сбой — статус `failed: …` и предупреждение, не исключение.
   * Подключение, ставшее неактуальным (`live()` — нет: имя отключили или переподключили,
   * менеджер закрыли), закрывается молча и ничего не публикует.
   */
  private async connectServer(
    name: string,
    spec: McpServerSpec,
    live: () => boolean,
  ): Promise<Tool[]> {
    let conn: Connection | undefined;
    let transportError: Error | undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let login: ConnectionLogin | undefined;
    try {
      const kind = transportOf(name, spec);
      const supplied =
        this.opts.identities && Object.hasOwn(this.opts.identities, name)
          ? this.opts.identities[name]
          : undefined;
      if (
        supplied &&
        (kind === "stdio" ||
          !URL.canParse(supplied.resource) ||
          URL.parse(supplied.resource)?.href !== URL.parse(String(spec.url))?.href)
      )
        throw new PluginPolicyError("изменённому ресурсу");
      const access = this.opts.access;
      if (access) {
        if (
          kind !== "http" ||
          name !== access.name ||
          spec.url !== access.url ||
          spec.oauth !== false ||
          spec.headers !== undefined ||
          this.opts.policy?.mode !== "online"
        )
          throw new PluginPolicyError("изменённому подключению");
        access.watch?.(() => {
          if (live()) void this.disconnect(name);
        }, signal);
      }
      if (kind === "http" && pyTruthy(spec.oauth)) {
        tokenFile(this.tokenDir, name); // прежняя проверка имени без чтения старого токена
        const policy = this.opts.policy ?? { mode: "online" };
        const resource = String(spec.url);
        assertTarget(policy, "mcp", resource);
        const scopes =
          typeof spec.scope === "string"
            ? spec.scope.split(/\s+/).filter(Boolean)
            : (supplied?.scopes ?? []);
        if (
          supplied?.scopes &&
          [...new Set(scopes)].sort().join(" ") !== [...new Set(supplied.scopes)].sort().join(" ")
        )
          throw new PluginPolicyError("изменённым правам");
        const identity = { ...(supplied ?? { id: name, scope: this.opts.cwd }), resource, scopes };
        login = new ConnectionLogin({
          identity,
          policy,
          tokenDir: this.tokenDir,
          signal,
          deferLogin: this.probing,
          interactive: this.probing
            ? this.opts.interactive === true
            : !supplied && this.opts.interactive !== false,
          fetch: originHeaders(
            safeFetch(this.opts.fetch, { policy, purpose: "oauth", signal }),
            new URL(resource).origin,
            stringRecord(spec.headers) ?? {},
          ),
          open: (url) => {
            this.onWarn(
              `MCP server ${pyRepr(name)} needs authorisation; opening ${this.redact(url.origin)}`,
            );
            signal.throwIfAborted();
            this.openBrowser(url.href);
          },
          stop: () => {
            if (live()) void this.disconnect(name);
          },
        });
      }
      const createConnection = (): Connection => {
        signal.throwIfAborted();
        const transport = this.makeTransport(name, spec, signal, login);
        const client = new Client(
          { name: "luna", version: this.opts.clientVersion ?? "0.0.0" },
          { listMaxPages: 0 },
        );
        // Ошибка транспорта объясняет «Connection closed» SDK.
        client.onerror = (err) => {
          transportError ??= err;
        };
        conn = { client, transport, controller, login };
        this.connections.set(name, conn);
        return conn;
      };
      let current = createConnection();
      const timeout = this.connectTimeoutMs + 60_000;
      const ready = (async () => {
        await current.client.connect(current.transport, { timeout, signal });
        if (!this.probing)
          return (await current.client.listTools(undefined, { timeout, signal })).tools;
        const initial = await probeTools(current.client, timeout, signal);
        if (!login || login.authenticated) return initial;
        // Сервер мог разрешить анонимный просмотр. Не переносим его сессию
        // и список инструментов в авторизованное подключение.
        await current.client.close();
        await login.authorize();
        current = createConnection();
        await current.client.connect(current.transport, { timeout, signal });
        const verified = await probeTools(current.client, timeout, signal);
        if (!login.authenticated) throw new UnauthorizedError();
        return verified;
      })();
      const tools = await withTimeout(ready, this.connectTimeoutMs);
      // Сервер может отразить заголовок в имени, описании или схеме инструмента.
      if (access && JSON.stringify(tools).includes(access.read())) throw new Error();
      if (!live()) {
        await this.closeConnection(name, current);
        return [];
      }
      login?.markConnected();
      this.statuses.set(name, "connected");
      const { client } = current;
      // сервер умер после подключения: статус `failed`, пересборка его не переиспользует
      client.onclose = () => {
        if (!live() || this.connections.get(name) !== current) return;
        const message = "connection closed";
        this.statuses.set(name, `failed: ${message}`);
        this.onWarn(`MCP server ${pyRepr(name)} stopped: ${message}`);
      };
      return tools.map((tool) => this.makeTool(name, client, tool));
    } catch (err) {
      controller.abort();
      if (live()) {
        let error = errorOf(err);
        if (transportError && /connection closed/i.test(error.message)) error = transportError;
        const needsLogin = error instanceof UnauthorizedError;
        const known =
          error instanceof PluginPolicyError ||
          error instanceof LoginError ||
          error instanceof McpTimeoutError ||
          error instanceof McpConfigError;
        const message = this.redact(
          needsLogin
            ? "Нужен вход MCP."
            : known || !spec?.url
              ? error.message || error.name
              : "Не удалось подключиться к MCP.",
        );
        if (this.probing) {
          this.probeFailure = {
            status: needsLogin
              ? "needs_login"
              : error instanceof PluginPolicyError
                ? "denied"
                : "failed",
            tools: [],
            message:
              error instanceof LoginError || error instanceof PluginPolicyError || needsLogin
                ? message
                : "Не удалось проверить подключение MCP.",
          };
        }
        this.statuses.set(name, `failed: ${message}`);
        this.onWarn(`MCP server ${pyRepr(name)} did not start: ${message}`);
      }
      if (conn) await this.closeConnection(name, conn);
      return [];
    }
  }

  /** Закрыть один сервер не дольше `closeTimeoutMs` (stdio-процесс убивается сразу). */
  private async disconnectServer(name: string): Promise<void> {
    const conn = this.connections.get(name);
    if (conn) await this.closeConnection(name, conn);
  }

  /** Закрыть именно `conn` (запись имени убирается, только если это она). */
  private async closeConnection(name: string, conn: Connection): Promise<void> {
    if (this.connections.get(name) === conn) this.connections.delete(name);
    conn.controller.abort();
    const closing = (async () => {
      await conn.client.close().catch(() => {});
      await conn.transport.close().catch(() => {});
    })();
    await settleWithin(closing, this.closeTimeoutMs);
  }

  private makeTransport(
    name: string,
    spec: McpServerSpec,
    signal: AbortSignal,
    authProvider?: ConnectionLogin,
  ): Transport {
    const kind = transportOf(name, spec);
    if (kind === "stdio") {
      const env = stringRecord(spec.env);
      if (spec.env != null && !env) throw new Error("MCP env must be an object");
      const hidden = new Map<string, string>();
      for (const [key, value] of Object.entries(env ?? {})) {
        if (
          /token|pass(?:word)?|secret|api[_-]?key|cookie|authorization/i.test(key) &&
          value.length
        )
          hidden.set(value, "[скрыто]");
      }
      this.addRedactions(hidden);
      const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
      return new ProcessStdioTransport(
        {
          command: String(spec.command),
          args,
          ...(env ? { env } : {}),
          ...(typeof spec.cwd === "string" && spec.cwd ? { cwd: spec.cwd } : {}),
        },
        { cwd: this.opts.cwd, parentEnv: this.opts.env, policy: this.opts.policy, source: spec },
      );
    }
    const policy = this.opts.policy ?? { mode: "online" };
    assertTarget(policy, "mcp", String(spec.url));
    const url = new URL(String(spec.url));
    const headers = stringRecord(spec.headers);
    // не `requestInit`: SDK подмешал бы его заголовки и в запросы OAuth на чужие origin;
    // заголовки mcp.json добавляет обёртка — только на origin самого сервера
    const fetchImpl = originHeaders(
      safeFetch(this.opts.fetch, {
        policy,
        purpose: "mcp",
        signal,
        requireLogin: !authProvider,
        ...(this.opts.access ? { access: this.opts.access } : {}),
      }),
      url.origin,
      headers ?? {},
    );
    if (kind === "http") {
      return new StreamableHTTPClientTransport(url, {
        fetch: fetchImpl,
        ...(authProvider ? { authProvider } : {}),
      });
    }
    return new SSEClientTransport(url, { fetch: fetchImpl });
  }

  private makeTool(server: string, client: Client, tool: McpTool): Tool {
    const label = `${server}.${tool.name}`;
    const name = pySlice(`${server}_${tool.name}`.replace(NAME, "_"), 0, MAX_NAME);
    const description = pySlice(tool.description || tool.name, 0, MAX_DESCRIPTION);
    const parameters = pyTruthy(tool.inputSchema)
      ? (tool.inputSchema as Record<string, unknown>)
      : { type: "object", properties: {} };
    const seconds = this.servers[server]?.timeout;
    const callTimeoutMs =
      this.opts.callTimeoutMs ??
      (typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0 && seconds <= 900
        ? seconds * 1000
        : this.callTimeoutMs);
    const access = this.opts.access;
    const redact = (text: string) => (access ? "Ошибка вызова MCP." : this.redact(text));
    const invoke = async (
      signal: AbortSignal,
      args: Record<string, unknown>,
    ): Promise<ToolOutput> => {
      if (signal.aborted) return fail(`${name} cancelled by the user`);
      const timer = new AbortController();
      const timeout = setTimeout(() => timer.abort(), callTimeoutMs);
      const call = AbortSignal.any([signal, timer.signal]);
      let result: CallToolResult;
      try {
        // таймаут SDK — с запасом: срабатывает наш, с текстом как в Python
        result = await client.callTool(
          { name: tool.name, arguments: args },
          { signal: call, timeout: callTimeoutMs + 60_000 },
        );
      } catch (err) {
        if (signal.aborted) return fail(`${name} cancelled by the user`);
        if (timer.signal.aborted) {
          return fail(`${label} timed out after ${pyFormatG(callTimeoutMs / 1000)}s`);
        }
        const error = errorOf(err);
        return fail(`${label} failed: ${redact(`${error.name}: ${error.message}`)}`);
      } finally {
        clearTimeout(timeout);
      }
      if (access && JSON.stringify(result).includes(access.read()))
        return fail("Ответ MCP содержит данные авторизации.");
      return this.toOutput(label, result);
    };
    const mutating = tool.annotations?.readOnlyHint !== true;
    return {
      name,
      description,
      mutating,
      // мутирующий MCP-инструмент по умолчанию спрашивает (в Python — нет; решение 2026-12-06)
      requiresApproval: mutating,
      spec: { name, description, parameters },
      describe: (args) => `${label} ${argsPreview(args)}`,
      async invoke(ctx, args) {
        try {
          return await invoke(ctx.signal, args);
        } catch (err) {
          const error = errorOf(err);
          return fail(`${label} failed: ${redact(`${error.name}: ${error.message}`)}`);
        }
      },
    };
  }

  private toOutput(label: string, result: CallToolResult): ToolOutput {
    const isError = result.isError === true;
    const parts: ResultPart[] = [];
    for (const item of result.content ?? []) {
      if (item.type === "text") {
        parts.push({ type: "text", text: isError ? this.redact(item.text) : item.text });
      } else if (item.type === "image") {
        parts.push({ type: "image", media_type: item.mimeType, data: item.data });
      } else {
        parts.push({ type: "text", text: pySlice(pyJsonDumps(item), 0, MAX_ITEM) });
      }
    }
    if (
      result.structuredContent &&
      (!parts.length || Object.hasOwn(result.structuredContent, "job_id")) &&
      pyTruthy(result.structuredContent)
    ) {
      parts.push({ type: "text", text: pyJsonDumps(result.structuredContent) });
    }
    if (!parts.length) parts.push({ type: "text", text: "(no output)" });
    return { content: parts, isError, detail: label };
  }
}

/**
 * `fetch`, который добавляет заголовки mcp.json (`configured`) только к запросам на `origin`
 * самого MCP-сервера и только те, которых в запросе ещё нет (имена без учёта регистра;
 * заголовки SDK — `Accept`, `Content-Type`, OAuth `Authorization` — побеждают, как в Python;
 * из вариантов одного имени в разном регистре побеждает последний). Запросы на другие origin
 * (OAuth: PRM, AS, `/register`, `/token`) не получают из mcp.json ничего и уходят без изменений.
 */
export function originHeaders(
  base: typeof fetch,
  origin: string,
  configured: Readonly<Record<string, string>>,
): typeof fetch {
  if (!Object.keys(configured).length) return base;
  // варианты одного имени в разном регистре: побеждает последний
  const own = new Headers();
  for (const [name, value] of Object.entries(configured)) own.set(name, value);
  const wrapped = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = input instanceof Request ? input.url : String(input);
    let same = false;
    try {
      same = new URL(target).origin === origin;
    } catch {
      // не разобрать — как чужой origin
    }
    if (!same) return base(input, init);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    for (const [key, value] of new Headers(init?.headers)) headers.set(key, value);
    for (const [name, value] of own) if (!headers.has(name)) headers.set(name, value);
    return base(input, { ...init, headers });
  };
  return Object.assign(wrapped, { preconnect: base.preconnect }) as typeof fetch;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * `fetch` без межоригинных переадресаций: `redirect: "manual"`; переадресация в тот же
 * origin — следовать (не больше 5), в другой — ошибка, заголовки (ключи) туда не уходят.
 */
export function safeFetch(
  base: typeof fetch = fetch,
  guard?: {
    policy: PluginPolicy;
    purpose: "mcp" | "oauth";
    signal: AbortSignal;
    requireLogin?: boolean;
    access?: McpAccess;
  },
): typeof fetch {
  const wrapped = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const first =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    let url = first.url;
    let method = first.method;
    const headers = new Headers(first.headers);
    let body: ArrayBuffer | undefined = first.body === null ? undefined : await first.arrayBuffer();
    const lifetime = guard?.signal;
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal =
      lifetime && requestSignal
        ? AbortSignal.any([lifetime, requestSignal])
        : (lifetime ?? requestSignal);
    for (let hop = 0; ; hop++) {
      signal?.throwIfAborted();
      if (guard) assertTarget(guard.policy, guard.purpose, url);
      if (guard?.access) {
        const access = guard.access;
        if (hop || url !== new URL(access.url).href || headers.has("authorization"))
          throw new PluginPolicyError("изменённому подключению");
        headers.set("Authorization", `${access.scheme} ${access.read()}`);
      }
      const options: RequestInit = {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(signal ? { signal } : {}),
        redirect: "manual",
      };
      const res =
        guard && (guard.policy.mode !== "online" || guard.policy.targets)
          ? await directFetch(base, url, options)
          : await base(url, options);
      // SDK может повторить POST при обновлении токена или запросе новых прав.
      // Один допуск покрывает ровно одну отправку tools/call, в том числе при редиректе.
      const mayReplay = res.status === 401 || res.status === 403 || REDIRECTS.has(res.status);
      if (mayReplay && guard?.purpose === "mcp" && method === "POST" && body) {
        const rpc = JSON.parse(new TextDecoder().decode(body));
        if ([rpc].flat().some((message) => message?.method === "tools/call")) {
          await res.body?.cancel().catch(() => {});
          throw new TypeError(
            `Результат вызова MCP неизвестен (HTTP ${res.status}). Автоповтор отменён.`,
          );
        }
      }
      if (guard?.requireLogin && res.status === 401) {
        await res.body?.cancel().catch(() => {});
        throw new UnauthorizedError();
      }
      if (guard?.access && res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        throw new PluginPolicyError("переадресации MCP");
      }
      const location = res.headers.get("location");
      if (!REDIRECTS.has(res.status) || location === null) return res;
      const target = new URL(location, url);
      if (target.origin !== new URL(url).origin) {
        await res.body?.cancel().catch(() => {});
        throw new TypeError(
          `refusing a cross-origin redirect from ${new URL(url).origin} to ${target.origin}`,
        );
      }
      if (hop >= MAX_REDIRECTS) {
        await res.body?.cancel().catch(() => {});
        throw new TypeError(`too many redirects (more than ${MAX_REDIRECTS})`);
      }
      await res.body?.cancel().catch(() => {});
      // как fetch: 303 — всегда GET (кроме HEAD), 301/302 после POST — GET без тела
      if (
        (res.status === 303 && method !== "HEAD") ||
        ((res.status === 301 || res.status === 302) && method === "POST")
      ) {
        method = "GET";
        body = undefined;
        headers.delete("content-type");
        headers.delete("content-length");
      }
      url = target.href;
    }
  };
  return Object.assign(wrapped, { preconnect: base.preconnect }) as typeof fetch;
}
