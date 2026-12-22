/** OAuth на границе AuthProvider SDK. Браузер и listener нужны только для явного входа. */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type AuthProvider,
  auth,
  extractWWWAuthenticateParams,
  type OAuthDiscoveryState,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { withFileLockAsync } from "../platform/filelock.ts";
import {
  type ConnectionIdentity,
  connectionKey,
  credentialPath,
  forgetConnection,
  stopConnections,
  watchConnection,
} from "./identity.ts";
import { callbackListener, FileTokenStorage, LunaOAuthProvider, type TokenData } from "./oauth.ts";
import { assertTarget, type PluginPolicy, PluginPolicyError } from "./policy.ts";

export class LoginError extends Error {}

// https://support.atlassian.com/rovo/kb/mcp-v2-oauth-required-base-scopes-for-custom-clients/
const rovoEndpoint = "https://mcp.atlassian.com/v2/mcp";
const rovoBase = ["read:me", "read:account", "offline_access"];
const rovoSearch = [
  "read:jira:agent-interface",
  "search:jira:agent-interface",
  "read:confluence:agent-interface",
  "search:confluence:agent-interface",
];

function requestedScopes(identity: ConnectionIdentity, challenge?: string): string | undefined {
  let scopes = identity.scopes;
  if (identity.resource === rovoEndpoint) {
    // Явный список заменяет набор продуктов магазина. Запрос сервера не даёт
    // ему права расширять список, например добавлять запись в Jira.
    scopes = [...new Set([...rovoBase, ...(scopes?.length ? scopes : rovoSearch)])];
  }
  if (scopes?.length && challenge?.split(/\s+/).some((s) => s && !scopes.includes(s)))
    throw new LoginError("Для входа требуются другие права.");
  return scopes?.join(" ");
}

interface LoginOptions {
  identity: ConnectionIdentity;
  tokenDir: string;
  policy: PluginPolicy;
  interactive: boolean;
  deferLogin: boolean;
  signal: AbortSignal;
  fetch: typeof fetch;
  open: (url: URL) => void;
  stop: () => void;
}

function validAccess(data: TokenData): string | undefined {
  return data.expiresAt !== undefined && data.expiresAt <= Date.now()
    ? undefined
    : data.tokens?.access_token;
}

function confirmedKey(id: ConnectionIdentity, data: TokenData): string {
  const issuer = data.tokens?.issuer;
  const clientId = data.client_info?.client_id;
  if (
    !issuer ||
    !clientId ||
    data.client_info?.issuer !== issuer ||
    (id.issuer && new URL(issuer).href !== new URL(id.issuer).href) ||
    (id.clientId && id.clientId !== clientId)
  )
    throw new LoginError("Изменился сервер входа или клиент. Войдите заново.");
  return connectionKey({
    ...id,
    issuer,
    clientId,
    scopes: data.tokens?.scope?.split(/\s+/) ?? id.scopes ?? [],
  });
}

/** До успешного обмена кода вся новая регистрация остаётся в памяти. */
function pending(data: TokenData): LunaStorage {
  return {
    tokens: () => data.tokens,
    clientInformation: () => data.client_info,
    saveClientInformation: (info) => {
      data.client_info = info;
    },
    saveTokens: (tokens) => {
      data.tokens = tokens;
      if (typeof tokens.expires_in === "number")
        data.expiresAt = Date.now() + tokens.expires_in * 1000;
      else delete data.expiresAt;
    },
    clear: (what) => {
      if (what !== "client") delete data.tokens;
      if (what !== "tokens") delete data.client_info;
    },
  };
}
type LunaStorage = ConstructorParameters<typeof LunaOAuthProvider>[0]["storage"];

function bindingPath(identity: ConnectionIdentity, dir: string): string {
  return resolve(dir, `${connectionKey(identity)}.binding`);
}

function generation(session: string) {
  return createHash("sha256").update(session).digest("hex");
}

function readBinding(identity: ConnectionIdentity, dir: string) {
  try {
    const key = readFileSync(bindingPath(identity, dir), "utf8");
    const data = new FileTokenStorage(credentialPath(dir, key)).load();
    const session = data.session;
    if (typeof session === "string" && session && confirmedKey(identity, data) === key)
      return { key, data, session };
  } catch {
    // Удалённая или повреждённая привязка не даёт доступа.
  }
}

/** Отпечаток входа стабилен при обновлении токена, в том числе после истечения access_token. */
export function loginGeneration(identity: ConnectionIdentity, dir: string) {
  const binding = readBinding(identity, dir);
  return binding && generation(binding.session);
}

