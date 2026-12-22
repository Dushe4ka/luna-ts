/**
 * OAuth для streamable-HTTP MCP-серверов (Python `FileTokenStorage`, `_callback_listener`,
 * `MCPManager._token_file` / `_oauth`): токены в приватном файле, одноразовый слушатель
 * переадресации на `127.0.0.1`, открытие браузера и `OAuthClientProvider` SDK v2.
 */
import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { userStateDir } from "../platform/paths.ts";
import { spawnDetached } from "../platform/process.ts";
import { pyRepr } from "../policy/pystr.ts";
import { McpConfigError } from "./config.ts";

const IS_WIN = process.platform === "win32";

export type TokenData = {
  tokens?: StoredOAuthTokens;
  client_info?: StoredOAuthClientInformation;
  /** Получатель OAuth может отличаться от адреса транспорта. */
  oauthResource?: string;
  expiresAt?: number;
  session?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** OAuth-токены и регистрация клиента одного сервера — приватный JSON-файл (0600). */
export class FileTokenStorage {
  constructor(readonly path: string) {}

  /** Содержимое файла; нет файла или он битый — пусто. */
  load(): TokenData {
    try {
      const data: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return isRecord(data) ? (data as TokenData) : {};
    } catch {
      return {};
    }
  }

  /**
   * Файл создаётся (или усекается) сразу с правами 0600 и затем `fchmod` — режим `open`
   * не действует на существующий файл; токены ни на миг не лежат в файле шире 0600.
   */
  save(data: TokenData): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const payload = Buffer.from(JSON.stringify(data), "utf8");
    const fd = openSync(this.path, "w", 0o600);
    try {
      if (!IS_WIN) fchmodSync(fd, 0o600);
      let offset = 0;
      while (offset < payload.length) offset += writeSync(fd, payload, offset);
    } finally {
      closeSync(fd);
    }
  }

  tokens(): StoredOAuthTokens | undefined {
    const tokens = this.load().tokens;
    return isRecord(tokens) && typeof tokens.access_token === "string" ? tokens : undefined;
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    this.save({ ...this.load(), tokens });
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    const info = this.load().client_info;
    return isRecord(info) && typeof info.client_id === "string" ? info : undefined;
  }

  saveClientInformation(info: StoredOAuthClientInformation): void {
    this.save({ ...this.load(), client_info: info });
  }

  /** Забыть токены, регистрацию или всё (сервер сказал, что они недействительны). */
  clear(what: "tokens" | "client" | "all"): void {
    const data = this.load();
    if (what !== "client") delete data.tokens;
    if (what !== "tokens") delete data.client_info;
    this.save(data);
  }
}

/** Файл токенов сервера `name` в `dir`; имя, выводящее из каталога, — `McpConfigError`. */
export function tokenFile(dir: string, name: string): string {
  const refuse = () =>
    new McpConfigError(`MCP server name ${pyRepr(name)} cannot name a token file`);
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
    throw refuse();
  }
  const path = join(dir, `${name}.json`);
  if (dirname(resolve(path)) !== resolve(dir)) throw refuse();
  return path;
}

export interface CallbackListener {
  /** `http://127.0.0.1:<port>/callback`. */
  redirectUri: string;
  /** Параметры callback с `code`; `error` — `McpConfigError("authorisation denied: …")`. */
  result: Promise<URLSearchParams>;
  /** Закрыть слушатель; неразрешённый `result` отклоняется. */
  close(): void;
}

const DONE = "Luna: authorisation finished, you can close this tab.";
const FAILED = "Luna: authorisation failed.";

/**
 * Одноразовый слушатель переадресации OAuth на `127.0.0.1:0`, путь `/callback`. Первый запрос
 * с `code` или `error` разрешает `result` и закрывает порт; прочие запросы его не трогают.
 */
export async function callbackListener(): Promise<CallbackListener> {
  let settle: { ok(p: URLSearchParams): void; fail(e: Error): void } | undefined;
  const result = new Promise<URLSearchParams>((ok, fail) => {
    settle = { ok, fail };
  });
  result.catch(() => {});
  let done = false;
  const server = createServer((req, res) => {
    const url = URL.parse(req.url ?? "/", "http://127.0.0.1");
    if (url?.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return;
    }
    const query = new URLSearchParams(url.search);
    const body = query.has("code") ? DONE : FAILED;
    res
      .writeHead(200, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" })
      .end(body);
    if (done) return;
    if (query.has("code")) {
      finish(() => settle?.ok(query));
    } else if (query.has("error")) {
      const detail = query.get("error_description") || query.get("error");
      finish(() => settle?.fail(new McpConfigError(`authorisation denied: ${detail}`)));
    }
  });
  const finish = (action: () => void) => {
    if (done) return;
    done = true;
    action();
    server.close();
    server.closeAllConnections();
  };
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => ok());
  });
  const { port } = server.address() as AddressInfo;
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    result,
    close: () => finish(() => settle?.fail(new McpConfigError("authorisation cancelled"))),
  };
}

