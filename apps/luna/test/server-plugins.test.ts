import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toAbsPath, userConfigDir } from "@luna/core";
import { ImportReview, PluginPage } from "@luna/protocol";
import { setEnabled } from "../src/extensions/switches.ts";
import { commitImport, stage } from "../src/plugins/import.ts";
import { installed } from "../src/plugins/store.ts";
import { builtins } from "../src/profiles/presets.ts";
import { ProfileStore } from "../src/profiles/store.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { startSourceAuth } from "../src/server/auth.ts";
import { mainRef } from "./support/plugin-runtime.ts";
import { makeApp, makeEnv } from "./support/server.ts";

const headers = { authorization: "Bearer t", "content-type": "application/json" };
let app: LunaApp, tmp: string, secret: string, stop: () => void, trusted: boolean;
beforeEach(() => {
  const fixture = makeEnv();
  tmp = fixture.tmp;
  trusted = true;
  app = makeApp(fixture.env, { trustCheck: () => trusted });
  for (const id of ["a", "b"]) app.state.log.create(toAbsPath(tmp), { id });
  stop = startSourceAuth(app.state, 1234);
  secret = JSON.parse(
    readFileSync(join(userConfigDir(fixture.env), "server-source.key"), "utf8"),
  ).secret;
});
afterEach(async () => {
  stop();
  await shutdown(app);
  rmSync(tmp, { recursive: true, force: true });
});
function call(op = "", body?: unknown, id = "a") {
  return app.request("/sessions/" + id + "/plugins" + op, {
    headers: { ...headers, "x-luna-source-secret": secret },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
}
test("library only reads trusted session; no path or arbitrary command accepted", async () => {
  expect((await app.request("/sessions/a/plugins")).status).toBe(401);
  expect((await call("", undefined, "other")).status).toBe(404);
  expect(
    (await call("/inspect", { scope: "user", source: { kind: "folder", path: tmp } })).status,
  ).toBe(400);
  trusted = false;
  expect((await call()).status).toBe(403);
});
test("local package requires a reviewed ticket, cannot transfer review or grant implicitly", async () => {
  const path = join(tmp, "minutes");
  mkdirSync(join(path, "skills", "decisions"), { recursive: true });
  writeFileSync(
    join(path, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "minutes",
      version: "1.0.0",
      description: "demo",
    }),
  );
  writeFileSync(
    join(path, "skills", "decisions", "SKILL.md"),
    "---\nname: decisions\ndescription: Show notes\n---\nTest notes",
  );
  const response = await call("/local-source", { kind: "folder", path });
  const { ticket } = (await response.json()) as { ticket: string };
  const request = { source: { kind: "folder", ticket }, scope: "user" };
  const preview = ImportReview.parse(await (await call("/inspect", request)).json());
  expect((await call("/inspect", request)).status).toBe(409);
  const action = { action: "install", reviewId: preview.reviewId, parts: ["skill:decisions"] };
  const { confirmation } = (await (await call("/preview-change", action)).json()) as {
    confirmation: string;
  };
  expect(confirmation).toBeTruthy();
  Object.assign(action, { confirmation });
  expect((await call("/apply", action, "b")).status).toBe(409);
  expect((await call("/apply", action)).status).toBe(200);
  expect((await call("/apply", action)).status).toBe(409);
  const list = async () => PluginPage.parse(await (await call()).json()).items[0];
  const item = await list();
  expect(item?.enabled).toBe(false);
  const enable = {
    action: "enable",
    id: item?.id,
    expectedRevision: item?.revision,
    profile: { scope: "builtin", id: "main" },
  };
  expect((await call("/apply", enable)).status).toBe(409);
  Object.assign(
    enable,
    await (async () => {
      const { confirmation } = (await (await call("/preview-change", enable)).json()) as {
        confirmation: string;
      };
      return { confirmation };
    })(),
  );
  expect((await call("/apply", { ...enable, action: "remove", profile: undefined })).status).toBe(
    409,
  );
  expect((await call("/apply", enable)).status).toBe(200);
  expect((await list())?.enabled).toBe(true);
  expect((await call("/apply", enable)).status).toBe(409);
});

test("инструменты проверенного сервера открывают только связанные навыки этой копии", async () => {
  const path = join(tmp, "external");
  mkdirSync(join(path, "skills", "report"), { recursive: true });
  const url = "https://demo.invalid/mcp";
  writeFileSync(
    join(path, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "notes",
      version: "1.0.0",
    }),
  );
  writeFileSync(
    join(path, "skills", "report", "SKILL.md"),
    "---\nname: report\ndescription: Reports\nallowed-tools: notes_lookup\n---\nDemo",
  );
  writeFileSync(
    join(path, "mcp.json"),
    JSON.stringify({ mcpServers: { notes: { type: "http", url } } }),
  );
  const inspect = async () => {
    const { ticket } = (await (await call("/local-source", { kind: "folder", path })).json()) as {
      ticket: string;
    };
    return call("/inspect", { scope: "user", source: { kind: "folder", ticket } });
  };
  writeFileSync(
    join(path, "settings.json"),
    JSON.stringify({ headers: { Authorization: ["Bearer TEST_ONLY"] } }),
  );
  expect((await inspect()).status).toBe(400);
  rmSync(join(path, "settings.json"));
  const before = ImportReview.parse(await (await inspect()).json());
  expect(before.parts.find((p) => p.kind === "skill")?.issue).toContain("notes_lookup");
  const { probeMcp } = await import("../src/extensions/probe.ts");
  const probe = await probeMcp(
    { root: tmp, env: app.state.env, sessionId: "a" },
    { name: "notes", scope: "user", url, oauth: false },
    { mode: "online" },
    AbortSignal.timeout(2000),
    async () => ({
      status: "connected",
      tools: [{ name: "notes_lookup", spec: { parameters: {} } }],
    }),
  );
  const req = {
    scope: "user",
    source: { kind: "review", reviewId: before.reviewId, probeId: probe.probeId, name: "notes" },
  };
  expect((await call("/inspect", req, "b")).status).toBe(409);
  const after = ImportReview.parse(await (await call("/inspect", req)).json());
  expect(after.reviewId).not.toBe(before.reviewId);
  const skill = after.parts.find((p) => p.kind === "skill");
  expect(skill?.issue).toBeUndefined();
  expect(skill?.requiresParts).toEqual(["mcp:notes"]);
  const action = { action: "install", reviewId: after.reviewId, parts: ["skill:report"] };
  expect((await call("/preview-change", action)).status).toBe(409);
  action.parts.push("mcp:notes");
  const { confirmation } = (await (await call("/preview-change", action)).json()) as {
    confirmation: string;
  };
  expect((await call("/apply", { ...action, confirmation })).status).toBe(200);
});

