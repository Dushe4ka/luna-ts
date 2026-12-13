import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsPath, runArgv } from "@luna/core";
import { readReview } from "../src/review/git.ts";

let root: string, env: Record<string, string>;
async function git(...args: string[]) {
  const r = await runArgv(["git", ...args], { env, cwd: root as AbsPath, timeoutMs: 5000 });
  if (r.exitCode !== 0) throw new Error(r.output);
  return r.output.trim();
}
const history = (offset = 0) => readReview(root, env, undefined, { view: "history", offset });
const commit = (oid: string) => readReview(root, env, undefined, { view: "commit", oid });
async function add(path: string, value: string) {
  await writeFile(join(root, path), value);
  await git("add", "--", path);
  await git("commit", "-m", value);
  return git("rev-parse", "HEAD");
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "review-history-")));
  env = { HOME: root, PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1" };
  await git("init", "-b", "main");
  await git("config", "user.name", "Test User");
  await git("config", "user.email", "test@example.org");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("unborn history and root diff ignore the index and working tree", async () => {
  expect(await history()).toMatchObject({ history: [], files: [], canPr: false });
  const oid = await add("a", "Начало | 1");
  await add("a", "later");
  await writeFile(join(root, "a"), "private");
  await git("add", "a");
  const before = await git("count-objects");
  const result = await commit(oid);
  expect(result.files.map((f) => [f.path, f.status])).toEqual([["a", "A"]]);
  expect(result.files[0]?.diff).toContain("+Начало | 1");
  expect(result.files[0]?.diff).not.toContain("private");
  expect(await git("count-objects")).toBe(before);
  expect(await git("show", ":a")).toBe("private");
});

test("history pages have 30 entries, Unix seconds and no duplicate boundary", async () => {
  const first = await add("a", "Начало | 1");
  const time = Number(await git("log", "-1", "--format=%at"));
  for (let n = 1; n <= 30; n++) await git("commit", "--allow-empty", "-m", String(n));
  const head = await git("rev-parse", "HEAD");
  const result = await history();
  expect(result.historyHead).toBe(head);
  expect(result.history?.map((c) => c.subject)).toEqual(
    Array.from({ length: 30 }, (_, i) => String(30 - i)),
  );
  expect(result.nextOffset).toBe(30);
  const last = await history(result.nextOffset);
  expect(last.history).toEqual([{ oid: first, subject: "Начало | 1", author: "Test User", time }]);
  expect(last.nextOffset).toBeUndefined();
  expect((await history(1)).nextOffset).toBeUndefined();
  expect((await history(31)).history).toEqual([]);
  expect((await commit(head)).files).toEqual([]);
}, 15000);

test("merge uses first parent while history includes both sides", async () => {
  await add("a", "start");
  await git("switch", "-c", "side");
  const side = await add("b", "side");
  await git("switch", "main");
  await add("a", "main");
  await git("merge", "--no-ff", "-m", "merged", "side");
  const head = await git("rev-parse", "HEAD");
  expect((await history()).history?.map((c) => c.oid)).toContain(side);
  expect((await commit(head)).files.map((f) => f.path)).toEqual(["b"]);
  expect((await commit(side)).files[0]?.diff).toContain("+side");
});

test("rejects unreachable commits, tags, trees, blobs and revision expressions", async () => {
  const head = await add("a", "start");
  await git("tag", "-a", "v1", "-m", "tag");
  const tree = await git("rev-parse", "HEAD^{tree}");
  const other = await git("commit-tree", tree, "-p", head, "-m", "unreachable");
  for (const oid of [
    other,
    tree,
    await git("rev-parse", "v1"),
    await git("rev-parse", "HEAD:a"),
    "f".repeat(head.length),
    head.slice(0, 8),
    "HEAD",
    "--all",
    `${head}^`,
  ]) {
    await expect(commit(oid)).rejects.toThrow("invalid_commit");
  }
});
