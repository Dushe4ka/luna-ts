import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginGeneration, McpManager, openBrowser, type PluginPolicy, toAbsPath } from "@luna/core";
import * as oauth from "../src/mcp/oauth.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

test("браузер получает только переменные графического сеанса и ОС", () => {
  const desktop = { Path: "C:\\Windows", SystemRoot: "C:\\Windows", TEMP: "temp" };
  const secrets = {
    LUNA_SERVER_TOKEN: "dummy",
    OPENAI_API_KEY: "dummy",
    customCredential: "dummy",
    BROWSER: "custom",
    LD_PRELOAD: "custom",
  };
  for (const [platform, keep] of [
    ["win32", desktop],
    ["darwin", { HOME: "/home", PATH: "/bin" }],
    ["linux", { WAYLAND_DISPLAY: "display", DBUS_SESSION_BUS_ADDRESS: "bus" }],
  ] as const) {
    let actual: Record<string, string> | undefined;
    openBrowser("https://auth.test", {
      platform,
      env: { ...keep, ...secrets },
      spawn: (_, env) => {
        actual = env;
      },
    });
    expect(actual).toEqual(keep);
  }
});

const notion = "https://mcp.notion.com/mcp";

// Настоящий SDK, только HTTP, системный браузер и callback подменены.
function fixture(url = "https://example.test/mcp", policy: PluginPolicy = { mode: "online" }) {
  const root = mkdtempSync(join(tmpdir(), "oauth-probe-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const origin = new URL(url).origin;
  const state = {
    resource: url,
    issuer: origin,
    publicList: false,
    rejectAccess: false,
    deny: false,
    challenge: "",
    granted: "",
    registered: [] as string[],
    opened: [] as URL[],
    grants: [] as string[],
    initialized: [] as boolean[],
    requests: [] as string[],
    closed: 0,
  };
  const callback = Promise.withResolvers<URLSearchParams>();
  const listener = spyOn(oauth, "callbackListener").mockImplementation(async () => ({
    redirectUri: "http://127.0.0.1:12345/callback",
    result: callback.promise,
    close: () => {
      state.closed++;
    },
  }));
  cleanup.push(() => listener.mockRestore());
  const request = async (input: Request | string | URL, init?: RequestInit) => {
    const req =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const path = new URL(req.url).pathname;
    state.requests.push(path);
    if (req.url === url) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const authenticated = req.headers.get("authorization") === "Bearer demo";
      if (state.rejectAccess || (!authenticated && !state.publicList))
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate":
              `Bearer resource_metadata="${origin}/metadata"` +
              (state.challenge ? `, scope="${state.challenge}"` : ""),
          },
        });
      const msg = (await req.json()) as {
        id?: number;
        method: string;
        params: { protocolVersion: string };
      };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      if (msg.method === "initialize") state.initialized.push(authenticated);
      const result =
        msg.method === "initialize"
          ? {
              protocolVersion: msg.params.protocolVersion,
              serverInfo: { name: "demo", version: "1" },
              capabilities: { tools: {} },
            }
          : {
              tools: [
                { name: authenticated ? "private" : "public", inputSchema: { type: "object" } },
              ],
            };
      return Response.json({ jsonrpc: "2.0", id: msg.id, result });
    }
    if (path === "/metadata" || path.includes("oauth-protected-resource"))
      return Response.json({ resource: state.resource, authorization_servers: [state.issuer] });
    if (path.includes("oauth-authorization-server"))
      return Response.json({
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/authorize`,
        token_endpoint: `${state.issuer}/token`,
        registration_endpoint: `${state.issuer}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (path === "/register") {
      const registration = (await req.json()) as { scope?: string };
      state.registered.push(registration.scope ?? "");
      return Response.json(
        {
          ...registration,
          client_id: "demo",
          token_endpoint_auth_method: "none",
        },
        { status: 201 },
      );
    }
    if (path === "/token") {
      state.grants.push(new URLSearchParams(await req.text()).get("resource") ?? "");
      return Response.json({
        access_token: "demo",
        refresh_token: "fake",
        token_type: "Bearer",
        ...(state.granted ? { scope: state.granted } : {}),
      });
    }
    throw Error("unexpected HTTP request");
  };
  const identity = { id: "test", resource: url, scope: "user" };
  const manager = new McpManager(
    {},
    {
      cwd: toAbsPath(root),
      env: {},
      policy,
      tokenDir: root,
      identities: { srv: identity },
      fetch: Object.assign(request, {
        preconnect: () => {
          throw Error();
        },
      }),
      openBrowser: (target) => {
        const auth = new URL(target);
        state.opened.push(auth);
        if (state.deny) callback.reject(Error("denied"));
        else
          callback.resolve(
            new URLSearchParams({ code: "code", state: auth.searchParams.get("state") ?? "" }),
          );
      },
    },
  );
  const probe = (login = false, scope?: string) =>
    manager.probe(
      "srv",
      { type: "http", url, oauth: true, ...(scope ? { scope } : {}) },
      {
        identity,
        login,
        signal: AbortSignal.timeout(2000),
      },
    );
  return { state, probe, manager, root, generation: () => loginGeneration(identity, root) };
}