export interface OpenBrowserDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Запуск argv без shell; по умолчанию — отсоединённый процесс. */
  spawn?: (argv: readonly string[], env: Record<string, string>) => void;
}

// Только поиск программы, профиль ОС и графический сеанс. В том числе исключаем
// BROWSER, переменные загрузчика и произвольно названные секреты сервера.
const openerVariables = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_TYPE",
  "XDG_DATA_DIRS",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "SYSTEMROOT",
  "WINDIR",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
]);

function spawnOpener(argv: readonly string[], env: Record<string, string>): void {
  spawnDetached(argv, {
    cwd: tmpdir(),
    env,
    logPath: join(userStateDir(process.env), "browser.log"),
  });
}

/**
 * Открыть `url` в браузере: только `http:`/`https:` (иначе `McpConfigError`, ничего не
 * запускается). macOS — `open`, Windows — `rundll32 url.dll,FileProtocolHandler`, прочие —
 * `xdg-open`; без shell.
 */
export function openBrowser(url: string, deps: OpenBrowserDeps = {}): void {
  let scheme = "";
  try {
    scheme = new URL(url).protocol;
  } catch {
    // не URL
  }
  if (scheme !== "http:" && scheme !== "https:") {
    throw new McpConfigError(`refusing to open ${pyRepr(scheme || url)} in a browser`);
  }
  const platform = deps.platform ?? process.platform;
  const argv =
    platform === "darwin"
      ? ["open", url]
      : platform === "win32"
        ? ["rundll32", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(deps.env ?? process.env)) {
    if (
      value !== undefined &&
      openerVariables.has(platform === "win32" ? name.toUpperCase() : name)
    )
      env[name] = value;
  }
  (deps.spawn ?? spawnOpener)(argv, env);
}

export interface LunaOAuthOptions {
  /** URL MCP-сервера; хвост `/mcp` отбрасывается (Python `server_url`). */
  serverUrl: string;
  redirectUri: string;
  scope?: string | undefined;
  storage: Pick<
    FileTokenStorage,
    "tokens" | "saveTokens" | "clientInformation" | "saveClientInformation" | "clear"
  >;
  validateDiscovery?: (state: OAuthDiscoveryState) => void;
  /** Отправить пользователя по ссылке авторизации (предупреждение + браузер). */
  redirect: (url: URL) => void;
}

/**
 * `OAuthClientProvider` Luna: токены и регистрация — в {@link FileTokenStorage}; PKCE
 * verifier, `state` и discovery — в памяти (живут один вход).
 */
export class LunaOAuthProvider implements OAuthClientProvider {
  readonly serverUrl: string;
  private verifier: string | undefined;
  private discovery: OAuthDiscoveryState | undefined;
  private lastState: string | undefined;

  constructor(private readonly opts: LunaOAuthOptions) {
    this.serverUrl = opts.serverUrl.endsWith("/mcp")
      ? opts.serverUrl.slice(0, -"/mcp".length)
      : opts.serverUrl;
  }

  get redirectUrl(): string {
    return this.opts.redirectUri;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Luna",
      redirect_uris: [this.opts.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(this.opts.scope !== undefined ? { scope: this.opts.scope } : {}),
    };
  }

  state(): string {
    this.lastState = randomUUID();
    return this.lastState;
  }

  /** SDK не сверяет `state`: callback с чужим `state` — `McpConfigError`. */
  checkCallback(params: URLSearchParams): void {
    const state = this.lastState;
    this.lastState = undefined;
    if (
      state === undefined ||
      params.getAll("state").length !== 1 ||
      params.get("state") !== state ||
      params.getAll("code").length !== 1 ||
      !params.get("code") ||
      params.has("error") ||
      params.getAll("iss").length > 1
    ) {
      throw new McpConfigError("authorisation failed: state mismatch");
    }
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.opts.storage.clientInformation();
  }

  saveClientInformation(info: StoredOAuthClientInformation): void {
    this.opts.storage.saveClientInformation(info);
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.opts.storage.tokens();
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    this.opts.storage.saveTokens(tokens);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.opts.redirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (this.verifier === undefined) throw new McpConfigError("no PKCE code verifier saved");
    return this.verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.opts.validateDiscovery?.(state);
    this.discovery = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovery;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    if (scope === "all" || scope === "discovery") this.discovery = undefined;
    if (scope === "all" || scope === "client" || scope === "tokens") this.opts.storage.clear(scope);
  }
}
