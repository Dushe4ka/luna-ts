import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertLaunch, assertTarget } from "@luna/core";
import { resolvePluginPolicy } from "../src/plugins/policy.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "policy-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const file = join(root, "policy.json");
const env = { LUNA_PLUGIN_POLICY_FILE: file };

test("поставка и пользователь могут только сузить доступ", () => {
  const server = "https://office.test:8443/mcp";
  writeFileSync(file, JSON.stringify({ mode: "intranet", targets: { mcp: [server] } }));
  const policy = resolvePluginPolicy({ env, offline: false });
  assertTarget(policy, "mcp", server);
  for (const url of [
    `${server}2`,
    `${server}/other`,
    server.replace(":8443", ""),
    "https://outside.test/?private",
  ]) {
    expect(() => assertTarget(policy, "mcp", url)).toThrow(/администратор/);
  }
  expect(() => assertTarget(policy, "oauth", server)).toThrow();
  expect(() => assertTarget(policy, "result", server)).toThrow();
  expect(resolvePluginPolicy({ env, offline: true }).mode).toBe("local");
  expect(
    resolvePluginPolicy({ env: { ...env, LUNA_PLUGIN_MODE: "local" }, offline: false }).mode,
  ).toBe("local");
  writeFileSync(file, "{");
  expect(resolvePluginPolicy({ env, offline: false }).mode).toBe("local");
  expect(resolvePluginPolicy({ env: { LUNA_PLUGIN_MODE: "intranet" }, offline: false }).mode).toBe(
    "local",
  );
  expect(resolvePluginPolicy({ env: {}, offline: false }).mode).toBe("online");
  expect(() => assertTarget({ mode: "online" }, "catalog", "http://public.test")).toThrow();
});

test("локальный исполнитель сверяется по содержимому, каталогу, аргументам и env", () => {
  const command = join(root, "worker");
  writeFileSync(command, "v1");
  const spec = { command, cwd: root, args: ["--run"], env: { KEY: "test" } };
  const sha256 = createHash("sha256").update("v1").digest("hex");
  writeFileSync(
    file,
    JSON.stringify({
      mode: "local",
      launchers: [{ command, cwd: root, args: spec.args, env: ["KEY"], sha256 }],
    }),
  );
  const policy = resolvePluginPolicy({ env, offline: false });
  assertLaunch(policy, spec);
  for (const change of [
    { args: [] },
    { cwd: tmpdir() },
    { env: { PATH: "test" } },
    { command: "npx" },
  ]) {
    expect(() => assertLaunch(policy, { ...spec, ...change })).toThrow();
  }
  writeFileSync(command, "v2");
  expect(() => assertLaunch(policy, spec)).toThrow();
});
