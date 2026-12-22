import { expect, test } from "bun:test";
import { connectionKey, forgetConnection } from "@luna/core";

test("connection identity separates resource, scope, account, issuer, client and grants", async () => {
  const id = {
    id: "one",
    scope: "p1",
    resource: "https://example.test/mcp",
    issuer: "https://auth.test",
    clientId: "client",
    account: "a",
    scopes: ["read", "write"],
  };
  const key = connectionKey(id);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(connectionKey({ ...id, scopes: ["write", "read", "read"] })).toBe(key);
  for (const change of [
    { id: "two" },
    { scope: "p2" },
    { account: "b" },
    { resource: `${id.resource}2` },
    { issuer: "https://new.test" },
    { clientId: "other" },
    { scopes: ["read"] },
  ]) {
    expect(connectionKey({ ...id, ...change })).not.toBe(key);
  }
  await expect(forgetConnection("../bad")).rejects.toThrow();
});

test("OAuth refresh сохраняет поколение, старый допуск не читает токен другого входа даже при первом запросе", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { FileTokenStorage, loginGeneration } = await import("@luna/core");
  const { ConnectionLogin } = await import("../src/mcp/login.ts");
  const dir = mkdtempSync(join(tmpdir(), "login-"));
  const controller = new AbortController();
  const issuer = "https://example.test";
  const identity = { id: "service", scope: "user", resource: `${issuer}/mcp` };
  const key = connectionKey({ ...identity, issuer, clientId: "client" });
  const storage = new FileTokenStorage(join(dir, "connections", `${key}.json`));
  const request = Object.assign(
    async (input: string | URL | Request) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path.includes("oauth-protected-resource"))
        return Response.json({ resource: identity.resource, authorization_servers: [issuer] });
      if (path.includes("oauth-authorization-server"))
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (path === "/token")
        return Response.json({ access_token: "renewed", token_type: "Bearer" });
      throw Error();
    },
    {
      preconnect: () => {
        throw Error();
      },
    },
  );
  try {
    storage.save({
      session: "original",
      expiresAt: 0,
      client_info: { issuer, client_id: "client" },
      tokens: { issuer, access_token: "expired", refresh_token: "fake", token_type: "Bearer" },
    });
    writeFileSync(join(dir, `${connectionKey(identity)}.binding`), key);
    const expectedLogin = loginGeneration(identity, dir);
    if (!expectedLogin) throw Error();
    const create = () =>
      new ConnectionLogin({
        identity: { ...identity, expectedLogin },
        tokenDir: dir,
        policy: { mode: "online" },
        interactive: false,
        deferLogin: false,
        signal: controller.signal,
        fetch: request,
        open: () => {
          throw Error();
        },
        stop: () => {},
      });
    const login = create();
    // Первый же запрос использует свежий токен, даже если сервер не присылает 401.
    expect(await login.token()).toBe("renewed");
    expect(storage.load().tokens?.access_token).toBe("renewed");
    expect(await login.token()).toBe("renewed");
    expect(loginGeneration(identity, dir)).toBe(expectedLogin);
    storage.save({ ...storage.load(), session: "replacement" });
    await expect(create().token()).rejects.toThrow();
  } finally {
    controller.abort();
    rmSync(dir, { recursive: true, force: true });
  }
});
