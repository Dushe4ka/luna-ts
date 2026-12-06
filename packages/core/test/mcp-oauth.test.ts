import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerSpec } from "@luna/core";
import {
  callbackListener,
  FileTokenStorage,
  LunaOAuthProvider,
  McpConfigError,
  McpManager,
  openBrowser,
  originHeaders,
  pyRepr,
  toAbsPath,
  tokenFile,
} from "@luna/core";
import { startMcpHttpServer } from "./fixtures/mcp-http-server.ts";
import { fakeBrowser, startOAuthServer } from "./fixtures/oauth-server.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-oauth-")));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
let dirs = 0;
const freshDir = () => join(root, `d${++dirs}`);

const POSIX = process.platform !== "win32";
const mode = (path: string) => statSync(path).mode & 0o777;

function portOf(uri: string): number {
  return Number(new URL(uri).port);
}

function refused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}

function manager(
  servers: Record<string, McpServerSpec>,
  opts: Partial<ConstructorParameters<typeof McpManager>[1]> = {},
): McpManager {
  return new McpManager(servers, {
    cwd: toAbsPath(root),
    env: process.env,
    openBrowser: () => {
      throw new Error("no browser in this test");
    },
    onWarn: () => {},
    ...opts,
  });
}

describe("FileTokenStorage", () => {
  test("round trip; the file is 0600", () => {
    const path = join(freshDir(), "tok", "srv.json");
    const storage = new FileTokenStorage(path);
    expect(storage.tokens()).toBeUndefined();
    storage.saveTokens({ access_token: "a", token_type: "Bearer" });
    const again = new FileTokenStorage(path);
    expect(again.tokens()?.access_token).toBe("a");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      tokens: { access_token: "a", token_type: "Bearer" },
    });
    if (POSIX) expect(mode(path)).toBe(0o600);
  });

  test("client info sits next to the tokens", () => {
    const path = join(freshDir(), "srv.json");
    const storage = new FileTokenStorage(path);
    storage.saveTokens({ access_token: "a", token_type: "Bearer" });
    storage.saveClientInformation({ client_id: "c1", redirect_uris: ["http://x/callback"] });
    expect(storage.clientInformation()?.client_id).toBe("c1");
    expect(storage.tokens()?.access_token).toBe("a");
    storage.clear("tokens");
    expect(storage.tokens()).toBeUndefined();
    expect(storage.clientInformation()?.client_id).toBe("c1");
  });

  test.skipIf(!POSIX)("an existing loose file is tightened to 0600", () => {
    const dir = freshDir();
    const path = join(dir, "srv.json");
    new FileTokenStorage(join(dir, "other.json")).saveTokens({
      access_token: "x",
      token_type: "Bearer",
    });
    writeFileSync(path, "{}");
    chmodSync(path, 0o644);
    new FileTokenStorage(path).saveTokens({ access_token: "a", token_type: "Bearer" });
    expect(mode(path)).toBe(0o600);
  });

  test("a broken file reads as empty", () => {
    const dir = freshDir();
    const path = join(dir, "srv.json");
    new FileTokenStorage(path).saveTokens({ access_token: "a", token_type: "Bearer" });
    writeFileSync(path, "{not json");
    const storage = new FileTokenStorage(path);
    expect(storage.tokens()).toBeUndefined();
    expect(storage.clientInformation()).toBeUndefined();
    writeFileSync(path, "[1, 2]");
    expect(storage.tokens()).toBeUndefined();
  });
});

describe("tokenFile", () => {
  test.each(["../escape", "a/b", "/abs", "..", ".", "", "a\\b", "../x"])(
    "server name %p cannot name a token file",
    (name) => {
      expect(() => tokenFile(root, name)).toThrow(McpConfigError);
      expect(() => tokenFile(root, name)).toThrow(
        `MCP server name ${pyRepr(name)} cannot name a token file`,
      );
    },
  );

  test("an ordinary name stays in the dir", () => {
    expect(tokenFile(root, "github")).toBe(join(root, "github.json"));
  });

  test("the manager refuses the name before any network", async () => {
    const mgr = manager({ "../x": { type: "http", url: "http://127.0.0.1:9/mcp", oauth: true } });
    expect(await mgr.start()).toEqual([]);
    expect(mgr.status()["../x"]).toBe("failed: MCP server name '../x' cannot name a token file");
    await mgr.close();
  });
});

