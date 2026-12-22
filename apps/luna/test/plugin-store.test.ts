import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitImport, type StageInput, stage } from "../src/plugins/import.ts";
import { installed, type PluginContext, verifyInstalled } from "../src/plugins/store.ts";

let base: string, home: string, ctx: PluginContext;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "luna-plugin-"));
  home = join(base, "luna", "plugins");
  ctx = { env: { XDG_CONFIG_HOME: base, LUNA_DB: join(base, "db") }, root: base, sessionId: "one" };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
const bytes = (s: string) => new TextEncoder().encode(s);
function source(): StageInput {
  return {
    origin: "Example",
    scope: "user",
    tree: new Map([
      ["notes/SKILL.md", bytes("task")],
      ["plugin.json", bytes("{}")],
    ]),
    manifest: {
      format: "portable",
      name: "kit",
      version: "1",
      description: "",
      issues: [],
      parts: [
        { kind: "skill", name: "notes", path: "notes/SKILL.md" },
        { kind: "mcp", name: "local", server: { type: "stdio", command: "never-run" } },
        { kind: "unsupported", name: "hook" },
      ],
    },
  };
}
async function install(input = source()) {
  const { reviewId } = await stage(ctx, input);
  return commitImport(ctx, reviewId, ["skill:notes"]);
}
function firstInstalled() {
  const result = installed(ctx)[0];
  if (!result) throw Error("missing");
  return result;
}
const index = () => readFileSync(join(home, "index.json"), "utf8");

test("проверенная копия, выбранные части без автоматического включения, повтор без дубликата", async () => {
  const input = source();
  const review = await stage(ctx, input);
  review.parts.length = 0;
  input.manifest.name = "changed";
  expect(installed(ctx)).toEqual([]);
  const card = await commitImport(ctx, review.reviewId, ["skill:notes"]);
  expect(card).toMatchObject({ name: "kit", enabled: false, profiles: [], installed: true });
  expect(card.parts).toHaveLength(1);
  expect(card.parts[0]?.name).toBe("notes");
  const item = firstInstalled();
  expect(item.card).toEqual(card);
  expect(readFileSync(join(item.dir, "notes/SKILL.md"), "utf8")).toBe("task");
  expect(await install({ ...source(), tree: new Map([...input.tree].reverse()) })).toEqual(card);
  expect(installed(ctx)).toHaveLength(1);
  expect(readdirSync(join(base, "luna"))).toEqual(["plugins"]);
  await expect(commitImport(ctx, review.reviewId, ["skill:notes"])).rejects.toMatchObject({
    status: 409,
  });
  writeFileSync(join(item.dir, "notes/SKILL.md"), "edit");
  expect(installed(ctx)[0]?.card).toEqual(card);
  await expect(verifyInstalled(ctx, item)).rejects.toThrow();
  await expect(install()).rejects.toThrow();
});

test("сверка повторно читает локальный источник, замечает подмену карты и сохраняет индекс", async () => {
  await install();
  const original = index();
  const input = source();
  const r = await stage(ctx, input);
  input.tree.get("notes/SKILL.md")?.fill(0);
  await expect(commitImport(ctx, r.reviewId, ["skill:notes"])).rejects.toMatchObject({
    status: 409,
  });
  await expect(install({ ...source(), recheck: async () => input.tree })).rejects.toThrow();
  const ctrl = new AbortController();
  const review = await stage(ctx, {
    ...source(),
    recheck: async () => {
      ctrl.abort();
      return source().tree;
    },
  });
  await expect(commitImport(ctx, review.reviewId, ["skill:notes"], ctrl.signal)).rejects.toThrow();
  expect(index()).toBe(original);
  expect(readdirSync(join(home, "objects"))).toHaveLength(1);
});

