import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginCard, ProfileRecord, ProfileRef } from "@luna/protocol";
import { defaultConfig } from "../src/config/config.ts";
import { builtins } from "../src/profiles/presets.ts";
import { type ProfileContext, resolveProfile } from "../src/profiles/resolve.ts";
import { ProfileStore } from "../src/profiles/store.ts";

const main = builtins()[0] as ProfileRecord;
const analyst: ProfileRecord = {
  ...main,
  ref: { scope: "user", id: "analyst" },
  spec: { ...main.spec, plugins: ["pkg:a"] },
};
let root: string, ctx: ProfileContext;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bindings-")));
  ctx = {
    root,
    config: defaultConfig(root),
    env: { HOME: root, XDG_CONFIG_HOME: root, LUNA_DB: join(root, "test.db") },
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function item(id: string, profiles: ProfileRef[] = [], over: Partial<PluginCard> = {}) {
  const card: PluginCard = {
    id,
    profiles,
    origin: "fixture",
    name: "Reports",
    installed: true,
    enabled: true,
    favorite: false,
    rollback: false,
    revision: "1",
    scope: "user",
    description: "",
    version: "1",
    format: "mcp",
    issues: [],
    parts: [
      {
        kind: "mcp",
        name: "report",
        server: { type: "http", url: "http://127.0.0.1:9010/private" },
      },
    ],
    ...over,
  };
  return { card, dir: join(root, id), digest: id };
}
test("разрешение только у аналитика, ссылка без права и одноимённая копия его не заменяют", () => {
  const allowed = item("a", [analyst.ref]);
  const { card } = resolveProfile(analyst, ctx, [allowed]);
  expect(card.missing).toEqual([]);
  expect(card.blocked).toEqual([]);
  expect(card.recipients.some((r) => r.address.includes("9010"))).toBe(true);
  expect(JSON.stringify(card)).not.toContain("/private");
  expect(resolveProfile(main, ctx, [allowed]).card.reviewId).toBe(
    resolveProfile(main, ctx, []).card.reviewId,
  );
  expect(resolveProfile(analyst, ctx, [item("a")]).card.blocked.length).toBeGreaterThan(0);
  expect(resolveProfile(analyst, ctx, [item("other")]).card.missing.join()).toContain("pkg:a");
  expect(resolveProfile(main, ctx, [item("a", [main.ref])]).card.record.spec.plugins).toEqual([
    "pkg:a",
  ]);
});
test("лимиты ссылок и компонентов, коллизия имён и повторное использование идентичного объекта", () => {
  const many = Array.from({ length: 65 }, (_, i) => item(String(i), [main.ref]));
  expect(resolveProfile(main, ctx, many).card.blocked.join()).toContain("64");
  const parts = Array.from({ length: 65 }, (_, i) => ({
    kind: "skill" as const,
    name: `s${i}`,
    path: `s${i}/SKILL.md`,
  }));
  expect(
    resolveProfile(main, ctx, [item("a", [main.ref], { parts })]).card.blocked.join(),
  ).toContain("64");
  const a = item("a", [main.ref]),
    b = item("b", [main.ref]);
  expect(resolveProfile(main, ctx, [a, b]).card.blocked.join()).toMatch(/конфликт/);
  expect(
    resolveProfile(main, ctx, [a, { ...a, card: { ...a.card, id: "b" } }]).card.blocked,
  ).toEqual([]);
});
test("проектный профиль личного пакета требует соответствующую папку", () => {
  const record = new ProfileStore(ctx.env).save(root, "project", analyst.spec);
  const a = item("a", [record.ref]);
  expect(resolveProfile(record, ctx, [a]).card.blocked).toEqual([]);
  for (const other of [null, tmpdir()])
    expect(
      resolveProfile(record, { ...ctx, root: other }, [a]).card.blocked.length,
    ).toBeGreaterThan(0);
});

test("обычный каталог берёт фактические права из индекса, поручение не расширяет права ведущего", async () => {
  const { assignable } = await import("../src/profiles/assignments.ts");
  const { profileCatalog } = await import("../src/profiles/resolve.ts");
  const { mutate } = await import("../src/plugins/store.ts");
  const { card } = item("a", [analyst.ref]);
  await mutate({ ...ctx, sessionId: "" }, new AbortController().signal, async (entries) => {
    entries.push({
      id: "a",
      root: null,
      favorite: false,
      revision: "1",
      current: {
        origin: "test",
        digest: "a".repeat(64),
        manifest: {
          name: "Reports",
          version: "1",
          description: "",
          format: "mcp",
          issues: [],
          parts: card.parts,
        },
      },
      grants: [{ profile: analyst.ref, root: null }],
    });
    return { value: null };
  });
  const catalog = profileCatalog([main, analyst], ctx);
  expect(catalog.cards[1]?.missing).toEqual([]);
  expect(assignable(resolveProfile(main, ctx).card, catalog, ctx)[0]?.issue).toContain("ведущему");
});

test("предупреждение T6 о незаявленных зависимостях не запрещает навык", () => {
  const parts = [
    {
      kind: "skill" as const,
      name: "notes",
      path: "SKILL.md",
      issue: "Совместимость не проверена. Зависимости не указаны.",
    },
  ];
  expect(resolveProfile(main, ctx, [item("a", [main.ref], { parts })]).card.blocked).toEqual([]);
});

test("подмена исполняемой программы меняет reviewId до старта", async () => {
  const { writeFileSync } = await import("node:fs");
  const exe = join(root, "program");
  const parts = [
    {
      kind: "mcp" as const,
      name: "local",
      server: { type: "stdio" as const, command: "./program" },
    },
  ];
  const review = () =>
    resolveProfile(main, ctx, [{ ...item("a", [main.ref], { parts }), dir: root }]).card;
  writeFileSync(exe, "before", { mode: 0o700 });
  const before = review();
  expect(before.blocked).toEqual([]);
  writeFileSync(exe, "after!");
  expect(review().reviewId).not.toBe(before.reviewId);
});

test("редактор не переносит проектный пакет вместе с именем личного профиля", async () => {
  const { seed, notes } = await import("./support/plugin-runtime.ts");
  const { profileCatalog } = await import("../src/profiles/resolve.ts");
  const store = new ProfileStore(ctx.env);
  const record = store.save(ctx.root, "user", main.spec);
  await seed({ ...ctx, sessionId: "" }, [record.ref], [notes], 1, true);
  const visible = profileCatalog([record], ctx).cards[0]?.record;
  if (!visible) throw Error();
  const saved = store.save(
    ctx.root,
    "user",
    { ...visible.spec, name: "rename" },
    { id: record.ref.id, revision: record.revision },
  );
  expect(saved.spec.plugins).toEqual([]);
  expect(resolveProfile(saved, ctx).plugins?.parts).toHaveLength(1);
  for (const other of [null, tmpdir()]) {
    const result = resolveProfile(saved, { ...ctx, root: other });
    expect(result.card.missing).toEqual([]);
    expect(result.plugins).toBeUndefined();
  }
});

test("LUNA_DISABLE_PLUGINS обходит повреждённый индекс, Main доступен, ссылки блокируют", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { mainPlugins, resolveBindings } = await import("../src/plugins/bindings.ts");
  const { profileCatalog } = await import("../src/profiles/resolve.ts");
  mkdirSync(join(root, "luna", "plugins"), { recursive: true });
  writeFileSync(join(root, "luna", "plugins", "index.json"), "{");
  ctx.env.LUNA_DISABLE_PLUGINS = "1";
  expect(mainPlugins(ctx).parts).toEqual([]);
  expect(resolveProfile(main, ctx).card.blocked).toEqual([]);
  expect(profileCatalog([main, analyst], ctx).cards[1]?.blocked.length).toBeGreaterThan(0);
  expect(resolveBindings(analyst, ctx, [item("a", [analyst.ref])]).parts).toEqual([]);
});