test("повторное подключение обновляет вход до получения списка инструментов", async () => {
  const { state, probe, manager, root, generation } = fixture();
  state.publicList = true;
  const first = await probe(true);
  expect(first.status).toBe("connected");
  const original = generation();
  const storage = new oauth.FileTokenStorage(join(root, "connections", `${first.key}.json`));
  storage.save({ ...storage.load(), expiresAt: 0 });
  state.initialized.length = 0;
  try {
    const active = await manager.connect("srv", { type: "http", url: state.resource, oauth: true });
    expect(active.map((t) => t.name)).toEqual(["srv_private"]);
    expect(state.initialized).toEqual([true]);
    expect(state.opened).toHaveLength(1);
    expect(generation()).toBe(original);
  } finally {
    await manager.close();
  }
});

test("публичный список без входа не подтверждает OAuth", async () => {
  const { state, probe, generation } = fixture();
  state.publicList = true;
  expect(await probe()).toMatchObject({ status: "needs_login", tools: [] });
  expect(state.opened).toHaveLength(0);
  expect(state.requests.every((p) => p === "/mcp")).toBe(true);
  expect(generation()).toBeUndefined();
});

test("явный вход заново запрашивает состав под OAuth и сохраняет привязку", async () => {
  const { state, probe, generation } = fixture();
  state.publicList = true;
  const result = await probe(true);
  expect(result.status).toBe("connected");
  expect(result.tools.map((t) => t.name)).toEqual(["srv_private"]);
  expect(state.initialized).toEqual([false, true]);
  expect(generation()).toBeString();
  expect((await probe()).key).toBe(result.key);
  expect(state.opened).toHaveLength(1);
  expect(state.closed).toBe(1);
});

test("отказ при явном входе не возвращает публичные инструменты", async () => {
  const { state, probe, generation } = fixture();
  state.publicList = true;
  state.deny = true;
  expect(await probe(true)).toMatchObject({ status: "failed", tools: [] });
  expect(state.opened).toHaveLength(1);
  expect(state.closed).toBe(1);
  expect(generation()).toBeUndefined();
});

test("только явный OAuth получает 120 секунд вместо 30", async () => {
  const { probe } = fixture();
  const timers = spyOn(globalThis, "setTimeout");
  try {
    await probe();
    expect(timers.mock.calls.map((call) => call[1])).toContain(30000);
    timers.mockClear();
    expect((await probe(true)).status).toBe("connected");
    const delays = timers.mock.calls.map((call) => call[1]);
    expect(delays).toContain(120000);
    expect(delays).not.toContain(30000);
  } finally {
    timers.mockRestore();
  }
});