test("привязка просмотра к сессии, проекту, сроку и списку частей", async () => {
  const other = join(base, "other");
  mkdirSync(other);
  const r = await stage(ctx, source());
  for (const different of [
    { ...ctx, root: null },
    { ...ctx, root: other },
    { ...ctx, sessionId: "two" },
  ]) {
    await expect(commitImport(different, r.reviewId, ["skill:notes"])).rejects.toThrow();
  }
  for (const parts of [[], ["skill:x"], ["unsupported:hook"], ["skill:notes", "skill:notes"]]) {
    const review = await stage(ctx, source());
    await expect(commitImport(ctx, review.reviewId, parts)).rejects.toThrow();
  }
  await expect(
    stage({ ...ctx, root: null }, { ...source(), scope: "project" }),
  ).rejects.toMatchObject({ status: 403 });
  const now = Date.now;
  try {
    Date.now = () => now() + 601000;
    await expect(commitImport(ctx, r.reviewId, ["skill:notes"])).rejects.toMatchObject({
      status: 409,
    });
  } finally {
    Date.now = now;
  }
  expect(installed(ctx)).toEqual([]);
});

test("недопустимые имена, коллизии, секреты и пределы проверяются и для готовой карты", async () => {
  for (const path of [
    "../out",
    "/out",
    "C:foo",
    "a\\b",
    "x//y",
    "con.txt",
    "notes",
    "NOTES/file",
    `${"a/".repeat(32)}x`,
  ]) {
    const input = source();
    await expect(
      stage(ctx, { ...input, tree: new Map(input.tree).set(path, bytes("x")) }),
    ).rejects.toThrow();
  }
  const input = source();
  const tree = new Map(input.tree);
  tree.set("plugin.json", new Uint8Array(1024 * 1024 + 1));
  await expect(stage(ctx, { ...input, tree })).rejects.toMatchObject({ status: 413 });
  tree.set("plugin.json", bytes('{"env":{"API_KEY":"synthetic-value"}}'));
  await expect(stage(ctx, { ...input, tree })).rejects.toThrow();
  tree.set("plugin.json", bytes("{}"));
  tree.set(".env", bytes("secret"));
  tree.set(".git/x", bytes("x"));
  tree.set("private.pem", bytes("private"));
  const review = await stage(ctx, { ...input, tree });
  expect(review.issues.join(" ")).toContain(".env");
  await commitImport(ctx, review.reviewId, ["skill:notes"]);
  expect(readdirSync(firstInstalled().dir).sort()).toEqual(["notes", "plugin.json"]);
});

test("direct без архива, отклонение явных секретов", async () => {
  const input = source();
  input.tree = new Map();
  input.manifest.format = "mcp";
  for (const server of [
    {
      type: "http" as const,
      url: "https://example.test",
      headers: { Authorization: "Bearer synthetic" },
    },
    { type: "http" as const, url: "https://test:secret@example.test" },
    { type: "stdio" as const, command: "x", args: ["--token", "synthetic"] },
  ]) {
    input.manifest.parts = [{ kind: "mcp", name: "example", server }];
    await expect(stage(ctx, input)).rejects.toThrow();
  }
  input.manifest.parts = [
    {
      kind: "mcp",
      name: "example",
      server: { type: "http", url: "https://example.test/mcp", oauth: true },
    },
  ];
  const r = await stage(ctx, input);
  await commitImport(ctx, r.reviewId, ["mcp:example"]);
  expect(installed(ctx)[0]?.card.parts[0]?.server?.oauth).toBeTrue();
  expect(existsSync(join(base, "luna", "mcp.json"))).toBeFalse();
  expect(index()).not.toContain("synthetic");
});

test("ссылки в хранилище не ведут к чтению или записи вовне", async () => {
  const outside = join(base, "outside");
  mkdirSync(outside);
  mkdirSync(home, { recursive: true });
  symlinkSync(outside, join(home, "objects"), "junction");
  await expect(install()).rejects.toThrow();
  expect(readdirSync(outside)).toEqual([]);
  rmSync(join(home, "objects"));
  const item = await install();
  const dir = firstInstalled().dir;
  rmSync(dir, { recursive: true });
  symlinkSync(outside, dir, "junction");
  await expect(install()).rejects.toThrow();
  expect(installed(ctx)[0]?.card.id).toBe(item.id);
  expect(readdirSync(outside)).toEqual([]);
});

