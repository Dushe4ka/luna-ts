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
import { type AbsPath, userConfigDir } from "../platform/paths.ts";
import { pyFormatG, pyJsonDumps, pyRepr, pySlice } from "../policy/pystr.ts";
import { argsPreview, fail, type Tool, type ToolOutput } from "../tools/base.ts";
import { type McpServerSpec, transportOf } from "./config.ts";
import {
  type CallbackListener,
  callbackListener,
  FileTokenStorage,
  LunaOAuthProvider,
  openBrowser,
  tokenFile,
} from "./oauth.ts";
import { ProcessStdioTransport } from "./stdio.ts";

export interface McpManagerOptions {
  onWarn?: (text: string) => void;
  /** Ожидание подключения и списка инструментов, мс (30 000). */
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

export class McpManager {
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
    let listener: CallbackListener | undefined;
    try {
      let provider: LunaOAuthProvider | undefined;
      if (transportOf(name, spec) === "http" && pyTruthy(spec.oauth)) {
        const storage = new FileTokenStorage(tokenFile(this.tokenDir, name));
        listener = await callbackListener();
        // за время запуска слушателя менеджер закрыли или имя переподключили: браузер не открывать
        if (!live()) {
          listener.close();
          return [];
        }
        provider = this.oauthProvider(name, spec, listener.redirectUri, storage);
      }
      const transport = this.makeTransport(name, spec, provider);
      const client = new Client(
        { name: "luna", version: this.opts.clientVersion ?? "0.0.0" },
        { listMaxPages: 0 },
      );
      // ошибка транспорта (процесс не запустился, упал) объясняет «Connection closed» SDK
      client.onerror = (err) => {
        transportError ??= err;
      };
      const current: Connection = { client, transport };
      conn = current;
      this.connections.set(name, current);
      const timeout = this.connectTimeoutMs + 60_000;
      const ready = (async () => {
        try {
          await client.connect(current.transport, { timeout });
        } catch (err) {
          if (!provider || !listener || !(err instanceof UnauthorizedError)) throw err;
          // браузер открыт (`redirectToAuthorization`): ждать callback, обменять код,
          // переподключиться новым транспортом — начатый транспорт не перезапускается
          const params = await listener.result;
          provider.checkCallback(params);
          await (current.transport as StreamableHTTPClientTransport).finishAuth(params);
          await current.transport.close().catch(() => {});
          current.transport = this.makeTransport(name, spec, provider);
          transportError = undefined;
          await client.connect(current.transport, { timeout });
        }
        // без курсора SDK проходит все страницы (`listMaxPages: 0` — без предела)
        return (await client.listTools(undefined, { timeout })).tools;
      })();
      ready.catch(() => {});
      const tools = await withTimeout(ready, this.connectTimeoutMs).finally(() =>
        listener?.close(),
      );
      if (!live()) {
        await this.closeConnection(name, current);
        return [];
      }
      this.statuses.set(name, "connected");
      // сервер умер после подключения: статус `failed`, пересборка его не переиспользует
      client.onclose = () => {
        if (!live() || this.connections.get(name) !== current) return;
        const message = "connection closed";
        this.statuses.set(name, `failed: ${message}`);
        this.onWarn(`MCP server ${pyRepr(name)} stopped: ${message}`);
      };
      return tools.map((tool) => this.makeTool(name, client, tool));
    } catch (err) {
      listener?.close();
      if (live()) {
        let error = errorOf(err);
        if (transportError && /connection closed/i.test(error.message)) error = transportError;
        const message = this.redact(error.message || error.name);
        this.statuses.set(name, `failed: ${message}`);
        this.onWarn(`MCP server ${pyRepr(name)} did not start: ${message}`);
      }
      if (conn) await this.closeConnection(name, conn);
      return [];
    }
  }

  /** Python `_oauth`: провайдер с файлом токенов, предупреждением и браузером. */
  private oauthProvider(
    name: string,
    spec: McpServerSpec,
    redirectUri: string,
    storage: FileTokenStorage,
  ): LunaOAuthProvider {
    return new LunaOAuthProvider({
      serverUrl: String(spec.url),
      redirectUri,
      scope: typeof spec.scope === "string" ? spec.scope : undefined,
      storage,
      redirect: (url) => {
        this.onWarn(
          `MCP server ${pyRepr(name)} needs authorisation; opening ${this.redact(url.href)}`,
        );
        this.openBrowser(url.href);
      },
    });
  }

  /** Закрыть один сервер не дольше `closeTimeoutMs` (stdio-процесс убивается сразу). */
  private async disconnectServer(name: string): Promise<void> {
    const conn = this.connections.get(name);
    if (conn) await this.closeConnection(name, conn);
  }

  /** Закрыть именно `conn` (запись имени убирается, только если это она). */
  private async closeConnection(name: string, conn: Connection): Promise<void> {
    if (this.connections.get(name) === conn) this.connections.delete(name);
    const closing = (async () => {
      await conn.client.close().catch(() => {});
      await conn.transport.close().catch(() => {});
    })();
    await settleWithin(closing, this.closeTimeoutMs);
  }

  private makeTransport(
    name: string,
    spec: McpServerSpec,
    authProvider?: LunaOAuthProvider,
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
        { cwd: this.opts.cwd, parentEnv: this.opts.env },
      );
    }
    const url = new URL(String(spec.url));
    const headers = stringRecord(spec.headers);
    // не `requestInit`: SDK подмешал бы его заголовки и в запросы OAuth на чужие origin;
    // заголовки mcp.json добавляет обёртка — только на origin самого сервера
    const fetchImpl = originHeaders(this.opts.fetch ?? safeFetch(), url.origin, headers ?? {});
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
    const redact = (text: string) => this.redact(text);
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
        return fail(`${label} failed: ${this.redact(`${error.name}: ${error.message}`)}`);
      } finally {
        clearTimeout(timeout);
      }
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
    if (!parts.length && pyTruthy(result.structuredContent)) {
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
export function safeFetch(base: typeof fetch = fetch): typeof fetch {
  const wrapped = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const first =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    let url = first.url;
    let method = first.method;
    const headers = new Headers(first.headers);
    let body: ArrayBuffer | undefined = first.body === null ? undefined : await first.arrayBuffer();
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    for (let hop = 0; ; hop++) {
      const res = await base(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(signal ? { signal } : {}),
        redirect: "manual",
      });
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
