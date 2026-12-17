import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsPath, runArgv, toAbsPath } from "@luna/core";
import { captureReviewBase, createTaskTree, performReview, readReview } from "../src/review/git.ts";

let dir: string, root: string, env: Record<string, string>;
const write = (file: string, value: string) => writeFile(join(root, file), value);
async function git(...args: string[]) {
  const r = await runArgv(["git", ...args], { env, cwd: root as AbsPath, timeoutMs: 5000 });
  if (r.exitCode !== 0) throw new Error(r.output);
  return r.output.trim();
}
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "review-test-")));
  root = join(dir, "project");
  env = { HOME: dir, PATH: process.env.PATH ?? "", XDG_STATE_HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  await mkdir(root);
  await git("init", "-b", "main");
  await git("config", "--global", "user.name", "Test User");
  await git("config", "--global", "user.email", "test@example.org");
  await write("a", "base\n");
  await write("b", "other\n");
  await git("add", ".");
  await git("commit", "-m", "base");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("review keeps private blobs outside git, preserves unrelated staged content", async () => {
  await write("b", "staged");
  await git("add", "b");
  await write("b", "unstaged");
  await write("private", "secret");
  await write("-[a]", "new");
  await git("config", "core.hooksPath", dir);
  await writeFile(join(dir, "reference-transaction"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const before = await git("count-objects");
  const r = await readReview(root, env);
  expect(await git("count-objects")).toBe(before);
  expect(r.files.find((f) => f.path === "private")?.diff).toContain("+secret");
  const next = await performReview(root, env, {
    action: "commit",
    message: "selected",
    paths: ["-[a]"],
    revision: r.revision,
  });
  expect(next.files.map((f) => f.path)).toEqual(["b", "private"]);
  expect(await git("show", ":b")).toBe("staged");
  expect(await git("show", "HEAD:b")).toBe("other");
  expect(await git("show", "HEAD:-[a]")).toBe("new");
  expect(await git("log", "-1", "--format=%an <%ae>")).toBe("Test User <test@example.org>");
  const hash = await git("hash-object", "private");
  expect(await Bun.file(join(root, ".git/objects", hash.slice(0, 2), hash.slice(2))).exists()).toBe(
    false,
  );
});
test("staged-only and deleted paths, working copy remains intact", async () => {
  await write("a", "index");
  await git("add", "a");
  await write("a", "base\n");
  await rm(join(root, "b"));
  const { files, revision } = await readReview(root, env);
  expect(files.find((f) => f.path === "a")?.diff).toContain("+index");
  await performReview(root, env, {
    action: "commit",
    message: "staged",
    paths: ["a", "b"],
    revision,
  });
  expect(await git("show", "HEAD:a")).toBe("index");
  expect(await git("ls-files")).toBe("a");
  expect(await readFile(join(root, "a"), "utf8")).toBe("base\n");
});
test("revision includes hidden diff bytes and binary content", async () => {
  await write("large", "a".repeat(200000));
  await write("binary", "\0one");
  const r = await readReview(root, env);
  expect(r.truncated).toBe(true);
  expect(r.files.find((f) => f.path === "binary")?.binary).toBe(true);
  await write("binary", "\0two");
  await expect(
    performReview(root, env, {
      action: "commit",
      paths: ["large"],
      message: "test",
      revision: r.revision,
    }),
  ).rejects.toThrow("review_changed");
});
test("worktree starts at HEAD, rejects subdirectories and unsafe PRs", async () => {
  await mkdir(join(root, "sub"));
  await expect(createTaskTree(join(root, "sub"), env)).rejects.toThrow("not_git");
  await write("a", "dirty");
  const tree = await createTaskTree(root, env);
  expect(tree.projectRoot).toBe(toAbsPath(root));
  expect(tree.workdir).toBe(toAbsPath(tree.workdir));
  expect(tree.workdir.startsWith(join(toAbsPath(dir), "luna", "worktrees"))).toBe(true);
  root = tree.workdir;
  expect(await readFile(join(root, "a"), "utf8")).toBe("base\n");
  await write("x", "file");
  const r = await readReview(root, env, tree);
  expect(r.branch).toBe(tree.branch);
  const next = await performReview(
    root,
    env,
    { action: "commit", paths: ["x"], message: "test", revision: r.revision },
    tree,
  );
  expect(next.commits).toBe(1);
  expect(next.files).toEqual([]);
  const task = await readReview(root, env, tree, { view: "task" });
  expect(task.files.map((f) => f.path)).toEqual(["x"]);
  expect(task.base).toBe(tree.base);
  expect(task.canPr).toBe(false);
  await git("switch", "-c", "other");
  const changed = await readReview(root, env, tree);
  await expect(
    performReview(
      root,
      env,
      { action: "pr", title: "t", body: "", revision: changed.revision },
      tree,
    ),
  ).rejects.toThrow("unsafe_branch");
}, 20_000);
test("unfinished merge blocks review", async () => {
  await write(".git/MERGE_HEAD", await git("rev-parse", "HEAD"));
  await expect(readReview(root, env)).rejects.toThrow("git_failed");
});

test("unmerged index without MERGE_HEAD is not staged by review", async () => {
  const oid = await git("rev-parse", "HEAD:a");
  const result = await runArgv(["git", "update-index", "--index-info"], {
    env,
    cwd: root as AbsPath,
    timeoutMs: 5000,
    input: `0 ${"0".repeat(oid.length)}\ta\n100644 ${oid} 2\ta\n`,
  });
  expect(result.exitCode).toBe(0);
  await expect(readReview(root, env)).rejects.toThrow("git_failed");
  expect(await git("ls-files", "-u")).toContain(oid);
});

for (const fail of [false, true])
  test.skipIf(process.platform === "win32")(
    fail
      ? "gh failure after successful push reports pr_failed_after_push"
      : "only explicit pr pushes reviewed SHA to origin and creates draft",
    async () => {
      const tree = await createTaskTree(root, env);
      root = tree.workdir;
      await write("change", "new");
      await git("add", "change");
      await git("commit", "-m", "new");
      await git("remote", "add", "origin", "https://github.com/example/repo.git");
      const sha = await git("rev-parse", "HEAD");
      const bin = join(dir, "bin");
      await mkdir(bin);
      const actual = Bun.which("git");
      if (!actual) throw new Error("git unavailable");
      const offline = { ...env, PATH: bin, REAL_GIT: actual, LOG: join(dir, "log") };
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh
for arg do
  if [ "$arg" = push ]; then printf '%s\\n' "$@" >> "$LOG"; exit 0; fi
done
exec "$REAL_GIT" "$@"
`,
        { mode: 0o755 },
      );
      const missing = await readReview(root, offline, tree);
      expect(missing.canPr).toBe(false);
      expect(missing).toMatchObject({ prTarget: "example/repo", baseBranch: "main" });
      const action = {
        action: "pr" as const,
        title: "test",
        body: "body",
        revision: missing.revision,
      };
      await expect(performReview(root, offline, action, tree)).rejects.toThrow("gh_unavailable");
      await writeFile(
        join(bin, "gh"),
        `#!/bin/sh
if [ "$1" = --version ]; then exit 0; fi
printf '%s\\n' "$@" >> "$LOG"
${fail ? "exit 1" : "echo https://github.com/example/repo/pull/12"}
`,
        { mode: 0o755 },
      );
      expect((await readReview(root, offline, tree)).canPr).toBe(true);
      expect(await Bun.file(offline.LOG).exists()).toBe(false);
      const attempt = performReview(root, offline, action, tree);
      if (fail) await expect(attempt).rejects.toThrow("pr_failed_after_push");
      else
        expect(await attempt).toMatchObject({
          prUrl: "https://github.com/example/repo/pull/12",
          prTarget: "example/repo",
          baseBranch: "main",
        });
      const log = await readFile(offline.LOG, "utf8");
      expect(log).toContain("credential.https://github.com.helper=!gh auth git-credential");
      const argv = log.trimEnd().split("\n");
      expect(argv.slice(argv.indexOf("push"))).toEqual([
        "push",
        "--no-follow-tags",
        "--recurse-submodules=no",
        "origin",
        `${sha}:refs/heads/${tree.branch}`,
        "pr",
        "create",
        "--draft",
        "--repo",
        "example/repo",
        "--base",
        "main",
        "--head",
        tree.branch,
        "--title",
        action.title,
        "--body",
        action.body,
      ]);
      expect(log).not.toContain("--force");
    },
  );

for (const reverse of [false, true]) {
  test(`partial file/directory replacement cannot delete unselected paths (reverse=${reverse})`, async () => {
    await rm(join(root, "a"));
    await mkdir(join(root, "a"));
    await write("a/b", "child");
    if (reverse) {
      await git("add", "-A");
      await git("commit", "-m", "directory");
      await rm(join(root, "a"), { recursive: true });
      await write("a", "regular");
    }
    const { revision } = await readReview(root, env);
    const head = await git("rev-parse", "HEAD");
    const action = {
      action: "commit" as const,
      message: "replace",
      revision,
      paths: [reverse ? "a" : "a/b"],
    };
    await expect(performReview(root, env, action)).rejects.toThrow("review_changed");
    expect(await git("rev-parse", "HEAD")).toBe(head);
    expect(await git("diff", "--cached", "--name-only")).toBe("");
    expect((await performReview(root, env, { ...action, paths: ["a", "a/b"] })).files).toEqual([]);
  });
}

test("selected staged and unstaged edits cannot overwrite each other", async () => {
  await write("a", "one");
  await git("add", "a");
  await write("a", "two");
  const { revision } = await readReview(root, env);
  await expect(
    performReview(root, env, { action: "commit", message: "test", paths: ["a"], revision }),
  ).rejects.toThrow("staged_conflict");
  expect(await git("show", ":a")).toBe("one");
  expect(await git("show", "HEAD:a")).toBe("base");
  expect(await readFile(join(root, "a"), "utf8")).toBe("two");
});

test("isolated commit after switching branch is unsafe even with a fresh review", async () => {
  const tree = await createTaskTree(root, env);
  root = tree.workdir;
  await write("a", "change");
  const old = await readReview(root, env, tree);
  await git("switch", "-c", "other");
  for (const { revision } of [old, await readReview(root, env, tree)]) {
    await expect(
      performReview(root, env, { action: "commit", message: "test", paths: ["a"], revision }, tree),
    ).rejects.toThrow("unsafe_branch");
  }
  expect(await git("rev-parse", "HEAD")).toBe(tree.base);
});

test.skipIf(process.platform === "win32")(
  "index update between snapshot and lock aborts commit",
  async () => {
    await write("a", "change");
    await write("b", "external");
    const { revision } = await readReview(root, env);
    const actual = Bun.which("git");
    if (!actual) throw new Error("git unavailable");
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
for arg do
  if [ "$arg" = write-tree ]; then
    (unset GIT_INDEX_FILE; "$REAL_GIT" add b) || exit 1
  fi
done
exec "$REAL_GIT" "$@"
`,
      { mode: 0o755 },
    );
    await expect(
      performReview(
        root,
        { ...env, REAL_GIT: actual, PATH: bin },
        { action: "commit", message: "test", paths: ["a"], revision },
      ),
    ).rejects.toThrow("review_changed");
    expect(await git("show", ":b")).toBe("external");
    expect(await git("show", "HEAD:a")).toBe("base");
    expect(await Bun.file(join(root, ".git/index.lock")).exists()).toBe(false);
  },
);

test("system metadata is excluded from review only, before truncation and revision checks", async () => {
  const initial = await readReview(root, env);
  await mkdir(join(root, "sub"));
  for (const path of [
    "sub/.DS_Store",
    "._cover.png",
    ".localized",
    ".LSOverride",
    "Thumbs.db",
    "sub/Desktop.ini",
    "ehthumbs_vista.db",
    "ehthumbs.db",
    ".directory",
    ".fuse_hidden000000000000abcd",
    ".nfs0000000000001234",
  ])
    await write(path, "metadata");
  for (const folder of [
    "__MACOSX",
    ".AppleDouble",
    ".Spotlight-V100",
    ".fseventsd",
    ".Trashes",
    "$RECYCLE.BIN",
    ".Trash",
    ".Trash-1000",
  ]) {
    await mkdir(join(root, folder));
    await write(`${folder}/metadata`, "hidden");
  }
  const hidden = await readReview(root, env);
  expect(hidden.files).toEqual([]);
  expect(hidden.revision).toBe(initial.revision);
  expect(await git("status", "--porcelain", "-uall")).toContain("?? sub/.DS_Store");
  await expect(
    performReview(root, env, {
      action: "commit",
      revision: hidden.revision,
      paths: ["sub/.DS_Store"],
      message: "hidden",
    }),
  ).rejects.toThrow("no_changes");
  expect(await readFile(join(root, "sub/.DS_Store"), "utf8")).toBe("metadata");
  expect(await Bun.file(join(root, ".gitignore")).exists()).toBe(false);
});

test("tracked and explicitly staged metadata stays visible, including deletions", async () => {
  await write(".DS_Store", "base");
  await write("desktop.ini", "base");
  await git("add", ".DS_Store", "desktop.ini");
  await git("commit", "-m", "tracked metadata");
  await write(".DS_Store", "changed");
  await rm(join(root, "desktop.ini"));
  await write("Thumbs.db", "staged");
  await git("add", "Thumbs.db");
  const r = await readReview(root, env);
  expect(Object.fromEntries(r.files.map((f) => [f.path, f.status]))).toEqual({
    ".DS_Store": "M",
    "desktop.ini": "D",
    "Thumbs.db": "A",
  });
});

test("review follows HEAD after partial, external and full commits and honours project rules", async () => {
  await write(".gitignore", "ignored.txt\n!explicit/.DS_Store\n");
  await mkdir(join(root, "explicit"));
  await write("explicit/.DS_Store", "intentional");
  await write("ignored.txt", "ignored");
  await write("a", "first");
  // На Windows Git может пропустить запись того же размера в пределах одного тика mtime.
  await write("b", "second change");
  const visible = [
    ".directory.ts",
    ".env.example",
    ".nfs-config",
    "app.msi",
    "backup~",
    "logo.png",
  ];
  for (const path of visible) await write(path, "x");
  const all = await readReview(root, env);
  expect(all.files.map((f) => f.path).sort()).toEqual(
    [...visible, "a", "b", ".gitignore", "explicit/.DS_Store"].sort(),
  );
  await write(".DS_Store", "new");
  const next = await performReview(root, env, {
    action: "commit",
    paths: ["a"],
    revision: all.revision,
    message: "one",
  });
  expect(next.files.some((f) => f.path === "a")).toBe(false);
  expect(next.files.some((f) => f.path === "b")).toBe(true);
  expect(await git("show", "HEAD:b")).toBe("other");
  expect(await git("show", ":b")).toBe("other");
  await git("add", "b");
  expect(await git("show", ":b")).toBe("second change");
  await git("commit", "-m", "agent");
  const after = await readReview(root, env);
  expect(after.files.some((f) => f.path === "b")).toBe(false);
  const clean = await performReview(root, env, {
    action: "commit",
    paths: after.files.map((f) => f.path),
    revision: after.revision,
    message: "remaining",
  });
  expect(clean.files).toEqual([]);
  expect(await git("ls-files", "--", ".DS_Store")).toBe("");
  await write("a", "third");
  expect((await readReview(root, env)).files.map((f) => f.path)).toEqual(["a"]);
}, 30000);

test("task view combines committed and uncommitted changes, scoped to the saved branch", async () => {
  await write(".DS_Store", "metadata");
  const start = await captureReviewBase(root, env);
  expect(start).toMatchObject({
    head: await git("rev-parse", "HEAD"),
    branch: "main",
    initialDirty: false,
  });
  const task = () => readReview(root, env, undefined, { view: "task" }, start);
  await write("a", "first\n");
  expect((await captureReviewBase(root, env))?.initialDirty).toBe(true);
  await git("add", "a");
  await git("commit", "-m", "first");
  await write("b", "second\n");
  const result = await task();
  expect(result.commits).toBe(1);
  expect(result.files.map((f) => f.path)).toEqual(["a", "b"]);
  expect(result.files[0]?.diff).toContain("+first");
  expect((await readReview(root, env)).files.map((f) => f.path)).toEqual(["b"]);
  await expect(
    performReview(root, env, {
      action: "commit",
      paths: ["b"],
      revision: result.revision,
      message: "no",
    }),
  ).rejects.toThrow("review_changed");
  await write("a", "base\n");
  expect((await task()).files.map((f) => f.path)).toEqual(["b"]);
  await git("switch", "-c", "side");
  await expect(task()).rejects.toThrow("review_diverged");
  await expect(readReview(root, env, undefined, { view: "task" })).rejects.toThrow(
    "review_base_missing",
  );
}, 30000);

test("new repository keeps the empty baseline after the first commit", async () => {
  await git("switch", "--orphan", "fresh");
  const base = await captureReviewBase(root, env);
  expect(base?.head).toBe("");
  const task = () => readReview(root, env, undefined, { view: "task" }, base);
  expect((await task()).files).toEqual([]);
  await write("first", "first\n");
  await git("add", "first");
  await git("commit", "-m", "first");
  const result = await task();
  expect(result.commits).toBe(1);
  expect(result.files[0]?.status).toBe("A");
  expect(result.files[0]?.diff).toContain("+first");
}, 30000);