test("замена каталога объектов ссылкой во время повторного чтения не допускает публикации вовне", async () => {
  const outside = join(base, "outside");
  mkdirSync(outside);
  const input = source();
  await expect(
    install({
      ...input,
      recheck: async () => {
        const dir = join(home, "objects");
        rmSync(dir, { recursive: true });
        symlinkSync(outside, dir, "junction");
        return input.tree;
      },
    }),
  ).rejects.toThrow();
  expect(readdirSync(outside)).toEqual([]);
  expect(installed(ctx)).toEqual([]);
});

test("для direct отпечаток различает адреса даже без архива", async () => {
  for (const host of ["a", "b"]) {
    const input = source();
    input.tree = new Map();
    input.manifest.format = "mcp";
    input.manifest.parts = [
      {
        kind: "mcp",
        name: "example",
        server: { type: "http", url: `https://${host}.example.test/mcp` },
      },
    ];
    const review = await stage(ctx, input);
    await commitImport(ctx, review.reviewId, ["mcp:example"]);
  }
  const [a, b] = installed(ctx);
  if (!a || !b) throw Error("missing");
  expect(a.digest).not.toBe(b.digest);
  await verifyInstalled(ctx, b);
});

test("сверка отклоняет подмену получателя в снимке, даже если файлы совпадают", async () => {
  await install();
  const item = firstInstalled();
  item.card.parts = [
    { kind: "mcp", name: "other", server: { type: "http", url: "https://other.example.test" } },
  ];
  await expect(verifyInstalled(ctx, item)).rejects.toThrow();
});

test("при прерывании в ходе записи объекта удаляются временные файлы и сохраняется прежний индекс", async () => {
  const installedCard = await install();
  const original = index();
  const input = source();
  const tree = new Map(input.tree);
  for (let i = 0; i < 100; i++) tree.set(`docs/${i}`, bytes("ok"));
  const review = await stage(ctx, { ...input, tree, replaceId: installedCard.id });
  const objects = join(home, "objects");
  const previous = readdirSync(objects);
  const ctrl = new AbortController();
  const watch = setInterval(() => {
    if (readdirSync(objects).some((name) => name.startsWith(".stage-")))
      ctrl.abort(new Error("cancelled"));
  }, 1);
  try {
    await expect(
      commitImport(ctx, review.reviewId, ["skill:notes"], ctrl.signal),
    ).rejects.toThrow();
    expect(ctrl.signal.aborted).toBeTrue();
  } finally {
    clearInterval(watch);
  }
  expect(index()).toBe(original);
  expect(readdirSync(objects)).toEqual(previous);
});

test("очистка следов прерванной записи не затрагивает посторонние файлы", async () => {
  await install();
  const temp = join(home, "objects", ".stage-A012bc");
  const indexTemp = join(home, ".index.json.123.abc012de.tmp");
  const unrelated = join(home, "notes.tmp");
  mkdirSync(temp);
  writeFileSync(indexTemp, "partial");
  writeFileSync(unrelated, "ok");
  await install();
  expect(existsSync(temp)).toBeFalse();
  expect(existsSync(indexTemp)).toBeFalse();
  expect(readFileSync(unrelated, "utf8")).toBe("ok");
});

test("подмена пустой карты direct при повторной проверке не проходит", async () => {
  const input = source();
  const tree = new Map<string, Uint8Array>();
  input.manifest.format = "mcp";
  input.manifest.parts = [
    { kind: "mcp", name: "example", server: { type: "http", url: "https://a.example.test" } },
  ];
  const review = await stage(ctx, { ...input, tree });
  tree.set("extra", bytes("changed"));
  await expect(commitImport(ctx, review.reviewId, ["mcp:example"])).rejects.toMatchObject({
    status: 409,
  });
});
