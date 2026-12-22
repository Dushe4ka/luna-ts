// Только в дочернем процессе. Перехваты ставим до загрузки серверных модулей.
import { mock } from "bun:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { createHash } from "node:crypto";
import dns from "node:dns";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const phase = process.argv[2];
assert(phase === "cold" || phase === "restart" || phase === "missing");
const missing = phase === "missing";
const env = process.env;
const root = process.cwd();
const externalAttempts: string[] = [];
function block(kind: string): never {
  externalAttempts.push(kind);
  throw new Error(kind);
}
let base = "";
globalThis.fetch = new Proxy(fetch, {
  apply(target, self, args) {
    if (!base || !String(args[0]).startsWith(`${base}/`)) block("fetch");
    return Reflect.apply(target, self, args);
  },
});
for (const api of [dns, dns.promises, Bun.dns]) {
  for (const key of Object.keys(api).filter((k) => /^(lookup|resolve|reverse|prefetch)/.test(k)))
    assert(Reflect.set(api, key, () => block(`DNS ${key}`)));
}
let allowed = "";
const pids: number[] = [];
const command = realpathSync.native(process.execPath);
const spawn = new Proxy(cp.spawn, {
  apply(target, self, args) {
    const [file, argv, options] = args;
    if (
      !allowed ||
      file !== command ||
      options?.cwd !== allowed ||
      JSON.stringify(argv) !== JSON.stringify(["--no-install", join(allowed, "echo.ts")])
    )
      block(`spawn ${file}`);
    const child = Reflect.apply(target, self, args);
    if (child.pid) pids.push(child.pid);
    return child;
  },
});

// Системный браузер в Luna тоже открывается через spawnDetached → spawn.
mock.module("node:child_process", () => ({ ...cp, spawn, default: { ...cp, spawn } }));
mock.module("node:dns", () => ({ ...dns, default: dns }));
mock.module("node:dns/promises", () => ({ ...dns.promises, default: dns.promises }));
const { FakeProvider, toAbsPath, processAlive } = await import("@luna/core");
const { makeApp, serve, send, until } = await import("../support/server.ts");
const { readPackage } = await import("../../src/plugins/archive.ts");
const { inspectPackage } = await import("../../src/plugins/manifest.ts");
const { stage, commitImport } = await import("../../src/plugins/import.ts");
const { previewChange, changePlugin } = await import("../../src/plugins/lifecycle.ts");
const { mainRef } = await import("../support/plugin-runtime.ts");
const { installed } = await import("../../src/plugins/store.ts");
assert(env.XDG_CONFIG_HOME && env.LUNA_DB && env.LUNA_PLUGIN_MODE === "local");
const config = join(env.XDG_CONFIG_HOME, "luna");
mkdirSync(config, { recursive: true });
if (phase !== "restart") writeFileSync(join(config, "config.toml"), "[network]\noffline = true\n");
const ctx = { env, root, sessionId: "install" };
let issue: string | undefined;
if (phase !== "restart") {
  const path = join(dirname(root), "носитель", "echo.zip");
  const recheck = (signal: AbortSignal) => readPackage(path, signal);
  const tree = await recheck(new AbortController().signal);
  const manifest = inspectPackage(tree, undefined, {
    commands: [],
    tools: [],
    hasCommand: (name) => !!Bun.which(name, { PATH: env.PATH ?? "", cwd: root }),
  });
  const review = await stage(ctx, { tree, manifest, recheck, scope: "user", origin: "echo.zip" });
  issue = review.parts.find((p) => p.name === "local")?.issue;
  const card = await commitImport(ctx, review.reviewId, ["mcp:local"]);
  assert.equal(card.enabled, false);
}
const [item] = installed(ctx);
assert(item);
const cwd = realpathSync.native(item.dir);
const action = {
  action: "enable",
  id: item.card.id,
  expectedRevision: item.card.revision,
  profile: mainRef,
} as const;
if (missing) {
  assert.throws(() => previewChange(ctx, action), /программу MCP/);
} else {
  if (phase === "cold") {
    const sha256 = createHash("sha256").update(readFileSync(command)).digest("hex");
    const launcher = {
      command,
      cwd,
      args: ["--no-install", join(cwd, "echo.ts")],
      env: [],
      sha256,
    };
    assert(env.LUNA_PLUGIN_POLICY_FILE);
    writeFileSync(
      env.LUNA_PLUGIN_POLICY_FILE,
      JSON.stringify({ mode: "local", launchers: [launcher] }),
    );
    previewChange(ctx, action);
    await changePlugin(ctx, action);
  }
  assert(installed(ctx)[0]?.card.enabled);
  allowed = cwd;
}
const tool = "local_readonly_echo";
const providers = new Map<string, InstanceType<typeof FakeProvider>>();
const app = makeApp(env, {
  providers,
  default: [
    ...(missing ? [] : [FakeProvider.call(tool, { text: phase }, phase)]),
    FakeProvider.text("готово"),
  ],
});
async function runTurn() {
  const s = serve(app);
  base = s.base;
  try {
    const session =
      phase === "restart" ? app.state.log.list()[0]?.id : app.state.log.create(toAbsPath(root));
    assert(session);
    const { events } = await send(s, session, root, "проверка", { decide: { type: "approve" } });
    const requests = providers.get(session)?.requests;
    assert(requests?.length, JSON.stringify(events));
    assert.equal(
      requests[0]?.tools.some((t) => t.name === tool),
      !missing,
    );
    assert.equal(
      events
        .filter((e) => e.event === "text_delta")
        .map((e) => e.text)
        .join(""),
      "готово",
    );
    const finished = events.find((e) => e.event === "tool_finished" && e.name === tool);
    const result = requests[1]?.messages.at(-1)?.content.find((b) => b.type === "tool_result");
    const echo = finished?.ok && result?.type === "tool_result" ? result.content[0] : null;
    return {
      session,
      issue,
      echo: echo?.type === "text" ? echo.text : null,
      done: events.at(-1)?.event === "turn_done",
    };
  } finally {
    await s.close();
  }
}
const report = await runTurn();
await until(() => pids.every((pid) => !processAlive(pid)));
console.log(JSON.stringify({ ...report, externalAttempts, launches: pids.length }));