describe("callbackListener", () => {
  test("code: success page, params, then the port is closed", async () => {
    const listener = await callbackListener();
    expect(listener.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/u);
    const res = await fetch(`${listener.redirectUri}?code=abc&state=s1`);
    expect(await res.text()).toBe("Luna: authorisation finished, you can close this tab.");
    const params = await listener.result;
    expect(params.get("code")).toBe("abc");
    expect(params.get("state")).toBe("s1");
    expect(await refused(portOf(listener.redirectUri))).toBe(true);
  });

  test("error: failure page, `authorisation denied: <description|error>`", async () => {
    const listener = await callbackListener();
    const res = await fetch(`${listener.redirectUri}?error=access_denied`);
    expect(await res.text()).toBe("Luna: authorisation failed.");
    await expect(listener.result).rejects.toThrow(
      new McpConfigError("authorisation denied: access_denied"),
    );
    await listener.result.catch(() => {});
    expect(await refused(portOf(listener.redirectUri))).toBe(true);

    const second = await callbackListener();
    await (await fetch(`${second.redirectUri}?error=x&error_description=no%20way`)).text();
    await expect(second.result).rejects.toThrow("authorisation denied: no way");
    await second.result.catch(() => {});
  });

  test("a request without code or error does not settle it", async () => {
    const listener = await callbackListener();
    const res = await fetch(`${listener.redirectUri}?foo=1`);
    expect(await res.text()).toBe("Luna: authorisation failed.");
    let settled = false;
    listener.result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Bun.sleep(50);
    expect(settled).toBe(false);
    listener.close();
    await listener.result.catch(() => {});
    expect(await refused(portOf(listener.redirectUri))).toBe(true);
  });
});