/** Выход по исходной привязке, даже когда ни одного менеджера больше нет. */
export async function forgetIdentity(
  identity: ConnectionIdentity,
  tokenDir: string,
): Promise<void> {
  const index = bindingPath(identity, tokenDir);
  stopConnections(index);
  await withFileLockAsync(`${index}.lock`, async () => {
    let key: string;
    try {
      key = readFileSync(index, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    if (/^[a-f0-9]{64}$/.test(key)) await forgetConnection(key, tokenDir);
    rmSync(index, { force: true });
  });
}

export class ConnectionLogin implements AuthProvider {
  private readonly index: string;
  private session: string | undefined;
  private currentKey?: string;
  private lastToken: string | undefined;
  private canOpen: boolean;
  private staged: TokenData | undefined;

  /** Новый вход доступен только временному транспорту до последней страницы tools/list. */
  async publish(): Promise<void> {
    const data = this.staged;
    if (!data) return;
    await withFileLockAsync(`${this.index}.lock`, async () => {
      this.opts.signal.throwIfAborted();
      const key = confirmedKey(this.opts.identity, data);
      if (this.session) this.read();
      else {
        const current = this.read();
        if (current.session) throw new LoginError("Привязка изменилась. Подключитесь заново.");
      }
      this.save(key, data);
      this.staged = undefined;
    });
  }

  private save(key: string, data: TokenData) {
    if (!data.session) {
      // Новый обмен кода. Прежняя привязка уже сверена под блокировкой.
      data.session = randomUUID();
      this.session = undefined;
    }
    this.bind(key, data.session);
    new FileTokenStorage(credentialPath(this.opts.tokenDir, key)).save(data);
    writeFileSync(this.index, key, { mode: 0o600 });
  }
  constructor(private readonly opts: LoginOptions) {
    this.index = bindingPath(opts.identity, opts.tokenDir);
    watchConnection(this.index, opts.stop, opts.signal);
    this.canOpen = opts.interactive;
  }
  get key() {
    return this.currentKey;
  }

  private bind(key: string, session: string) {
    if (this.currentKey === key && this.session === session) return;
    if (this.session) throw new LoginError("Привязка изменилась. Подключитесь заново.");
    this.currentKey = key;
    this.session = session;
    watchConnection(credentialPath(this.opts.tokenDir, key), this.opts.stop, this.opts.signal);
  }

  private read(): TokenData {
    this.opts.signal.throwIfAborted();
    const { identity, tokenDir } = this.opts;
    const binding = readBinding(identity, tokenDir);
    if (
      identity.expectedLogin !== undefined &&
      (!binding || generation(binding.session) !== identity.expectedLogin)
    )
      throw new LoginError("Вход изменился. Проверьте разрешение профиля.");
    if (binding) {
      this.bind(binding.key, binding.session);
      return binding.data;
    }
    if (this.session) throw new LoginError("Доступ отключён. Войдите заново.");
    return {};
  }

  /** После установления соединения повторный интерактивный вход не допускается. */
  markConnected(): void {
    this.canOpen = false;
  }

  async token(): Promise<string | undefined> {
    const data = this.staged ?? this.read();
    this.lastToken = validAccess(data);
    // Без авторизации tools/list может вернуть гостевой набор, а tools/call
    // нельзя повторять после 401. Обновляем вход до обоих запросов.
    if (data.tokens && !this.lastToken && (data.tokens.refresh_token || !this.canOpen)) {
      await this.authorize();
      this.lastToken = validAccess(this.staged ?? this.read());
      if (!this.lastToken) throw new UnauthorizedError();
    }
    return this.lastToken;
  }

  async onUnauthorized({
    response,
  }: Parameters<NonNullable<AuthProvider["onUnauthorized"]>>[0]): Promise<void> {
    await this.authorize(extractWWWAuthenticateParams(response));
  }

  /** Открытый tools/list сам по себе не подтверждает вход. */
  get authenticated(): boolean {
    return !!this.lastToken && this.lastToken === validAccess(this.staged ?? this.read());
  }

  async authorize(challenge: ReturnType<typeof extractWWWAuthenticateParams> = {}): Promise<void> {
    if (this.staged) throw new UnauthorizedError();
    const seen = this.lastToken;
    await withFileLockAsync(
      `${this.index}.lock`,
      async () => {
        const data = this.read();
        if (validAccess(data) && validAccess(data) !== seen) return;
        if (!this.canOpen && !data.tokens?.refresh_token) throw new UnauthorizedError();
        const { identity, signal, policy } = this.opts;
        if (challenge.resourceMetadataUrl)
          assertTarget(policy, "oauth", challenge.resourceMetadataUrl);
        const requested = requestedScopes(identity, challenge.scope);
        const listener = this.canOpen ? await callbackListener() : undefined;
        const close = () => listener?.close();
        signal.addEventListener("abort", close, { once: true });
        try {
          signal.throwIfAborted();
          const provider = new LunaOAuthProvider({
            serverUrl: identity.resource,
            redirectUri: listener?.redirectUri ?? "http://127.0.0.1/callback",
            scope: requested,
            storage: pending(data),
            validateDiscovery: (state) => this.checkDiscovery(state, data),
            redirect: (url) => {
              signal.throwIfAborted();
              if (!this.canOpen || !listener) throw new UnauthorizedError();
              this.canOpen = false;
              assertTarget(policy, "oauth", url);
              this.opts.open(url);
            },
          });
          const scope = requested || challenge.scope;
          const options = {
            serverUrl: identity.resource,
            ...(scope ? { scope } : {}),
            ...(challenge.resourceMetadataUrl
              ? { resourceMetadataUrl: challenge.resourceMetadataUrl }
              : {}),
            fetchFn: this.opts.fetch,
          };
          const previousScope = data.tokens?.scope;
          const status = await auth(provider, options);
          // При обновлении без изменения прав сервер может опустить scope.
          if (
            status === "AUTHORIZED" &&
            previousScope &&
            data.tokens &&
            data.tokens.scope === undefined
          )
            data.tokens.scope = previousScope;
          if (status === "REDIRECT") {
            if (!listener) throw new UnauthorizedError();
            const params = await listener.result.catch(() => {
              throw new LoginError("authorisation denied");
            });
            provider.checkCallback(params);
            signal.throwIfAborted();
            const iss = params.get("iss");
            if (
              (await auth(provider, {
                ...options,
                authorizationCode: params.get("code") as string,
                ...(iss !== null ? { iss } : {}),
              })) !== "AUTHORIZED"
            )
              throw new UnauthorizedError();
          }
          signal.throwIfAborted();
          if (identity.resource === rovoEndpoint && data.tokens?.scope) {
            const allowed = new Set(requested?.split(" "));
            if (data.tokens.scope.split(/\s+/).some((s) => s && !allowed.has(s)))
              throw new LoginError("Сервис выдал права сверх запрошенных.");
          }
          const key = confirmedKey(identity, data);
          if (!validAccess(data)) throw new UnauthorizedError();
          if (this.session) this.read();
          if (status === "REDIRECT") delete data.session;
          if (this.opts.deferLogin && status === "REDIRECT") this.staged = data;
          else this.save(key, data);
        } catch (err) {
          if (
            err instanceof LoginError ||
            err instanceof UnauthorizedError ||
            err instanceof PluginPolicyError
          )
            throw err;
          if (err instanceof Error && err.message.startsWith("refusing to open"))
            throw new LoginError("refusing to open browser");
          if (err instanceof Error && /registration|register|client metadata/i.test(err.message))
            throw new LoginError("Сервис не поддерживает автоматическую регистрацию клиента.");
          throw new LoginError("Не удалось подтвердить вход MCP.");
        } finally {
          signal.removeEventListener("abort", close);
          close();
        }
      },
      { staleMs: 300000 },
    );
  }

  private checkDiscovery(state: OAuthDiscoveryState, data: TokenData): void {
    const meta = state.authorizationServerMetadata;
    const issuer = new URL(meta?.issuer ?? state.authorizationServerUrl);
    const expected = data.tokens?.issuer ?? this.opts.identity.issuer;
    const endpoint = new URL(this.opts.identity.resource).href;
    const resource = state.resourceMetadata?.resource ?? endpoint;
    // Только документированная пара Notion. Не распространяем разрешение на
    // родительские пути других MCP, даже если SDK допускает общий origin.
    const notion =
      endpoint === "https://mcp.notion.com/mcp" &&
      (resource === "https://mcp.notion.com" || resource === "https://mcp.notion.com/");
    const audience = new URL(resource).href;
    if (
      (expected && new URL(expected).href !== issuer.href) ||
      (audience !== endpoint && !notion) ||
      (data.oauthResource !== undefined && data.oauthResource !== audience) ||
      (data.tokens && !data.oauthResource && audience !== endpoint)
    ) {
      throw new LoginError("Ресурс или сервер входа изменился.");
    }
    data.oauthResource = audience;
    if (!data.client_info && (!this.canOpen || !meta?.registration_endpoint)) {
      throw new LoginError("Сервис не поддерживает автоматическую регистрацию клиента.");
    }
  }
}