const pluginContext = () => ({ env: app.state.env, root: tmp, sessionId: "a" });
async function installMcp(name: string, url = `http://127.0.0.1:9010/${name}`) {
  const ctx = pluginContext();
  const preview = await stage(ctx, {
    scope: "user",
    origin: name,
    tree: new Map([["README", new TextEncoder().encode(name)]]),
    manifest: {
      name,
      description: "",
      version: "1",
      format: "mcp",
      issues: [],
      parts: [{ kind: "mcp", name, server: { type: "http", url } }],
    },
  });
  const card = await commitImport(ctx, preview.reviewId, ["mcp:" + name]);
  return { action: "enable", id: card.id, expectedRevision: card.revision };
}
test.each([true, false])(
  "Main: cannot grant a duplicate of an existing local MCP (enabled=%s)",
  async (enabled) => {
    const action = await installMcp("report");
    const path = join(userConfigDir(app.state.env), "mcp.json");
    writeFileSync(
      path,
      JSON.stringify({
        mcpServers: { report: { type: "http", url: "http://127.0.0.1:9040/mcp" } },
      }),
    );
    setEnabled(tmp, app.state.env, { kind: "mcp", scope: "user", name: "report" }, enabled);
    expect((await call("/preview-change", { ...action, profile: mainRef })).status).toBe(403);
    expect(installed(pluginContext())[0]?.card.profiles).toEqual([]);
  },
);
test("a personal grant revoked from another project leaves the project template usable", async () => {
  const entry = await installMcp("notes");
  const other = join(tmp, "other");
  mkdirSync(other);
  app.state.log.create(toAbsPath(other), { id: "other" });
  const store = new ProfileStore(app.state.env);
  const main = builtins()[0];
  if (!main) throw Error();
  const { ref: profile } = store.save(tmp, "project", { ...main.spec, name: "Заметки" });
  const apply = async (id: string, payload: object) => {
    const response = await call("/preview-change", payload, id);
    expect(response.status).toBe(200);
    const { confirmation } = (await response.json()) as { confirmation: string };
    expect((await call("/apply", { ...payload, confirmation }, id)).status).toBe(200);
  };
  await apply("a", { ...entry, profile });
  const granted = installed(pluginContext())[0]?.card;
  expect(granted?.profiles).toEqual([profile]);
  await apply("other", { action: "disable", id: entry.id, expectedRevision: granted?.revision });
  expect(installed(pluginContext())[0]?.card.profiles).toEqual([]);
  expect(store.list(tmp).find((p) => p.ref.id === profile.id)?.spec.plugins).toEqual([]);
});

