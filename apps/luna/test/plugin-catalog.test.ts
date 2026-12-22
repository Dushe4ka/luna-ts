import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listLibrary, refreshSource } from "../src/plugins/catalog.ts";
import { download } from "../src/plugins/sources.ts";

test("1000 local entries require no archives; invalid replacement leaves old snapshot", async () => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "catalog-")));
  const ctx = { sessionId: "a", env: { XDG_CONFIG_HOME: tmp }, root: null };
  const file = join(tmp, "catalog.json");
  const signal = new AbortController().signal;
  const policy = { mode: "local" as const };
  try {
    const entries = Array.from({ length: 1000 }, (_, i) => ({
      id: String(i),
      name: "Отчёт " + i,
      version: "1",
      path: i + ".zip",
      sha256: "a".repeat(64),
      platforms: [process.platform],
    }));
    writeFileSync(file, JSON.stringify({ version: 1, entries }));
    await refreshSource(ctx, { path: file }, policy, signal);
    const page = listLibrary(ctx, policy, "Отчёт");
    expect(page.total).toBe(1000);
    expect(page.items).toHaveLength(40);
    expect(page.next).toBe(40);
    expect(listLibrary(ctx, policy, "ОТЧЁТ 999").total).toBe(1);
    for (const bad of [
      "../private.zip",
      " /moved.zip",
      " ../moved.zip",
      "D:/file.zip",
      "file:///tmp/bad.zip",
      "a%2fb.zip",
      "/absolute.zip",
    ]) {
      writeFileSync(file, JSON.stringify({ version: 1, entries: [{ ...entries[0], path: bad }] }));
      await expect(refreshSource(ctx, { path: file }, policy, signal)).rejects.toThrow();
    }
    rmSync(file);
    expect(listLibrary(ctx, policy, "отчёт").total).toBe(1000);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
test("blocked hosts, cross-site redirects, maximum size and cancellation", async () => {
  let n = 0;
  const fetcher = async () => {
    n++;
    return Response.redirect("https://other.test/file.zip", 302);
  };
  const signal = new AbortController().signal;
  const url = "https://service.test/file.zip";
  await expect(download(url, { mode: "local" }, signal, 300, fetcher)).rejects.toThrow();
  expect(n).toBe(0);
  await expect(download(url, { mode: "online" }, signal, 300, fetcher)).rejects.toThrow();
  expect(n).toBe(1);
  await expect(
    download(url, { mode: "online" }, signal, 2, async () => new Response("123")),
  ).rejects.toThrow();
  await expect(
    download(url, { mode: "online" }, AbortSignal.abort(), 2, fetcher),
  ).rejects.toThrow();
  expect(n).toBe(1);
});

test("обновление индекса не меняет адрес уже выбранной записи, закреплённая сумма проверяется и в кеше", async () => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "catalog-pin-")));
  const ctx = { sessionId: "a", env: { XDG_CONFIG_HOME: tmp }, root: null };
  const file = join(tmp, "catalog.json");
  const signal = new AbortController().signal;
  const { readEntry } = await import("../src/plugins/catalog.ts");
  const { library } = await import("../src/plugins/store.ts");
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const policy = { mode: "local" as const, catalogDigests: { [file]: "" } };
  const save = async (path: string) => {
    const raw = JSON.stringify(
      {
        version: 1,
        entries: [{ id: "one", name: "demo", version: "1", path, sha256: "a".repeat(64) }],
      },
      null,
      2,
    );
    writeFileSync(file, raw);
    await expect(refreshSource(ctx, { path: file }, policy, signal)).rejects.toMatchObject({
      status: 403,
    });
    policy.catalogDigests[file] = createHash("sha256").update(raw).digest("hex");
    await refreshSource(ctx, { path: file }, policy, signal);
    const item = listLibrary(ctx, policy).items.find((entry) => !entry.curated);
    if (!item) throw Error("empty");
    return item.id;
  };
  try {
    const old = await save("original.zip");
    expect(await save("changed.zip")).not.toBe(old);
    await expect(readEntry(ctx, old, policy, signal)).rejects.toMatchObject({ status: 409 });
    const cache = join(library(ctx), "catalogs.json");
    writeFileSync(cache, readFileSync(cache, "utf8").replace("changed.zip", "replaced.zip"));
    expect(() => listLibrary(ctx, policy)).toThrow();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