test("Notion принимает свой origin, но смена получателя при refresh запрещена", async () => {
  const { state, probe } = fixture(notion);
  state.resource = "https://mcp.notion.com";
  expect((await probe(true)).status).toBe("connected");
  expect(state.opened[0]?.searchParams.get("resource")).toBe(state.resource);
  expect(state.grants).toEqual([state.resource]);
  state.rejectAccess = true;
  state.resource = notion;
  expect((await probe()).status).toBe("failed");
  expect(state.grants).toHaveLength(1);
});

test.each([
  [notion, "https://mcp.notion.com/other"],
  [notion, "https://mcp.notion.com:8443"],
  [notion, "https://mcp.notion.com/?other"],
  [notion, "https://other.test"],
  ["https://example.test/mcp", "https://example.test"],
  ["https://mcp.notion.com/other", "https://mcp.notion.com"],
])("отказ до регистрации клиента для %s и ресурса %s", async (url, resource) => {
  const { state, probe } = fixture(url);
  state.resource = resource;
  expect((await probe(true)).status).toBe("failed");
  expect(state.requests).not.toContain("/register");
  expect(state.opened).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
});

const rovo = "https://mcp.atlassian.com/v2/mcp";
const base = "read:me read:account offline_access";

test("Rovo v2 запрашивает только обязательные права и поиск с чтением", async () => {
  const { state, probe } = fixture(rovo);
  state.challenge = "read:me read:jira:agent-interface";
  const expected = [
    base,
    "read:jira:agent-interface search:jira:agent-interface",
    "read:confluence:agent-interface search:confluence:agent-interface",
  ].join(" ");
  expect((await probe(true)).status).toBe("connected");
  expect(state.registered).toEqual([expected]);
  expect(state.opened[0]?.searchParams.getAll("scope")).toEqual([expected]);
  expect((await probe()).status).toBe("connected");
  expect(state.opened).toHaveLength(1);
});

test("Rovo сохраняет выбранный продукт и не дублирует обязательные права", async () => {
  const { state, probe } = fixture(rovo);
  state.challenge = "read:account offline_access";
  const selected = "read:jira:agent-interface";
  const expected = `${base} ${selected}`;
  expect((await probe(true, `read:me ${selected} offline_access`)).status).toBe("connected");
  expect(state.registered).toEqual([expected]);
  expect(state.opened[0]?.searchParams.get("scope")).toBe(expected);
});

test.each([
  `${rovo}/`,
  `${rovo}?other`,
  "https://mcp.atlassian.com/mcp",
  "https://other.test/v2/mcp",
])("нет добавочных прав для %s", async (url) => {
  const { state, probe } = fixture(url);
  state.challenge = "read:example";
  expect((await probe(true)).status).toBe("connected");
  expect(state.opened[0]?.searchParams.get("scope")).toBe("read:example");
});

test("Rovo не расширяет права по требованию сервера", async () => {
  const { state, probe } = fixture(rovo);
  state.challenge = "write:jira:agent-interface";
  expect((await probe(true)).status).toBe("failed");
  expect(state.registered).toHaveLength(0);
  expect(state.opened).toHaveLength(0);
});

test("Rovo не публикует доступ с лишними правами", async () => {
  const { state, probe, generation } = fixture(rovo);
  state.granted = `${base} write:jira:agent-interface`;
  expect((await probe(true)).status).toBe("failed");
  expect(generation()).toBeUndefined();
});

test("intranet с разрешением только на MCP запрещает и явный вход при публичном списке", async () => {
  const { state, probe, generation } = fixture(rovo, {
    mode: "intranet",
    targets: { mcp: [rovo] },
  });
  state.publicList = true;
  expect((await probe(true)).status).not.toBe("connected");
  expect(state.requests.every((p) => p === "/v2/mcp")).toBe(true);
  expect(state.opened).toHaveLength(0);
  expect(generation()).toBeUndefined();
});
