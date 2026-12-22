import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginAction, PluginCard, ProfileRef } from "@luna/protocol";
import { commitImport, type StageInput, stage } from "../src/plugins/import.ts";
import { changePlugin, previewChange } from "../src/plugins/lifecycle.ts";
import { acquirePlugin, installed, type PluginContext } from "../src/plugins/store.ts";

let base: string, ctx: PluginContext, other: PluginContext;
const main: ProfileRef = { scope: "builtin", id: "main" };
const analyst: ProfileRef = { scope: "project", id: "same" };
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "luna-lifecycle-"));
  mkdirSync(join(base, "a"));
  mkdirSync(join(base, "b"));
  ctx = {
    env: { XDG_CONFIG_HOME: base, LUNA_DB: join(base, "db") },
    root: join(base, "a"),
    sessionId: "one",
  };
  other = { ...ctx, root: join(base, "b") };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function input(version = "1", origin = "first"): StageInput {
  return {
    scope: "user",
    origin,
    tree: new Map([["README", new TextEncoder().encode(version)]]),
    manifest: {
      name: "one",
      version,
      description: "",
      issues: [],
      format: "mcp",
      parts: [
        {
          kind: "mcp",
          name: "service",
          server: { type: "http", url: `https://v${version}.example.test/mcp` },
        },
      ],
    },
  };
}
const parts = ["mcp:service"];
async function install(source = input()) {
  return commitImport(ctx, (await stage(ctx, source)).reviewId, parts);
}
function ref(card: PluginCard) {
  return { id: card.id, expectedRevision: card.revision };
}
function item(context = ctx) {
  const first = installed(context)[0];
  if (!first) throw Error("missing");
  return first;
}
function enable(card: PluginCard, profile = main): PluginAction {
  return { action: "enable", ...ref(card), profile };
}

test("личный пакет, одинаковый ref в двух проектах и альтернативный путь к первому", async () => {
  const card = await install();
  expect(card.id.startsWith("pkg:")).toBeFalse();
  await changePlugin(ctx, enable(card, analyst));
  const alias = join(base, "alias");
  symlinkSync(join(base, "a"), alias, "junction");
  expect(item({ ...ctx, root: alias }).card.profiles).toEqual([analyst]);
  expect(item(other).card.profiles).toEqual([]);
  expect(item({ ...ctx, root: null }).card.enabled).toBeFalse();
  await expect(
    changePlugin({ ...ctx, root: null }, enable(item().card, analyst)),
  ).rejects.toMatchObject({ status: 403 });
  await changePlugin(other, enable(item(other).card, analyst));
  await changePlugin(ctx, { action: "disable", ...ref(item().card), profile: analyst });
  expect(item().card.profiles).toEqual([]);
  expect(item(other).card.profiles).toEqual([analyst]);
  await changePlugin(ctx, enable(item().card));
  expect(item({ ...ctx, root: null }).card.profiles).toEqual([main]);
  await expect(
    changePlugin(ctx, enable(item().card, { scope: "builtin", id: "developer" })),
  ).rejects.toThrow();
});

test("проектный пакет скрыт в другом проекте, даже для Основного", async () => {
  const card = await install({ ...input(), scope: "project" });
  await changePlugin(ctx, enable(card));
  expect(item().card.enabled).toBeTrue();
  expect(installed(other)).toEqual([]);
  expect(installed({ ...ctx, root: null })).toEqual([]);
  await expect(changePlugin(other, { action: "remove", ...ref(item().card) })).rejects.toThrow();
});