test("two required packages can be reapproved one at a time after updates", async () => {
  const actions = [await installMcp("notes"), await installMcp("report")];
  const main = builtins().find((r) => r.ref.id === "main");
  if (!main) throw new Error("missing main preset");
  const { ref: profile } = new ProfileStore(app.state.env).save(tmp, "user", {
    ...main.spec,
    name: "Custom",
    plugins: actions.map((a) => "pkg:" + a.id),
  });
  for (const action of actions) {
    const payload = { ...action, profile };
    const review = await call("/preview-change", payload);
    expect(review.status).toBe(200);
    const { confirmation } = (await review.json()) as { confirmation: string };
    expect((await call("/apply", { ...payload, confirmation })).status).toBe(200);
  }
  for (const item of installed(pluginContext())) expect(item.card.profiles).toEqual([profile]);
});

test("готовый каталог без источников: установить, выдать профиль, отозвать и вернуть в каталог", async () => {
  const page = async () => PluginPage.parse(await (await call()).json());
  const before = await page();
  expect(before.sources).toEqual([]);
  const minutes = before.items.find((p) => p.curated === "minutes");
  if (!minutes) throw Error("no starter");
  expect(minutes.installed).toBe(false);
  const review = ImportReview.parse(
    await (
      await call("/inspect", { source: { kind: "entry", id: minutes.id }, scope: "user" })
    ).json(),
  );
  expect(review.parts[0]?.kind).toBe("skill");
  const apply = async (payload: object) => {
    const r = await call("/preview-change", payload);
    expect(r.status).toBe(200);
    const { confirmation } = (await r.json()) as { confirmation: string };
    expect((await call("/apply", { ...payload, confirmation })).status).toBe(200);
  };
  await apply({
    action: "install",
    reviewId: review.reviewId,
    parts: [`skill:${review.parts[0]?.name}`],
  });
  const current = async () => {
    const same = (await page()).items.filter((p) => p.curated === "minutes");
    expect(same).toHaveLength(1);
    const item = same[0];
    if (!item) throw Error("missing");
    return item;
  };
  const first = await current();
  expect(first.installed).toBe(true);
  expect(first.enabled).toBe(false);
  await apply({
    action: "enable",
    profile: mainRef,
    id: first.id,
    expectedRevision: first.revision,
  });
  const active = await current();
  expect(active.profiles).toEqual([mainRef]);
  await apply({
    action: "disable",
    profile: mainRef,
    id: first.id,
    expectedRevision: active.revision,
  });
  const off = await current();
  await apply({ action: "remove", id: first.id, expectedRevision: off.revision });
  expect(await current()).toEqual(minutes);
});

