/**
 * Клиент языкового сервера: процесс через `spawnPiped`, JSON-RPC — `vscode-jsonrpc`
 * (общий вход), типы — `vscode-languageserver-protocol`. Только навигация для чтения:
 * definition / references / hover / documentSymbol. Документы не хранятся: вокруг каждого
 * запроса — `didOpen` со свежим текстом и `didClose`.
 */
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CancellationTokenSource,
  createMessageConnection,
  ErrorCodes,
  type MessageConnection,
  NullLogger,
  ResponseError,
} from "vscode-jsonrpc";
import type {
  ClientCapabilities,
  DocumentSymbol,
  Hover,
  InitializeParams,
  Location,
  LocationLink,
  MarkedString,
  MarkupContent,
  SymbolInformation,
} from "vscode-languageserver-protocol";
import { LunaError } from "../errors.ts";
import { type AbsPath, toAbsPath } from "../platform/paths.ts";
import { type PipedProcess, spawnPiped } from "../platform/process.ts";
import { ensureJsonRpcRuntime, PipedMessageReader, PipedMessageWriter } from "./transport.ts";

/** Позиция в файле, 0-based; `character` — в единицах UTF-16. */
export interface LspLocation {
  path: AbsPath;
  line: number;
  character: number;
}

/** Символ документа (плоский список, вложенные — после родителя), строки 0-based. */
export interface LspSymbol {
  name: string;
  startLine: number;
  endLine: number;
}

export interface LspDocument {
  path: AbsPath;
  text: string;
  languageId: string;
}

export interface LspClientOptions {
  argv: readonly string[];
  root: AbsPath;
  env: Record<string, string | undefined>;
  /** Таймаут `initialize`, мс (по умолчанию 60 000). */
  initTimeoutMs?: number;
  /** Таймаут каждого запроса, мс (по умолчанию 30 000). */
  requestTimeoutMs?: number;
  /**
   * Вызывается синхронно сразу после запуска процесса, до `initialize`: пул держит процесс и
   * может убить его, пока сервер ещё стартует (выход Luna).
   */
  onSpawn?: (proc: PipedProcess) => void;
}

/** Сервер не ответил вовремя. */
export class LspTimeout extends LunaError {
  override name = "LspTimeout";
}

export const LSP_INIT_TIMEOUT_MS = 60_000;
export const LSP_REQUEST_TIMEOUT_MS = 30_000;
/** Сколько ждать ответа на `shutdown` при закрытии. */
const SHUTDOWN_TIMEOUT_MS = 2_000;
/** Сколько после выхода процесса ждать конца stdout перед отказом запросов. */
const STDOUT_DRAIN_MS = 200;
/** Сколько после `exit` ждать добровольного выхода до kill. */
const EXIT_WAIT_MS = 500;
/** Сколько после закрытия stdout ждать кода выхода для текста ошибки. */
const EXIT_GRACE_MS = 1_000;

const CLIENT_CAPABILITIES: ClientCapabilities = {
  general: { positionEncodings: ["utf-16"] },
  textDocument: {
    definition: { linkSupport: true },
    references: {},
    hover: { contentFormat: ["markdown", "plaintext"] },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
  },
  workspace: { configuration: true },
};

