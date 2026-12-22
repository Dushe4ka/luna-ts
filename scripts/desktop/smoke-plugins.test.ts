import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unzipSync } from "../../apps/luna/node_modules/fflate";
import { readPackage } from "../../apps/luna/src/plugins/archive.ts";
import { inspectPackage } from "../../apps/luna/src/plugins/manifest.ts";
import { shutdown } from "../../apps/luna/src/server/app.ts";
import { startSourceAuth } from "../../apps/luna/src/server/auth.ts";
import { makeApp, makeEnv } from "../../apps/luna/test/support/server.ts";
import { LunaClient } from "../../packages/client/src/client.ts";
import { pluginPolicySchema } from "../../packages/core/src/mcp/policy.ts";
import { PluginCatalogIndex } from "../../packages/protocol/src/plugins.ts";
import { checkDelivery, copyPluginKit, smokePlugins } from "./smoke-plugins.ts";

const docs = join(import.meta.dir, "../../docs");
test("учебная папка импортируется как единственный навык decisions", async () => {
  const path = join(docs, "examples/plugins/meeting-notes");
  expect(existsSync(path)).toBe(true);
  const manifest = inspectPackage(await readPackage(path, new AbortController().signal));
  expect(manifest).toMatchObject({ name: "meeting-notes", format: "portable", version: "1.0.0" });
  expect(manifest.parts.map((p) => [p.kind, p.name, p.path, p.issue])).toEqual([
    ["skill", "decisions", "skills/decisions/SKILL.md", undefined],
  ]);
});

