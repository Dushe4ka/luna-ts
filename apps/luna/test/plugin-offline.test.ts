import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, FakeProvider, ok, Session, type Tool, toAbsPath } from "@luna/core";
import { strToU8, zipSync } from "fflate";
import { buildAgent } from "../src/agent.ts";
import { defaultConfig } from "../src/config/config.ts";
import { readZip } from "../src/plugins/archive.ts";
import { listLibrary, readEntry, refreshSource } from "../src/plugins/catalog.ts";
import { commitImport, stage } from "../src/plugins/import.ts";
import { changePlugin } from "../src/plugins/lifecycle.ts";
import { inspectPackage } from "../src/plugins/manifest.ts";
import { ConnectionPool } from "../src/plugins/runtime.ts";
import { download } from "../src/plugins/sources.ts";
import { installed } from "../src/plugins/store.ts";
import { mainRef } from "./support/plugin-runtime.ts";

test("закрытый режим: каталог на носителе, обновление, откат и новый агент без носителя", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "offline-pack-")));
  const env = {
    HOME: root,
    XDG_CONFIG_HOME: root,
    LUNA_DB: join(root, "luna.db"),
    LUNA_PLUGIN_MODE: "local",
  };
  const ctx = { env, root, sessionId: "a" };
  const policy = { mode: "local" as const };
  const signal = new AbortController().signal;
  const file = join(root, "catalog.json");
  const archive = join(root, "minutes.zip");
  const externalAttempts: string[] = [];
  const log = new EventLog(":memory:");
  const current = () => {
    const p = installed(ctx)[0];
    if (!p) throw Error("not installed");
    return p.card;
  };
  const ref = () => ({ id: current().id, expectedRevision: current().revision });
  try {
    await expect(
      download("https://example.invalid/file", policy, signal, 256, async (url) => {
        externalAttempts.push(url);
        return new Response();
      }),
    ).rejects.toThrow();
    for (const version of ["1.0.0", "2.0.0"]) {
      const bytes = zipSync({
        "plugin.json": strToU8(
          JSON.stringify({
            $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            name: "minutes",
            version,
            description: "notes",
          }),
        ),
        "skills/decisions/SKILL.md": strToU8(
          "---\nname: decisions\ndescription: Meeting decisions\n---\nOFFLINE_BODY_" + version,
        ),
      });
      writeFileSync(archive, bytes);
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          entries: [
            {
              name: "minutes",
              id: "minutes",
              version,
              path: "minutes.zip",
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
          ],
        }),
      );
      await refreshSource(ctx, { path: file }, policy, signal);
      const list = listLibrary(ctx, policy);
      const item = list.items.find((c) => !c.installed && !c.curated);
      if (!item) throw Error("missing");
      if (version === "2.0.0") expect(list.items[0]?.updateEntry).toBe(item.id);
      const entry = await readEntry(ctx, item.id, policy, signal);
      const tree = await readZip(entry.bytes, signal);
      const review = await stage(ctx, {
        tree,
        scope: "user",
        manifest: inspectPackage(tree),
        origin: entry.origin,
        ...(version === "2.0.0" ? { replaceId: current().id } : {}),
      });
      await commitImport(ctx, review.reviewId, ["skill:decisions"]);
      expect(current().enabled).toBe(false);
      expect(current().version).toBe(version);
      await changePlugin(ctx, { action: "enable", profile: mainRef, ...ref() });
    }
    rmSync(file);
    rmSync(archive);
    await changePlugin(ctx, { action: "rollback", ...ref() });
    expect(current().version).toBe("1.0.0");
    expect(current().enabled).toBe(false);
    await changePlugin(ctx, { action: "enable", profile: mainRef, ...ref() });
    const provider = new FakeProvider([
      FakeProvider.call("skill", { name: "decisions" }),
      FakeProvider.text("done"),
    ]);
    const bundle = await buildAgent(
      { ...defaultConfig(root), offline: true },
      {
        env,
        provider,
        journal: null,
        mcpManager() {
          externalAttempts.push("start");
          throw Error("unexpected MCP");
        },
      },
    );
    try {
      for await (const e of bundle.agent.run(Session.create(log, toAbsPath(root)), {
        text: "use decisions",
      }))
        if (e.type === "error") throw Error(JSON.stringify(e));
      expect(JSON.stringify(provider.requests[0])).not.toContain("OFFLINE_BODY");
      expect(JSON.stringify(provider.requests[1])).toContain("OFFLINE_BODY_1.0.0");
    } finally {
      await bundle.close();
    }
    await changePlugin(ctx, { action: "remove", ...ref() });
    expect(installed(ctx)).toHaveLength(0);
    expect(externalAttempts).toEqual([]);
  } finally {
    log.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("30 циклов подключений с отменой освобождают все соединения", async () => {
  let open = 0,
    closed = 0;
  const method: Tool = {
    name: "x",
    description: "x",
    spec: { name: "x", description: "x", parameters: {} },
    mutating: false,
    describe: () => "x",
    invoke: async () => ok("ok"),
  };
  for (let n = 0; n < 30; n++) {
    const ctl = new AbortController();
    const pool = new ConnectionPool(() => ({
      async start() {
        open++;
        return [method];
      },
      async close() {
        closed++;
      },
    }));
    const lease = await pool.acquireConnection("package", "1", ctl.signal);
    ctl.abort();
    lease.release();
    await pool.close();
    await pool.close();
    expect(open).toBe(closed);
  }
  expect(closed).toBe(30);
});
