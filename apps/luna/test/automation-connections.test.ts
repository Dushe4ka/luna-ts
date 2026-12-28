import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Connection, resolveEnvironment } from "../src/server/automation/environment.ts";
import { invokeService } from "../src/server/automation/services.ts";
import { cleanup, makeEnv } from "./support/server.ts";

const service: Connection = {
  id: "office",
  revision: "r1",
  network: "internal",
  purpose: "result",
  url: "https://office.test/reports",
};
const ref = { id: service.id, revision: service.revision };
test("no public transport, only the registered intranet service and a local operation", async () => {
  const { tmp, env } = makeEnv("connections-");
  try {
    const path = join(tmp, "policy.json");
    env.LUNA_PLUGIN_POLICY_FILE = path;
    writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { result: [service.url] } }));
    const environment = resolveEnvironment({ env });
    const calls: string[] = [];
    const ctx = {
      environment,
      current: () => service,
      authorized: () => true,
      signal: new AbortController().signal,
      transport: async (url: string) => {
        calls.push(url);
        return Response.json({ ok: true });
      },
    };
    const job = { kind: "request" as const, ref };
    expect(await invokeService(job, ctx)).toMatchObject({
      status: "succeeded",
      value: { ok: true },
    });
    const other = { ...service, network: "public" as const, url: "https://public.test/" };
    expect(await invokeService(job, { ...ctx, current: () => other })).toMatchObject({
      status: "denied",
    });
    expect(
      await invokeService(job, {
        ...ctx,
        environment: resolveEnvironment({ env, localOnly: true }),
      }),
    ).toMatchObject({ status: "denied" });
    expect(await invokeService({ ...job, ref: { ...ref, revision: "r2" } }, ctx)).toMatchObject({
      status: "denied",
    });
    expect(await invokeService({ ...job, kind: "calendar" }, ctx)).toMatchObject({
      status: "unavailable",
    });
    expect(calls).toEqual([service.url]);
    const redirect: string[] = [];
    expect(
      await invokeService(job, {
        ...ctx,
        transport: async (url: string) => {
          redirect.push(url);
          return Response.redirect(other.url);
        },
      }),
    ).toMatchObject({ status: "denied" });
    expect(redirect).toEqual([service.url]);
    const local = {
      ...service,
      network: "local" as const,
      url: "http://localhost:2379/api",
      purpose: "model" as const,
    };
    expect(resolveEnvironment({ env, localOnly: true }).allows(local)).toBe(true);
  } finally {
    cleanup(tmp);
  }
});