/**
 * `promise` или `null`, если он не завершился за `ms`. Таймер снимается сразу после гонки
 * и не держит цикл событий (`unref`).
 */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export class LspClient {
  readonly pid: number;
  readonly exited: Promise<void>;

  private closing: Promise<void> | undefined;
  private connectionClosed = false;
  private processExited = false;
  /** Отклоняется, когда сервер умер (stdout закрыт): гонка с каждым запросом. */
  private readonly death: Promise<never>;
  private dieWith!: (err: LunaError) => void;
  private deathReported = false;
  /** Резолвится, когда соединение закрыто (stdout дочитан до конца). */
  private readonly connectionDone: Promise<void>;
  private markConnectionDone!: () => void;
  private readonly requestTimeoutMs: number;

  private constructor(
    private readonly proc: PipedProcess,
    private readonly connection: MessageConnection,
    opts: LspClientOptions,
  ) {
    this.pid = proc.pid;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? LSP_REQUEST_TIMEOUT_MS;
    this.death = new Promise<never>((_, reject) => {
      this.dieWith = reject;
    });
    this.death.catch(() => {}); // без слушателей отказ не должен считаться необработанным
    this.connectionDone = new Promise<void>((resolve) => {
      this.markConnectionDone = resolve;
    });
    // процесс вышел, а stdout ещё держит внук — запросы не должны ждать своего таймаута
    this.exited = proc.exited.then(() => {
      this.processExited = true;
      void this.reportDeath();
    });
    connection.onClose(() => {
      this.connectionClosed = true;
      this.markConnectionDone();
      void this.reportDeath();
    });
  }

  /** Запустить сервер и пройти `initialize` → `initialized`. */
  static async start(opts: LspClientOptions): Promise<LspClient> {
    ensureJsonRpcRuntime();
    const proc = spawnPiped(opts.argv, { cwd: opts.root, env: opts.env });
    opts.onSpawn?.(proc);
    const reader = new PipedMessageReader(proc.stdout);
    const writer = new PipedMessageWriter((chunk) => proc.write(chunk));
    const connection = createMessageConnection(reader, writer, NullLogger);
    const client = new LspClient(proc, connection, opts);
    connection.onRequest((method, params) => client.onServerRequest(method, params));
    connection.onNotification(() => {}); // logMessage, publishDiagnostics, $/progress — мимо
    connection.onError(() => {}); // ошибки чтения/записи проявятся закрытием или отказом запроса
    connection.listen();

    const rootUri = pathToFileURL(opts.root).href;
    const params: InitializeParams = {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: basename(opts.root) }],
      capabilities: CLIENT_CAPABILITIES,
    };
    try {
      await client.request("initialize", params, opts.initTimeoutMs ?? LSP_INIT_TIMEOUT_MS, {
        cancel: false,
      });
      await client.notify("initialized", {});
    } catch (err) {
      client.kill();
      throw err;
    }
    return client;
  }

  /** Процесс жив и соединение не закрыто. */
  get alive(): boolean {
    return !this.processExited && !this.connectionClosed && this.closing === undefined;
  }

  async definition(doc: LspDocument, line: number, character: number): Promise<LspLocation[]> {
    const result = await this.withDocument<Location | Location[] | LocationLink[] | null>(
      doc,
      "textDocument/definition",
      { position: { line, character } },
    );
    return toLocations(result);
  }

  async references(doc: LspDocument, line: number, character: number): Promise<LspLocation[]> {
    const result = await this.withDocument<Location[] | null>(doc, "textDocument/references", {
      position: { line, character },
      context: { includeDeclaration: true },
    });
    return toLocations(result);
  }

  async hover(doc: LspDocument, line: number, character: number): Promise<string | null> {
    const result = await this.withDocument<Hover | null>(doc, "textDocument/hover", {
      position: { line, character },
    });
    return hoverText(result);
  }

  async documentSymbols(doc: LspDocument): Promise<LspSymbol[]> {
    const result = await this.withDocument<DocumentSymbol[] | SymbolInformation[] | null>(
      doc,
      "textDocument/documentSymbol",
      {},
    );
    return flattenSymbols(result);
  }

  /** `shutdown` (2 с) → `exit` → kill; ошибки глушатся; повтор — тот же промис. */
  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  /** Убить сервер синхронно (выход процесса Luna, падение). */
  kill(): void {
    this.closing ??= this.exited;
    this.proc.kill();
    this.connection.dispose();
  }

  private async shutdown(): Promise<void> {
    if (!this.connectionClosed && !this.processExited) {
      try {
        await this.request("shutdown", undefined, SHUTDOWN_TIMEOUT_MS, { cancel: false });
        await this.connection.sendNotification("exit");
        // дать серверу выйти самому после `exit`, иначе он не успеет его прочитать
        await within(this.exited, EXIT_WAIT_MS);
      } catch {
        // сервер не ответил или уже умер — всё равно убиваем
      }
    }
    this.proc.kill();
    this.connection.dispose();
    await this.exited;
  }

  /** `didOpen` → запрос → `didClose` (в `finally`). */
  private async withDocument<R>(
    doc: LspDocument,
    method: string,
    params: Record<string, unknown>,
  ): Promise<R> {
    this.ensureAlive();
    const uri = pathToFileURL(doc.path).href;
    await this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: doc.languageId, version: 1, text: doc.text },
    });
    try {
      return await this.request<R>(
        method,
        { textDocument: { uri }, ...params },
        this.requestTimeoutMs,
      );
    } finally {
      // сбой `didClose` не должен подменять ошибку (или результат) самого запроса
      if (this.alive) {
        await this.notify("textDocument/didClose", { textDocument: { uri } }).catch(() => {});
      }
    }
  }

  private ensureAlive(): void {
    if (this.closing !== undefined) throw new LunaError("language server is closed");
    if (this.connectionClosed || this.processExited) {
      throw new LunaError("language server is not running");
    }
  }

  private async notify(method: string, params: unknown): Promise<void> {
    try {
      await Promise.race([this.connection.sendNotification(method, params), this.death]);
    } catch (err) {
      throw await this.explain(err);
    }
  }

  /**
   * Отказ записи (`process stdin is closed`) обычно значит, что процесс не запустился или
   * умер: подождать его смерти и отдать её причину (хвост stderr) вместо голой ошибки pipe.
   */
  private async explain(err: unknown): Promise<LunaError> {
    if (err instanceof LunaError) return err;
    if (err instanceof ResponseError && err.code === ErrorCodes.MessageWriteError) {
      try {
        await within(this.death, EXIT_GRACE_MS);
      } catch (death) {
        return asLunaError(death);
      }
    }
    return asLunaError(err);
  }

  /**
   * Запрос с таймаутом: по истечении — `$/cancelRequest` (если `cancel`) и {@link LspTimeout}.
   * Смерть сервера — {@link LunaError} с хвостом stderr.
   */
  private async request<R>(
    method: string,
    params: unknown,
    timeoutMs: number,
    { cancel = true }: { cancel?: boolean } = {},
  ): Promise<R> {
    const cts = new CancellationTokenSource();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (cancel) cts.cancel();
        reject(new LspTimeout(`timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      const pending =
        params === undefined
          ? this.connection.sendRequest<R>(method, cts.token)
          : this.connection.sendRequest<R>(method, params, cts.token);
      return await Promise.race([pending, timeout, this.death]);
    } catch (err) {
      throw await this.explain(err);
    } finally {
      clearTimeout(timer);
      cts.dispose();
    }
  }

  /** Запросы сервера к клиенту: только то, без чего серверы не стартуют. */
  private onServerRequest(method: string, params: unknown): unknown {
    switch (method) {
      case "workspace/configuration": {
        const items = (params as { items?: unknown[] } | undefined)?.items ?? [];
        return items.map(() => null);
      }
      case "window/workDoneProgress/create":
      case "client/registerCapability":
      case "client/unregisterCapability":
        return null;
      default:
        return new ResponseError(ErrorCodes.MethodNotFound, `Unhandled method ${method}`);
    }
  }

  /**
   * Сервер закрыл stdout или вышел: отклонить все ожидания ошибкой с кодом выхода и хвостом
   * stderr (один раз). При выходе процесса сначала коротко ждём конца stdout — ответ, уже
   * лежащий в pipe, не должен проиграть гонку смерти.
   */
  private async reportDeath(): Promise<void> {
    if (this.deathReported) return;
    this.deathReported = true;
    await within(this.connectionDone, STDOUT_DRAIN_MS);
    const exit = await within(this.proc.exited, EXIT_GRACE_MS);
    const tail = this.proc.stderrText().trim();
    let message = "language server exited";
    if (exit !== null) {
      if (exit.exitCode !== null) message += ` with code ${exit.exitCode}`;
      else if (exit.signal) message += ` (${exit.signal})`;
    }
    this.dieWith(new LunaError(tail ? `${message}: ${tail}` : message));
  }
}

function asLunaError(err: unknown): LunaError {
  if (err instanceof LunaError) return err;
  if (err instanceof ResponseError) return new LunaError(`${err.message} (code ${err.code})`);
  return new LunaError(err instanceof Error ? err.message : String(err));
}

/** `file:`-URI → путь; другие схемы (`jdt:` и т. п.) — `null`. */
function uriToPath(uri: string): AbsPath | null {
  try {
    return toAbsPath(fileURLToPath(uri));
  } catch {
    return null;
  }
}

function toLocations(result: Location | Location[] | LocationLink[] | null): LspLocation[] {
  if (!result) return [];
  const items: (Location | LocationLink)[] = Array.isArray(result) ? result : [result];
  const out: LspLocation[] = [];
  for (const item of items) {
    const [uri, range] =
      "targetUri" in item
        ? [item.targetUri, item.targetSelectionRange ?? item.targetRange]
        : [item.uri, item.range];
    const path = uriToPath(uri);
    if (path === null || !range) continue;
    out.push({ path, line: range.start.line, character: range.start.character });
  }
  return out;
}

function markedText(part: MarkupContent | MarkedString): string {
  return typeof part === "string" ? part : (part.value ?? "");
}

function hoverText(result: Hover | null): string | null {
  const contents = result?.contents;
  if (!contents) return null;
  const parts = Array.isArray(contents) ? contents : [contents];
  const text = parts
    .map(markedText)
    .filter((t) => t.trim() !== "")
    .join("\n\n");
  return text.trim() === "" ? null : text;
}

function flattenSymbols(result: DocumentSymbol[] | SymbolInformation[] | null): LspSymbol[] {
  const out: LspSymbol[] = [];
  const walk = (symbols: readonly (DocumentSymbol | SymbolInformation)[]) => {
    for (const s of symbols) {
      const range = "location" in s ? s.location.range : s.range;
      out.push({ name: s.name, startLine: range.start.line, endLine: range.end.line });
      if ("children" in s && s.children) walk(s.children);
    }
  };
  walk(result ?? []);
  return out;
}