describe("openBrowser", () => {
  test.each([
    ["darwin", ["open", "https://a.example/x?y=1&z=2"]],
    ["linux", ["xdg-open", "https://a.example/x?y=1&z=2"]],
    ["win32", ["rundll32", "url.dll,FileProtocolHandler", "https://a.example/x?y=1&z=2"]],
  ] as const)("%s argv", (platform, argv) => {
    const calls: (readonly string[])[] = [];
    openBrowser("https://a.example/x?y=1&z=2", { platform, spawn: (a) => calls.push(a) });
    expect(calls).toEqual([argv]);
  });

  test.each(["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "not a url"])(
    "%p is never opened",
    (url) => {
      const calls: (readonly string[])[] = [];
      expect(() => openBrowser(url, { platform: "linux", spawn: (a) => calls.push(a) })).toThrow(
        McpConfigError,
      );
      expect(calls).toEqual([]);
    },
  );
});

describe("LunaOAuthProvider", () => {
  test("client metadata, scope and server url without /mcp", () => {
    const provider = new LunaOAuthProvider({
      serverUrl: "https://srv.example/api/mcp",
      redirectUri: "http://127.0.0.1:5/callback",
      scope: "read write",
      storage: new FileTokenStorage(join(freshDir(), "p.json")),
      redirect: () => {},
    });
    expect(provider.serverUrl).toBe("https://srv.example/api");
    expect(provider.redirectUrl).toBe("http://127.0.0.1:5/callback");
    expect(provider.clientMetadata).toEqual({
      client_name: "Luna",
      redirect_uris: ["http://127.0.0.1:5/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "read write",
    });
  });

  test("a callback with a foreign state is refused", async () => {
    const provider = new LunaOAuthProvider({
      serverUrl: "https://srv.example/mcp",
      redirectUri: "http://127.0.0.1:5/callback",
      storage: new FileTokenStorage(join(freshDir(), "p.json")),
      redirect: () => {},
    });
    const state = await provider.state();
    expect(() => provider.checkCallback(new URLSearchParams({ code: "c", state }))).not.toThrow();
    expect(() =>
      provider.checkCallback(new URLSearchParams({ code: "c", state: "other" })),
    ).toThrow(McpConfigError);
  });
});

describe("originHeaders", () => {
  function recorder() {
    const seen: Headers[] = [];
    const base = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      for (const [k, v] of new Headers(init?.headers)) headers.set(k, v);
      seen.push(headers);
      return new Response("ok");
    }) as typeof fetch;
    return { seen, base };
  }

  test("added only on the server origin, never over the SDK's own headers; foreign untouched", async () => {
    const { seen, base } = recorder();
    const wrapped = originHeaders(base, "https://mcp.example", {
      Authorization: "Bearer mine",
      Accept: "text/plain",
      "Content-Type": "text/plain",
    });
    await wrapped("https://mcp.example/mcp", {
      headers: {
        authorization: "Bearer sdk",
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
    });
    await wrapped(new Request("https://mcp.example/mcp"));
    await wrapped("https://as.example/token", { headers: { authorization: "Basic sdk" } });
    await wrapped(new Request("https://as.example/token"));
    // заголовки SDK (OAuth Authorization, Accept, Content-Type) побеждают — как в Python
    expect(seen[0]?.get("authorization")).toBe("Bearer sdk");
    expect(seen[0]?.get("accept")).toBe("application/json, text/event-stream");
    expect(seen[0]?.get("content-type")).toBe("application/json");
    expect(seen[1]?.get("authorization")).toBe("Bearer mine");
    expect(seen[1]?.get("accept")).toBe("text/plain");
    expect(seen[2]?.get("authorization")).toBe("Basic sdk");
    expect(seen[3]?.get("authorization")).toBeNull();
  });

  test("case-variant duplicates: one deterministic value on the server, nothing elsewhere", async () => {
    const { seen, base } = recorder();
    const wrapped = originHeaders(base, "https://mcp.example", { "X-Key": "a", "x-key": "b" });
    await wrapped("https://mcp.example/mcp", { headers: { "X-KEY": "sdk" } });
    await wrapped("https://mcp.example/mcp", {});
    await wrapped("https://as.example/token", {});
    expect(seen[0]?.get("x-key")).toBe("sdk");
    expect(seen[1]?.get("x-key")).toBe("b");
    expect(seen[2]?.get("x-key")).toBeNull();
  });
});

describe("McpManager with OAuth", () => {
  test("first login via the browser, then tokens from the 0600 file without it", async () => {
    const as = startOAuthServer();
    const tokenDir = freshDir();
    const browser = fakeBrowser();
    const warnings: string[] = [];
    try {
      const spec = { type: "http", url: as.url, oauth: true, scope: "mcp" };
      const first = manager(
        { srv: spec },
        { tokenDir, openBrowser: browser.open, onWarn: (t) => warnings.push(t) },
      );
      const tools = await first.start();
      expect(first.status()).toEqual({ srv: "connected" });
      expect(tools.map((t) => t.name)).toContain("srv_echo");
      expect(browser.opened).toHaveLength(1);
      expect(browser.errors).toEqual([]);
      expect(warnings).toEqual([
        `MCP server 'srv' needs authorisation; opening ${browser.opened[0]}`,
      ]);
      const opened = new URL(browser.opened[0] ?? "");
      expect(opened.origin).toBe(as.origin);
      expect(opened.searchParams.get("scope")).toBe("mcp");
      expect(as.registrations[0]).toMatchObject({
        client_name: "Luna",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "mcp",
      });
      const file = join(tokenDir, "srv.json");
      const saved = JSON.parse(readFileSync(file, "utf8"));
      expect(saved.tokens.access_token).toBeString();
      expect(saved.client_info.client_id).toBe("client-1");
      if (POSIX) expect(mode(file)).toBe(0o600);
      await first.close();

      const second = manager({ srv: spec }, { tokenDir, onWarn: (t) => warnings.push(t) });
      expect((await second.start()).map((t) => t.name)).toContain("srv_echo");
      expect(second.status()).toEqual({ srv: "connected" });
      expect(as.authorizeCount()).toBe(1);
      expect(warnings).toHaveLength(1);
      await second.close();

      // отозванный access-токен: обновление по refresh-токену, тоже без браузера
      as.revokeAccess();
      const third = manager({ srv: spec }, { tokenDir });
      expect((await third.start()).map((t) => t.name)).toContain("srv_echo");
      expect(as.grants).toEqual(["authorization_code", "refresh_token"]);
      expect(as.authorizeCount()).toBe(1);
      await third.close();
    } finally {
      await as.stop();
    }
  });

  test("mcp.json headers never reach an authorization server on another origin", async () => {
    const as = startOAuthServer({ separateAs: true });
    const browser = fakeBrowser();
    try {
      expect(as.asOrigin).not.toBe(as.origin);
      const mgr = manager(
        {
          srv: {
            type: "http",
            url: as.url,
            oauth: true,
            headers: { "X-Api-Key": "s3cr3t", "x-other": "two" },
          },
        },
        { tokenDir: freshDir(), openBrowser: browser.open },
      );
      expect((await mgr.start()).map((t) => t.name)).toContain("srv_echo");
      expect(browser.errors).toEqual([]);
      expect(as.asHeaders.length).toBeGreaterThan(0);
      for (const h of as.asHeaders) {
        expect(h.get("x-api-key")).toBeNull();
        expect(h.get("x-other")).toBeNull();
      }
      expect(as.mcpHeaders.length).toBeGreaterThan(0);
      for (const h of as.mcpHeaders) {
        expect(h.get("x-api-key")).toBe("s3cr3t");
        expect(h.get("x-other")).toBe("two");
      }
      await mgr.close();
    } finally {
      await as.stop();
    }
  });

  test("close() during the callback listener start: no browser, no authorisation", async () => {
    const as = startOAuthServer();
    const browser = fakeBrowser();
    const warnings: string[] = [];
    try {
      const m = manager(
        { srv: { type: "http", url: as.url, oauth: true } },
        { tokenDir: freshDir(), openBrowser: browser.open, onWarn: (t) => warnings.push(t) },
      );
      const starting = m.start();
      await m.close();
      expect(await starting).toEqual([]);
      await Bun.sleep(200);
      expect(browser.opened).toEqual([]);
      expect(warnings).toEqual([]);
      expect(as.registrations).toEqual([]);
    } finally {
      await as.stop();
    }
  });

  test("sse: mcp.json headers reach the GET event stream and the POSTs", async () => {
    // OAuth у SSE нет (как в Python): чужих origin здесь нет, проверяется, что без
    // `requestInit` заголовки всё равно доходят до сервера, включая GET-поток
    const http = startMcpHttpServer();
    try {
      const mgr = manager({
        srv: {
          type: "sse",
          url: http.sseUrl,
          headers: { "X-Api-Key": "s3cr3t", "x-api-KEY": "last" },
        },
      });
      expect((await mgr.start()).map((t) => t.name)).toContain("srv_echo");
      expect(http.headers.length).toBeGreaterThan(1);
      expect(http.headers[0]?.get("accept")).toContain("text/event-stream");
      for (const h of http.headers) expect(h.get("x-api-key")).toBe("last");
      await mgr.close();
    } finally {
      await http.stop();
    }
  });

  test("access denied → failed: authorisation denied: …", async () => {
    const as = startOAuthServer({ deny: true });
    const browser = fakeBrowser();
    try {
      const mgr = manager(
        { srv: { type: "http", url: as.url, oauth: true } },
        { tokenDir: freshDir(), openBrowser: browser.open },
      );
      expect(await mgr.start()).toEqual([]);
      expect(mgr.status().srv).toBe("failed: authorisation denied: the user said no");
      await mgr.close();
    } finally {
      await as.stop();
    }
  });

  test("a login that never finishes fails within the connect timeout; the listener closes", async () => {
    const as = startOAuthServer();
    const opened: string[] = [];
    try {
      const mgr = manager(
        { srv: { type: "http", url: as.url, oauth: true } },
        { tokenDir: freshDir(), openBrowser: (url) => opened.push(url), connectTimeoutMs: 500 },
      );
      const started = Date.now();
      expect(await mgr.start()).toEqual([]);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(mgr.status().srv).toBe("failed: TimeoutError");
      expect(opened).toHaveLength(1);
      const redirect = new URL(opened[0] ?? "").searchParams.get("redirect_uri") ?? "";
      expect(await refused(portOf(redirect))).toBe(true);
      await mgr.close();
    } finally {
      await as.stop();
    }
  });

  test("a browser URL other than http(s) is refused and nothing runs", async () => {
    // поддельный AS, у которого authorization_endpoint — `javascript:`, проверяется на уровне
    // `openBrowser`; здесь — что отказ доходит до статуса сервера
    const as = startOAuthServer();
    try {
      const mgr = manager(
        { srv: { type: "http", url: as.url, oauth: true } },
        {
          tokenDir: freshDir(),
          openBrowser: (url) =>
            openBrowser(url.replace(/^http/u, "javascript"), {
              platform: "linux",
              spawn: () => {
                throw new Error("must not run");
              },
            }),
        },
      );
      expect(await mgr.start()).toEqual([]);
      expect(mgr.status().srv).toStartWith("failed: refusing to open");
      await mgr.close();
    } finally {
      await as.stop();
    }
  });
});
