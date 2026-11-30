import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { PROTOCOL_VERSION } from "@luna/protocol";
import pkg from "../package.json" with { type: "json" };
import { readTokenFile, tokenPath, writeTokenFile } from "../src/server/auth.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

let tmp: string;
let env: Env;
let served: Served | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv());
});
afterEach(async () => {
  await served?.close();
  served = null;
  cleanup(tmp);
});

const start = () => {
  served = serve(makeApp(env, { trustCheck: null }));
  return served;
};

describe("app", () => {
  test("health ok with a valid token", async () => {
    const resp = await start().fetch("/health");
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({
      ok: true,
      version: pkg.version,
      protocol: PROTOCOL_VERSION,
    });
  });

  test("health rejects a missing token", async () => {
    const resp = await fetch(`${start().base}/health`);
    expect(resp.status).toBe(401);
    expect(await resp.json()).toEqual({ error: "unauthorized" });
  });

  test("health rejects a wrong token", async () => {
    const resp = await start().fetch("/health", { headers: { authorization: "Bearer wrong" } });
    expect(resp.status).toBe(401);
  });

  test("an unknown path needs the token too and answers JSON", async () => {
    const s = start();
    expect((await fetch(`${s.base}/nope`)).status).toBe(401);
    const resp = await s.fetch("/nope");
    expect(resp.status).toBe(404);
    expect(await resp.json()).toEqual({ error: "not_found" });
  });
});

describe("token file", () => {
  test("write and read", () => {
    writeTokenFile({ port: 54321, token: "abc", pid: 999 }, env);
    expect(readTokenFile(env)).toEqual({ port: 54321, token: "abc", pid: 999 });
    const st = statSync(tokenPath(env));
    expect(st.isFile()).toBe(true);
    // Windows: профиль защищён ACL, chmod там ничего не делает
    if (process.platform !== "win32") expect(st.mode & 0o777).toBe(0o600);
  });

  test("the fingerprint is recorded when given", () => {
    writeTokenFile({ port: 1, token: "abc", pid: 2, fingerprint: 3.5 }, env);
    expect(readTokenFile(env)).toEqual({ port: 1, token: "abc", pid: 2, fingerprint: 3.5 });
  });

  test("a missing file reads as null", () => {
    expect(readTokenFile(env)).toBeNull();
  });
});