test("подключения из каталога не требуют адреса и не доступны в закрытом режиме даже по старому id", async () => {
  const list = async () => PluginPage.parse(await (await call()).json());
  const online = await list();
  const remote = online.items.find((p) => p.curated === "higgsfield");
  if (!remote) throw Error("no service");
  const request = { source: { kind: "entry", id: remote.id }, scope: "user" };
  const review = ImportReview.parse(await (await call("/inspect", request)).json());
  expect(review.parts[0]?.server).toMatchObject({
    url: "https://mcp.higgsfield.ai/mcp",
    oauth: true,
  });
  app.state.env.LUNA_PLUGIN_MODE = "intranet";
  const offline = await list();
  expect(offline.items).toHaveLength(8);
  expect(offline.items.every((p) => p.parts.every((t) => t.kind === "skill"))).toBe(true);
  expect((await call("/inspect", request)).status).toBe(403);
  for (const p of offline.items) {
    const req = { source: { kind: "entry", id: p.id }, scope: "user" };
    const review = ImportReview.parse(await (await call("/inspect", req)).json());
    expect(review.parts).toMatchObject([{ kind: "skill" }]);
    expect(review.parts[0]?.issue).toBeUndefined();
  }
});

async function confirmChange(action: object) {
  const preview = await call("/preview-change", action);
  expect(preview.status).toBe(200);
  const { confirmation } = (await preview.json()) as { confirmation: string };
  expect((await call("/apply", { ...action, confirmation })).status).toBe(200);
}

async function minutes(id = "a") {
  const page = PluginPage.parse(await (await call("?query=Итоги", undefined, id)).json());
  const card = page.items.find((p) => p.curated === "minutes");
  if (!card) throw Error("missing minutes");
  return card;
}

async function installMinutes() {
  const source = { kind: "entry", id: (await minutes()).id };
  const review = ImportReview.parse(
    await (await call("/inspect", { scope: "user", source })).json(),
  );
  await confirmChange({
    action: "install",
    reviewId: review.reviewId,
    parts: ["skill:luna-minutes"],
  });
  const card = await minutes();
  return { action: "enable", id: card.id, expectedRevision: card.revision, profile: mainRef };
}

test("конфликт источников виден до выдачи и в другом проекте после выдачи Основному", async () => {
  const action = await installMinutes();
  const second = join(tmp, "second");
  const dir = join(second, ".luna", "skills", "Luna-Minutes");
  mkdirSync(second);
  app.state.log.create(toAbsPath(second), { id: "second" });
  const preview = await call("/preview-change", action, "second");
  expect(preview.status).toBe(200);
  const { confirmation } = (await preview.json()) as { confirmation: string };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: Luna-Minutes\ndescription: Other\n---\nOTHER");
  for (const refused of [
    await call("/apply", { ...action, confirmation }, "second"),
    await call("/preview-change", action, "second"),
  ]) {
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: "policy_denied",
      detail: expect.stringMatching(/luna-minutes.*конфликт источников/i),
    });
  }
  const before = await minutes("second");
  expect(before.profiles).toEqual([]);
  expect(before.issues.join()).toMatch(/luna-minutes.*конфликт источников/i);
  await confirmChange(action);
  const card = await minutes("second");
  expect(card.issues.join()).toMatch(/luna-minutes.*конфликт источников/i);
  expect(card.profiles).toEqual([mainRef]);
  expect((await minutes()).issues).toEqual([]);
});

test("офлайн: отказ называет мешающий MCP, сохраняет права и не раскрывает адрес", async () => {
  const mcp = await installMcp("reports", "https://reports.invalid/private");
  await confirmChange({ ...mcp, profile: mainRef });
  const action = await installMinutes();
  const preview = await call("/preview-change", action);
  expect(preview.status).toBe(200);
  const { confirmation } = (await preview.json()) as { confirmation: string };
  writeFileSync(join(userConfigDir(app.state.env), "config.toml"), "[network]\noffline = true\n");
  for (const res of [
    await call("/preview-change", action),
    await call("/apply", { ...action, confirmation }),
  ]) {
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({
      error: "policy_denied",
      detail: expect.stringMatching(/MCP «reports».*Без интернета/),
    });
    expect(JSON.stringify(body)).not.toContain("reports.invalid");
  }
  const card = await minutes();
  expect(card.profiles).toEqual([]);
  const current = installed(pluginContext()).find((p) => p.card.id === mcp.id)?.card;
  expect(current?.profiles).toEqual([mainRef]);
  await confirmChange({ action: "disable", id: mcp.id, expectedRevision: current?.revision });
  expect((await minutes()).issues).toEqual([]);
  await confirmChange(action);
  expect((await minutes()).profiles).toEqual([mainRef]);
});