test("два окна, избранное и устаревший просмотр обновления", async () => {
  const card = await install();
  const review = await stage(ctx, { ...input("2"), replaceId: card.id });
  const action = { action: "favorite", ...ref(card), value: true } as const;
  const result = await Promise.allSettled([
    changePlugin(ctx, action),
    changePlugin({ ...ctx, sessionId: "two" }, action),
  ]);
  expect(result.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(item().card.favorite).toBeTrue();
  await expect(commitImport(ctx, review.reviewId, parts)).rejects.toMatchObject({ status: 409 });
  expect(item().card.version).toBe("1");
});

test("другой источник и адрес только через явную замену, откат без восстановления согласия", async () => {
  const card = await install();
  await changePlugin(ctx, enable(card));
  const before = item();
  const r = await stage(ctx, { ...input("2", "second"), replaceId: card.id });
  const action = { action: "install", reviewId: r.reviewId, parts } as const;
  const preview = previewChange(ctx, action);
  expect(preview.profiles).toEqual([main]);
  expect(preview.issues.join()).toContain("v2.example.test");
  expect(preview.issues.join()).toContain("second");
  await changePlugin(ctx, action);
  expect(item().card).toMatchObject({
    id: card.id,
    version: "2",
    enabled: false,
    rollback: true,
    profiles: [],
  });
  expect(existsSync(before.dir)).toBeTrue();
  await changePlugin(ctx, enable(item().card));
  await changePlugin(ctx, { action: "rollback", ...ref(item().card) });
  expect(item().card).toMatchObject({
    id: card.id,
    version: "1",
    enabled: false,
    profiles: [],
    origin: "first",
  });
  expect(item().card.revision).not.toBe(before.card.revision);
});

test("повреждённый откат не меняет индекс", async () => {
  const card = await install();
  const old = item();
  await install({ ...input("2"), replaceId: card.id });
  writeFileSync(join(old.dir, "README"), "changed");
  const before = item();
  await expect(changePlugin(ctx, { action: "rollback", ...ref(before.card) })).rejects.toThrow();
  expect(item()).toEqual(before);
});

test("удаление не задевает общие объекты, изменённую копию или независимое подключение", async () => {
  const card = await install();
  const dir = item().dir;
  const second = await install(input("1", "second"));
  expect(second.id).not.toBe(card.id);
  const independent = join(base, "luna", "mcp.json");
  writeFileSync(independent, "independent");
  await changePlugin(ctx, { action: "remove", ...ref(card) });
  expect(item().card.id).toBe(second.id);
  expect(readFileSync(join(dir, "README"), "utf8")).toBe("1");
  writeFileSync(join(dir, "README"), "user edit");
  await changePlugin(ctx, { action: "remove", ...ref(second) });
  expect(installed(ctx)).toEqual([]);
  expect(readFileSync(join(dir, "README"), "utf8")).toBe("user edit");
  expect(readFileSync(independent, "utf8")).toBe("independent");
});

test("отключение отменяет вызов, удаление ждёт освобождения занятой копии", async () => {
  await changePlugin(ctx, enable(await install()));
  const active = item();
  const local = acquirePlugin(ctx, active, main);
  const remote = acquirePlugin(ctx, active, main, true);
  const result = await changePlugin(ctx, { action: "disable", ...ref(active.card) });
  expect(result.issues.join()).toMatch(/неизвест/i);
  expect(local.signal.aborted).toBeTrue();
  expect(() => acquirePlugin(ctx, active, main)).toThrow();
  expect(() => acquirePlugin(ctx, item(), main)).toThrow();
  await changePlugin(ctx, { action: "remove", ...ref(item().card) });
  expect(installed(ctx)).toEqual([]);
  expect(existsSync(active.dir)).toBeTrue();
  await local.release();
  expect(existsSync(active.dir)).toBeTrue();
  await remote.release();
  expect(existsSync(active.dir)).toBeFalse();
});

test("предпросмотр показывает новое требование OAuth и изменённые параметры без значений", async () => {
  const card = await install();
  const update = input("2");
  update.manifest.parts = [
    {
      kind: "mcp",
      name: "service",
      server: {
        type: "http",
        url: "https://v2.example.test/mcp",
        oauth: true,
        headers: { "Accept-Language": "synthetic-team" },
      },
    },
  ];
  const r = await stage(ctx, { ...update, replaceId: card.id });
  const preview = previewChange(ctx, { action: "install", reviewId: r.reviewId, parts });
  expect(preview.issues.join()).toContain("OAuth");
  expect(preview.issues.join()).toContain("Accept-Language");
  expect(preview.issues.join()).not.toContain("synthetic-team");
  expect(item().card).toEqual(card);
});

test("избранное и отзыв у А не влияют на Б, повторное enable не оживляет старый снимок", async () => {
  await changePlugin(ctx, enable(await install(), analyst));
  await changePlugin(ctx, enable(item().card));
  const both = item();
  await changePlugin(ctx, { action: "favorite", value: true, ...ref(both.card) });
  await acquirePlugin(ctx, both, main).release();
  await changePlugin(ctx, { action: "disable", profile: analyst, ...ref(item().card) });
  await acquirePlugin(ctx, both, main).release();
  await changePlugin(ctx, enable(item().card, analyst));
  expect(() => acquirePlugin(ctx, both, analyst)).toThrow();
  await acquirePlugin(ctx, both, main).release();
});

test("удаление из другого процесса не опережает закрытие владельца", async () => {
  const { runArgv, toAbsPath } = await import("@luna/core");
  await changePlugin(ctx, enable(await install()));
  const before = item();
  const hold = acquirePlugin(ctx, before, main, false, true);
  try {
    const code = `import {changePlugin} from "./src/plugins/lifecycle.ts";
 await changePlugin({env:process.env,sessionId:"second",root:null},${JSON.stringify({ action: "remove", ...ref(before.card) })});`;
    const result = await runArgv([process.execPath, "--no-env-file", "--no-install", "-e", code], {
      env: { ...ctx.env, HOME: base },
      cwd: toAbsPath(join(import.meta.dir, "..")),
      timeoutMs: 3000,
    });
    expect(result.exitCode).toBe(0);
    expect(installed(ctx)).toHaveLength(0);
    expect(existsSync(before.dir)).toBeTrue();
    for (let i = 0; i < 40 && !hold.signal.aborted; i++) await Bun.sleep(40);
    expect(hold.signal.aborted).toBeTrue();
  } finally {
    await hold.release();
  }
  expect(existsSync(before.dir)).toBeFalse();
});

test("скрытые проектные права видны флагом, без выдачи чужих профилей", async () => {
  await changePlugin(ctx, enable(await install(), analyst));
  expect(item(other).card).toMatchObject({ profiles: [], hasOtherGrants: true });
  expect(item().card.hasOtherGrants).toBe(false);
});
test("замена stdio показывает отличия args и cwd без значений", async () => {
  function kit(arg: string, cwd: string) {
    const source = input();
    source.manifest.parts = [
      {
        kind: "mcp",
        name: "service",
        server: { type: "stdio", command: "runner", args: ["--mode", arg], cwd },
      },
    ];
    return source;
  }
  const card = await install(kit("hiddenOne", "./a"));
  const review = await stage(ctx, { ...kit("hiddenTwo", "./b"), replaceId: card.id });
  const preview = previewChange(ctx, { action: "install", reviewId: review.reviewId, parts });
  expect(preview.issues.join()).toMatch(/аргумент/i);
  expect(preview.issues.join()).toMatch(/рабоч(ая|ий|ую)/i);
  expect(preview.issues.join()).not.toContain("hidden");
});
