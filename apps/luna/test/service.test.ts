import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userConfigDir } from "@luna/core";
import { type ServiceProfile, ServiceRequest } from "@luna/protocol";
import { hasProfile, serviceProfile } from "../src/extensions/service.ts";
import { switches } from "../src/extensions/switches.ts";
import { cleanup, makeEnv } from "./support/server.ts";

const service = {
  name: "sample",
  prefix: "SAMPLE_",
  ping: "sample_ping",
  title: "Sample",
  description: "Test",
  url: "https://test.invalid",
};
const key = { scope: "builtin", kind: "mcp", name: service.name } as const;
const fields = {
  url: service.url,
  auth: "password" as const,
  user: "tester",
  verify: true,
  ca: "",
  timeout: 60,
};
const codec = {
  protect: (s: string) => Buffer.from(s).toString("base64"),
  unprotect: (s: string) => Buffer.from(s, "base64").toString(),
};
test("сохранённый профиль изолирован, привязан к адресу и способу входа, можно удалить", async () => {
  const { env, tmp } = makeEnv();
  try {
    const checks: ServiceProfile[] = [];
    const profile = serviceProfile(
      { root: tmp, service },
      env,
      codec,
      async (_pack, _env, data) => {
        checks.push(data);
      },
    );
    const run = (op: ServiceRequest) => profile.run(op, tmp, new AbortController().signal);
    const { revision } = await run({ action: "read" });
    const first = { ...fields, secret: "example-sensitive", revision };
    await run({ ...first, action: "test" });
    expect(checks).toHaveLength(1);
    expect(hasProfile(env, service)).toBe(false);
    const state = await run({ ...first, action: "save" });
    expect(state.hasSecret).toBe(true);
    expect(switches(tmp, env)(key)).toBe(true);
    const path = join(userConfigDir(env), "sample.dpapi");
    for (const value of [JSON.stringify(state), readFileSync(path, "utf8")])
      expect(value).not.toContain(first.secret);
    expect(profile.spec().env).toEqual({
      SAMPLE_BASE_URL: service.url,
      SAMPLE_USER: fields.user,
      SAMPLE_PASSWORD: first.secret,
      SAMPLE_VERIFY_SSL: "true",
      SAMPLE_TIMEOUT: "60",
      SAMPLE_SESSION_FILE: "",
    });
    await expect(run({ ...first, action: "save" })).rejects.toThrow("service_conflict");
    const next = { ...fields, action: "test" as const, revision: state.revision, secret: "" };
    for (const patch of [
      { url: "https://other.invalid" },
      { verify: false },
      { ca: "D:/other.crt" },
      { auth: "token" as const },
      { user: "someone" },
    ]) {
      await expect(run({ ...next, ...patch })).rejects.toThrow("service_credentials");
    }
    await run({ ...next, timeout: 90 });
    expect(checks).toEqual([
      { ...fields, secret: first.secret },
      { ...fields, secret: first.secret, timeout: 90 },
    ]);
    for (const auth of ["token", "cookie", "none"] as const) {
      const current = await run({ action: "read" });
      await run({
        ...next,
        action: "save",
        revision: current.revision,
        auth,
        user: "",
        secret: "new",
      });
      const cfg = profile.spec().env;
      expect(cfg).not.toHaveProperty("SAMPLE_PASSWORD");
      expect(cfg).not.toHaveProperty("SAMPLE_USER");
      if (auth !== "none") expect(cfg).toHaveProperty(`SAMPLE_${auth.toUpperCase()}`, "new");
      else expect(JSON.stringify(cfg)).not.toContain("new");
    }
    writeFileSync(path, "corrupt");
    expect(() => profile.spec()).toThrow("service_unavailable");
    const damaged = await run({ action: "read" });
    expect(damaged.unreadable).toBe(true);
    await run({ action: "clear", revision: damaged.revision });
    expect(switches(tmp, env)(key)).toBe(false);
    expect(hasProfile(env, service)).toBe(false);
  } finally {
    cleanup(tmp);
  }
});
test("настройки сервиса отклоняют секреты в адресе и неизвестные поля", () => {
  const request = { ...fields, action: "save", secret: "x", revision: "v" };
  for (const patch of [
    { url: "http://test.invalid" },
    { url: "https://me:pw@test.invalid" },
    { url: "https://test.invalid/?token=a" },
    { secret: "one\ntwo" },
    { timeout: 0 },
    { env: {} },
  ]) {
    expect(ServiceRequest.safeParse({ ...request, ...patch }).success).toBe(false);
  }
});

test("service test проверяет политику до запуска и ping", async () => {
  const { env, tmp } = makeEnv();
  try {
    let calls = 0;
    const profile = serviceProfile({ root: tmp, service }, env, codec, async () => {
      calls++;
    });
    const run = (op: ServiceRequest) => profile.run(op, tmp, new AbortController().signal);
    const { revision } = await run({ action: "read" });
    const op = { ...fields, revision, auth: "none", action: "test", secret: "" } as const;
    env.LUNA_PLUGIN_MODE = "local";
    await expect(run(op)).rejects.toThrow();
    env.LUNA_PLUGIN_MODE = "intranet";
    env.LUNA_PLUGIN_POLICY_FILE = join(tmp, "policy.json");
    writeFileSync(
      env.LUNA_PLUGIN_POLICY_FILE,
      JSON.stringify({ mode: "intranet", targets: { mcp: [`${service.url}/other`] } }),
    );
    await expect(run(op)).rejects.toThrow();
    expect(calls).toBe(0);
  } finally {
    cleanup(tmp);
  }
});
