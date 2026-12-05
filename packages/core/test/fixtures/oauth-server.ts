/**
 * Поддельный authorization server + защищённый streamable-HTTP MCP на `127.0.0.1:0` (без SDK):
 *
 * - `/mcp` — без верного `Authorization: Bearer …` отвечает 401 с `resource_metadata`;
 *   с ним — как `mcp-http-server.ts` (инструменты из `mcp-tools.ts`);
 * - `/.well-known/oauth-protected-resource[/mcp]` — RFC 9728;
 * - `/.well-known/oauth-authorization-server` — RFC 8414 (issuer = origin);
 * - `/register` — dynamic client registration (тела запросов — `registrations`);
 * - `/authorize` — 302 на `redirect_uri` с `code`/`state` (`deny` — с `error=access_denied`);
 * - `/token` — `authorization_code` (проверка PKCE S256) и `refresh_token`.
 */
import { createHash, randomUUID } from "node:crypto";
import { handleRpc, type Json } from "./mcp-tools.ts";

export interface OAuthFixture {
  url: string;
  origin: string;
  /** Тела запросов `/register`. */
  registrations: Json[];
  /** `grant_type` каждого успешного запроса `/token`. */
  grants: string[];
  /** Сколько раз открывали `/authorize`. */
  authorizeCount(): number;
  /** Отозвать все access-токены (refresh-токены остаются). */
  revokeAccess(): void;
  /** Origin authorization server (`separateAs` — второй порт). */
  asOrigin: string;
  /** Заголовки запросов к MCP-серверу (`origin`) и к отдельному AS (`asOrigin`). */
  mcpHeaders: Headers[];
  asHeaders: Headers[];
  stop(): Promise<void>;
}

export interface OAuthFixtureOptions {
  /** `/authorize` отказывает: `error=access_denied`. */
  deny?: boolean;
  /** Authorization server — на втором порту (другой origin). */
  separateAs?: boolean;
}

const b64url = (data: Buffer) => data.toString("base64url");

export function startOAuthServer(opts: OAuthFixtureOptions = {}): OAuthFixture {
  const registrations: Json[] = [];
  const grants: string[] = [];
  const access = new Set<string>();
  const refresh = new Set<string>();
  const codes = new Map<string, { challenge: string; redirectUri: string }>();
  let authorizations = 0;

  const issue = (): Json => {
    const accessToken = randomUUID();
    const refreshToken = randomUUID();
    access.add(accessToken);
    refresh.add(refreshToken);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refreshToken,
    };
  };

  const mcpHeaders: Headers[] = [];
  const asHeaders: Headers[] = [];
  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/mcp") {
      const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/iu, "") ?? "";
      if (!access.has(bearer)) {
        return new Response("unauthorised", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      if (req.method === "GET") return new Response(null, { status: 405 });
      if (req.method === "DELETE") return new Response(null, { status: 200 });
      const msg = (await req.json()) as Json;
      const out = await handleRpc(msg, { noInitialize: false });
      if (msg.id === undefined || msg.method === undefined) {
        return new Response(null, { status: 202 });
      }
      return Response.json(out);
    }
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [asOrigin] });
    }
    if (path.startsWith("/.well-known/oauth-authorization-server")) {
      return Response.json({
        issuer: asOrigin,
        authorization_endpoint: `${asOrigin}/authorize`,
        token_endpoint: `${asOrigin}/token`,
        registration_endpoint: `${asOrigin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (path === "/register" && req.method === "POST") {
      const body = (await req.json()) as Json;
      registrations.push(body);
      return Response.json(
        {
          ...body,
          client_id: `client-${registrations.length}`,
          token_endpoint_auth_method: "none",
        },
        { status: 201 },
      );
    }
    if (path === "/authorize") {
      authorizations++;
      const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
      const state = url.searchParams.get("state");
      if (opts.deny) {
        redirect.searchParams.set("error", "access_denied");
        redirect.searchParams.set("error_description", "the user said no");
      } else {
        const code = randomUUID();
        codes.set(code, {
          challenge: url.searchParams.get("code_challenge") ?? "",
          redirectUri: redirect.href,
        });
        redirect.searchParams.set("code", code);
      }
      if (state !== null) redirect.searchParams.set("state", state);
      return new Response(null, { status: 302, headers: { Location: redirect.href } });
    }
    if (path === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      const grant = form.get("grant_type") ?? "";
      if (grant === "authorization_code") {
        const entry = codes.get(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const challenge = b64url(createHash("sha256").update(verifier).digest());
        if (!entry || entry.challenge !== challenge) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        codes.delete(form.get("code") ?? "");
        grants.push(grant);
        return Response.json(issue());
      }
      if (grant === "refresh_token") {
        const token = form.get("refresh_token") ?? "";
        if (!refresh.delete(token)) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        grants.push(grant);
        return Response.json(issue());
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    return new Response("not found", { status: 404 });
  };
  const serve = (log: Headers[]) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(req) {
        log.push(req.headers);
        return handle(req);
      },
    });
  const server = serve(mcpHeaders);
  const asServer = opts.separateAs ? serve(asHeaders) : undefined;
  const origin = `http://127.0.0.1:${server.port}`;
  const asOrigin = asServer ? `http://127.0.0.1:${asServer.port}` : origin;
  return {
    url: `${origin}/mcp`,
    origin,
    registrations,
    grants,
    authorizeCount: () => authorizations,
    revokeAccess: () => access.clear(),
    asOrigin,
    mcpHeaders,
    asHeaders,
    async stop() {
      await server.stop(true);
      await asServer?.stop(true);
    },
  };
}

/**
 * Браузер-заглушка: «переходит» по ссылке авторизации, не следуя переадресации сам, и
 * открывает `Location` (callback слушателя Luna). Ошибки — в `errors`.
 */
export function fakeBrowser(): {
  open: (url: string) => void;
  opened: string[];
  errors: unknown[];
} {
  const opened: string[] = [];
  const errors: unknown[] = [];
  return {
    opened,
    errors,
    open(url) {
      opened.push(url);
      void (async () => {
        const res = await fetch(url, { redirect: "manual" });
        const location = res.headers.get("location");
        if (!location) throw new Error(`no redirect from ${url}`);
        await (await fetch(location)).text();
      })().catch((err) => errors.push(err));
    },
  };
}
