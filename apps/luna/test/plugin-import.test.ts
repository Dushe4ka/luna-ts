import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitImport, type StageInput, stage } from "../src/plugins/import.ts";

const roots: string[] = [];
function context() {
  const root = mkdtempSync(join(tmpdir(), "luna-import-"));
  roots.push(root);
  return { root, sessionId: "demo", env: { XDG_CONFIG_HOME: root, LUNA_DB: join(root, "db") } };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const data = new TextEncoder();
function input(): StageInput {
  return {
    origin: "kit",
    scope: "user",
    tree: new Map([["SKILL.md", data.encode("demo")]]),
    manifest: {
      format: "skill",
      name: "demo",
      version: "1",
      issues: [],
      description: "",
      parts: [{ kind: "skill", name: "demo", path: "SKILL.md" }],
    },
  };
}
test("готовая карта ограничивает и неявных родителей", async () => {
  const tree = new Map(input().tree);
  for (let i = 0; i < 2048; i++) tree.set(`d${i}/x`, new Uint8Array());
  await expect(stage(context(), { ...input(), tree })).rejects.toMatchObject({ status: 413 });
});
test("дополнительный JSON не обходит проверку секретов размером или ошибкой разбора", async () => {
  for (const value of [
    '{"API_KEY":"DUMMY"}',
    '{"API_KEY":"DUMMY",}',
    `{"API_KEY":"DUMMY"}${" ".repeat(1024 * 1024)}`,
  ]) {
    const tree = new Map(input().tree).set("other/settings.json", data.encode(value));
    await expect(stage(context(), { ...input(), tree })).rejects.toThrow();
  }
});
test("диагностический текст не создаёт второй объект", async () => {
  const ctx = context();
  const install = async (issues: string[]) => {
    const src = input();
    src.manifest.issues = issues;
    const r = await stage(ctx, src);
    return commitImport(ctx, r.reviewId, ["skill:demo"]);
  };
  expect((await install(["a"])).id).toBe((await install(["b"])).id);
});
test("pending учитывает весь удерживаемый буфер даже у коротких представлений", async () => {
  const tree = new Map(input().tree);
  for (let i = 0; i < 9; i++)
    tree.set(
      String(i),
      new Uint8Array(new ArrayBuffer(2, { maxByteLength: 64 * 1024 * 1024 })).subarray(0, 1),
    );
  await expect(stage(context(), { ...input(), tree })).rejects.toMatchObject({ status: 413 });
});
test("резерв общей очереди удерживается до завершения commit и возвращается при ошибке", async () => {
  const ctx = context();
  const tree = new Map(input().tree).set(
    "ref",
    new Uint8Array(new ArrayBuffer(1, { maxByteLength: 260 * 1024 * 1024 })),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const r = await stage(ctx, {
    ...input(),
    tree,
    recheck: async () => {
      await gate;
      throw new Error("cancel");
    },
  });
  const pending = commitImport(ctx, r.reviewId, ["skill:demo"]);
  try {
    await expect(stage(ctx, { ...input(), tree })).rejects.toMatchObject({ status: 413 });
  } finally {
    release();
    await expect(pending).rejects.toThrow("cancel");
  }
  const next = await stage(ctx, { ...input(), tree });
  await commitImport(ctx, next.reviewId, ["skill:demo"]);
});
test("при отмене между малыми JSON не разбирается последний файл", async () => {
  const ctrl = new AbortController();
  const tree = new Map(input().tree);
  for (let i = 0; i < 256; i++) tree.set(`${i}.json`, data.encode("{}"));
  tree.set("late.json", data.encode('{"API_KEY":"DUMMY"}'));
  setImmediate(() => ctrl.abort(new Error("stopped")));
  await expect(stage(context(), { ...input(), tree }, ctrl.signal)).rejects.toThrow("stopped");
});