let fixture: ReturnType<typeof makeEnv>, dir: string;
beforeEach(() => {
  fixture = makeEnv("luna-kit-");
  dir = join(fixture.tmp, "resources", "luna");
  mkdirSync(dir, { recursive: true });
});
afterEach(() => rmSync(fixture.tmp, { force: true, recursive: true }));
function put(name: string, data: string | Uint8Array = "fixture") {
  const path = join(dir, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, data);
}
function windows(edition: string) {
  put("luna.exe");
  put("pi/edition.txt", edition);
  put("pi/inventory.json", "{}");
  put("pi/python/python.exe");
  if (edition !== "public") return;
  const archive = readFileSync(join(import.meta.dir, "public-resources.zip"));
  for (const [path, bytes] of Object.entries(unzipSync(archive))) {
    if (path.startsWith("skills/") || path.endsWith(".lock")) put(`pi/${path}`, bytes);
  }
  put("pi/python/Lib/site-packages/ida_pro_mcp/idalib_supervisor.py");
  put("pi/python/Lib/site-packages/wireshark_mcp/__main__.py");
}
function examples() {
  expect(existsSync(join(docs, "plugins.md"))).toBe(true);
  const content = readFileSync(join(docs, "plugins.md"), "utf8");
  return [...content.matchAll(/```json\r?\n([^`]+)```/g)].map((m) => JSON.parse(m[1] ?? "null"));
}
test("из руководства можно собрать индекс для ZIP", () => {
  const blocks = examples();
  expect(PluginCatalogIndex.parse(blocks.find((b) => b.entries)).entries[0]?.name).toBe(
    "meeting-notes",
  );
  const policy = pluginPolicySchema.parse(blocks.find((b) => b.catalogDigests));
  expect(policy.catalogDigests?.["https://example.invalid/catalog.json"]).toBeDefined();
});
for (const schema of ["1.0.0", "1.1.0"]) {
  test(`примеры руководства дают stdio и HTTP в схеме ${schema} без запуска`, async () => {
    const blocks = examples();
    const plugin = blocks.find((b) => b.$schema);
    const mcp = blocks.find((b) => b.mcpServers);
    expect(mcp).toBeDefined();
    put(
      "plugin.json",
      JSON.stringify({ ...plugin, $schema: plugin.$schema.replace("/1.0.0/", `/${schema}/`) }),
    );
    put("mcp.json", JSON.stringify(mcp));
    const manifest = inspectPackage(await readPackage(dir, new AbortController().signal));
    expect(manifest.parts.map((p) => [p.kind, p.server?.type]).sort()).toEqual([
      ["mcp", "http"],
      ["mcp", "stdio"],
    ]);
  });
}
for (const path of [
  "pi/python/Lib/site-packages/ida_pro_mcp/idalib_supervisor.py",
  "pi/python/Lib/site-packages/wireshark_mcp/__main__.py",
  "pi/skills/common/network-data-analyst",
]) {
  test(`публичная Windows отклоняет комплект без ${path}`, () => {
    windows("public");
    copyPluginKit(dir);
    rmSync(join(dir, path), { recursive: true });
    expect(() => checkDelivery(dir, "public", "win32", "x64")).toThrow();
  });
}
test("публичная Windows отклоняет тестовый сервер внутри навыка", () => {
  windows("public");
  copyPluginKit(dir);
  put("pi/skills/common/duckdb-analysis/scripts/mcp-echo-server.ts");
  expect(() => checkDelivery(dir, "public", "win32", "x64")).toThrow();
});
test("публичная Windows отбрасывает закрытый сервис, лишние файлы и неверную поставку", () => {
  windows("public");
  copyPluginKit(dir);
  const verify = () => checkDelivery(dir, "public", "win32", "x64");
  expect(verify()).toBe(join(dir, "plugins/meeting-notes"));
  expect(() => checkDelivery(dir, "closed", "win32", "x64")).toThrow();
  for (const name of [
    "pi/service.json",
    "pi/demo-mcp/server.py",
    "plugins/catalog.json",
    "plugins/meeting-notes/.env",
    "mcp-echo-server.ts",
    "plugins/meeting-notes/skills/decisions/secret.pem",
  ]) {
    put(name);
    expect(verify).toThrow();
    rmSync(join(dir, name === "pi/demo-mcp/server.py" ? "pi/demo-mcp" : name), { recursive: true });
  }
});
test("закрытая Windows требует штатный локальный исполнитель и тот же учебный набор", () => {
  windows("closed");
  copyPluginKit(dir);
  const verify = () => checkDelivery(dir, "closed", "win32", "x64");
  expect(() => checkDelivery(dir, "public", "win32", "x64")).toThrow();
  expect(verify).toThrow();
  put(
    "pi/service.json",
    JSON.stringify({
      name: "demo",
      prefix: "DEMO_",
      ping: "demo_ping",
      title: "Demo",
      description: "Demo",
      url: "https://example.invalid",
    }),
  );
  put("pi/demo-mcp/server.py");
  expect(verify()).toBe(join(dir, "plugins/meeting-notes"));
  put("plugins/meeting-notes/plugin.json", "{}");
  expect(verify).toThrow();
});
test("macOS без PI, отказ при появлении комплекта Windows", () => {
  put("luna");
  copyPluginKit(dir);
  expect(checkDelivery(dir, "public", "darwin", "arm64")).toBe(join(dir, "plugins/meeting-notes"));
  put("pi/edition.txt", "closed");
  expect(() => checkDelivery(dir, "public", "darwin", "arm64")).toThrow();
});
test("smoke через одноразовый билет и сервер без сокетов, без активации, с удалением", async () => {
  copyPluginKit(dir);
  const env = {
    ...fixture.env,
    LUNA_PERSONAL_DIR: join(fixture.tmp, "personal"),
    LUNA_PLUGIN_MODE: "local",
  };
  const app = makeApp(env);
  const stop = startSourceAuth(app.state, 1234);
  try {
    const conn = { url: "http://127.0.0.1:1234", token: "t", version: "test" };
    const request = async (url: string, init: RequestInit) => app.request(url, init);
    const client = new LunaClient({ baseUrl: conn.url, token: conn.token, fetch: request });
    const session = await client.createPersonalSession();
    const key = join(fixture.env.XDG_CONFIG_HOME ?? "", "luna/server-source.key");
    const folder = join(dir, "plugins/meeting-notes");
    await smokePlugins(client, session.id, conn, key, folder, "closed", async (id, kind) => {
      const response = await app.request(`/sessions/${id}/plugins/local-source`, {
        method: "POST",
        headers: {
          authorization: "Bearer t",
          "content-type": "application/json",
          "x-luna-source-secret": JSON.parse(readFileSync(key, "utf8")).secret,
        },
        body: JSON.stringify({ kind, path: folder }),
      });
      expect(response.ok).toBe(true);
      const { ticket } = (await response.json()) as { ticket: string };
      return { ticket, name: "meeting-notes" };
    });
    expect(
      (await client.listPlugins(session.id)).items.filter((item) => item.installed),
    ).toHaveLength(0);
  } finally {
    stop();
    await shutdown(app);
  }
});
