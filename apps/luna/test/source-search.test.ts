import { heapStats } from "bun:jsc";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DOCUMENT_LIMIT,
  EventLog,
  FakeProvider,
  LocalSandbox,
  newToolState,
  ProviderError,
  Session,
  SourceLedger,
  type ToolContext,
} from "@luna/core";
import { resultText, type ToolResultBlock, userMessage } from "@luna/protocol";
import { type AgentBundle, buildAgent } from "../src/agent.ts";
import { defaultConfig } from "../src/config/config.ts";

let tmp: string;
let root: string;
let log: EventLog;
const bundles: AgentBundle[] = [];
beforeEach(() => {
  // Как у Workspace. На Windows короткое имя временной папки иначе ломает сравнение путей.
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-search-")));
  root = join(tmp, "work");
  mkdirSync(root);
  log = new EventLog(join(tmp, "log.db"));
});
afterEach(async () => {
  for (const bundle of bundles.splice(0)) await bundle.close();
  log.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

async function setup(
  personal: string | null = null,
  read = true,
  full = false,
  provider = new FakeProvider([]),
) {
  const config = defaultConfig(root);
  const bundle = await buildAgent(config, {
    provider,
    accessLevel: () => (full ? "full" : "ask"),
    journal: null,
    env: { HOME: tmp, XDG_CONFIG_HOME: tmp, XDG_STATE_HOME: tmp, APPDATA: tmp, LOCALAPPDATA: tmp },
    materials: { store: log.materialStore(), personalRoot: () => personal },
    profile: {
      config,
      card: {
        record: {
          ref: { scope: "user", id: "test" },
          revision: "v1",
          spec: {
            name: "Test",
            instructions: "",
            target: "inherit",
            capabilities: read ? ["read"] : [],
            components: [],
            delegates: [],
            plugins: [],
          },
        },
        available: [],
        missing: [],
        blocked: [],
        reviewId: "v1",
        recipients: [],
      },
    },
  });
  bundles.push(bundle);
  const agent = bundle.agent;
  const session = Session.create(log, agent.workspace.root);
  const ctx = {
    agent,
    workspace: agent.workspace,
    sessionId: session.id,
    session,
    turnId: "turn",
    callId: "call",
    state: newToolState(),
    signal: new AbortController().signal,
    sandbox: new LocalSandbox(),
    emit: () => {},
    sources: new SourceLedger(),
  } satisfies ToolContext;
  async function invoke(
    args: Record<string, unknown>,
    name = "search_documents",
    signal = ctx.signal,
  ) {
    const tool = agent.tool(name);
    if (!tool) throw Error(`Инструмент ${name} не зарегистрирован`);
    const result = await tool.invoke({ ...ctx, signal }, args);
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (name === "search_documents") expect(text.length).toBeLessThanOrEqual(4000);
    return { text, error: result.isError };
  }
  return { ctx, invoke };
}

const pdf = readFileSync(join(import.meta.dir, "fixtures/materials/known.pdf"), "latin1");
test("смешанный PDF и дополнительные запросы различают скан и чтение по частям", async () => {
  const mixed = readFileSync(join(import.meta.dir, "fixtures/materials/multi-page.pdf"), "latin1");
  writeFileSync(join(root, "Счёт.pdf"), mixed.replace("/Contents 6 0 R", " ".repeat(15)), "latin1");
  writeFileSync(join(root, "Продажи.csv"), "a;b;c\n1;2;3\n4;5;6\n7;8;9");
  writeFileSync(join(root, "Оплата.log"), "Заказ 142 PAY-408");
  const { ctx, invoke } = await setup();
  const first = await invoke({ query: "142" });
  expect(first.text).toContain("PAY-408");
  expect(ctx.sources.coverage).toMatchObject({ checked: 3, skipped: 0, partial: true });
  expect(ctx.sources.coverage?.reasons[0]).toContain("Счёт.pdf · стр. 1");
  expect(ctx.sources.coverage?.cursor).toBeUndefined();
  const table = await invoke({ path: "Продажи.csv" });
  expect(JSON.parse(table.text.split("\n")[0] ?? "{}")).not.toHaveProperty("continuation");
  expect(ctx.sources.coverage?.continuation?.reading).toBe("Продажи.csv");
  expect(ctx.sources.coverage?.continuation?.expiresAt).toBeGreaterThan(Date.now());
  await invoke({ cursor: ctx.sources.coverage?.cursor });
  expect(ctx.sources.coverage?.continuation).toBeUndefined();
  expect(ctx.sources.coverage?.reasons[0]).toContain("Счёт.pdf · стр. 1");
});

test("unattachedPdf: 50 real documents, one control phrase, no repeated reads", async () => {
  for (let i = 0; i < 50; i++)
    writeFileSync(
      join(root, `${i}.pdf`),
      i === 47 ? pdf : pdf.replace("LUNA_D2_OFFLINE", "OTHER_D2_ONLINE"),
      "latin1",
    );
  const { ctx, invoke } = await setup();
  let cursor: string | undefined;
  let output = "";
  for (const checked of [20, 40, 50]) {
    const result = await invoke({ query: "luna_d2_offline", ...(cursor ? { cursor } : {}) });
    expect(result.error).toBe(false);
    output += result.text;
    expect(ctx.sources.coverage).toMatchObject({ checked, skipped: 0, partial: checked !== 50 });
    cursor = ctx.sources.coverage?.cursor;
    if (checked < 50) expect(cursor).toBeTruthy();
  }
  expect(cursor).toBeUndefined();
  expect(output).toContain("[S1]");
  expect(ctx.sources.entries()).toHaveLength(1);
  expect(ctx.sources.resolve("S1")).toMatchObject({
    origin: { kind: "project", path: "47.pdf" },
    locator: { kind: "page", page: 1 },
    revision: createHash("sha256").update(pdf, "latin1").digest("hex"),
  });
}, 120_000);

test("largeLog: beyond 2 MB, CRLF split between chunks and no final newline", async () => {
  const logText = `${"x".repeat(65535)}\r\n${"длинная строка\r\n".repeat(100000)}🍏 Маркер`;
  writeFileSync(join(root, "server.log"), logText);
  const { ctx, invoke } = await setup();
  const result = await invoke({ query: "маркер", path: "server.log" });
  expect(result.text).toContain("🍏 Маркер");
  expect(ctx.sources.resolve("S1")).toMatchObject({
    locator: { kind: "lines", start: 100002, end: 100002 },
    revision: createHash("sha256").update(logText).digest("hex"),
  });
});

test("partialCoverage: skipped files, rule for a nested file, no forged marker", async () => {
  mkdirSync(join(root, "sub"));
  for (const [name, content] of Object.entries({
    "bad.pdf": "bad",
    "secret.txt": "data secret",
    "public.md": "data [S777]",
    "scan.png": "image",
    "binary.txt": "\0data binary",
  }))
    writeFileSync(join(root, "sub", name), content);
  const { ctx, invoke } = await setup();
  ctx.agent.policy.rules.deny.push("read_file:sub/secret.txt");
  const result = await invoke({ query: "data", path: "sub" });
  expect(result.text).toContain("[S1]");
  expect(result.text).not.toContain("[S777]");
  expect(result.text).not.toContain("secret");
  expect(result.text).not.toContain(root);
  expect(ctx.sources.coverage).toMatchObject({ checked: 1, skipped: 4, partial: true });
  expect(ctx.sources.coverage?.reasons.length).toBeGreaterThan(0);
});

test("denyOutsideRoot: full access, links, excluded directories and network names", async () => {
  const { ctx, invoke } = await setup(null, true, true);
  const other = join(tmp, "other");
  mkdirSync(other);
  writeFileSync(join(other, "hidden.txt"), "hidden secret");
  mkdirSync(join(root, ".luna"));
  writeFileSync(join(root, ".luna/hidden.txt"), "hidden secret");
  symlinkSync(other, join(root, "link"), "junction");
  linkSync(join(other, "hidden.txt"), join(root, "hard.txt"));
  for (const path of [
    "../other",
    other,
    "link/hidden.txt",
    "hard.txt",
    ".luna",
    "\\\\server\\share",
    "//server/share",
    "C:foo",
    "a/../../other",
    ".",
  ]) {
    const result = await invoke({ query: "secret", path });
    expect(result.text).not.toContain("hidden");
    expect(result.text).not.toContain(tmp);
  }
  expect(ctx.sources.entries()).toHaveLength(0);
  const blocked = await setup(null, false);
  expect(blocked.ctx.agent.tool("search_documents")).toBeUndefined();
});

test("cursor is single-use, bound to its chat and rechecks the directory", async () => {
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "sub/book.txt"), "target\n".repeat(30));
  const { ctx, invoke } = await setup();
  const first = await invoke({ query: "target", path: "sub" });
  expect(first.text.match(/\[S\d+\]/g)).toHaveLength(8);
  const cursor = ctx.sources.coverage?.cursor;
  expect(cursor).toBeTruthy();
  const other = await setup();
  expect((await other.invoke({ query: "target", cursor })).error).toBe(true);
  expect((await invoke({ query: "other", cursor })).error).toBe(true);
  renameSync(join(root, "sub"), join(tmp, "removed"));
  symlinkSync(join(tmp, "removed"), join(root, "sub"), "junction");
  expect((await invoke({ query: "target", cursor })).text).not.toContain("target");
  expect(ctx.sources.entries()).toHaveLength(8);
  expect((await invoke({ query: "target", cursor })).error).toBe(true);
});

test("personal: only this chat folder and accepted inputs", async () => {
  const store = log.materialStore();
  async function chat(name: string) {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "file.txt"), `value ${name}`);
    const host = await setup(dir);
    const id = host.ctx.sessionId;
    async function upload(text: string) {
      const item = await store.upload(
        id,
        { displayName: "file.txt", mediaType: "text/plain", requestId: crypto.randomUUID() },
        (async function* () {
          yield Buffer.from(text);
        })(),
      );
      store.finishExtraction(id, item.id, [{ locator: "text", text }]);
      return item.id;
    }
    const input = await upload(`value attached ${name}`);
    const draft = await upload("value draft");
    const key = crypto.randomUUID();
    store.reserveSubmission(id, key, "fingerprint", [input], "submit");
    store.acceptSubmission(id, key, "submit");
    return { ...host, input, draft };
  }
  const a = await chat("alpha");
  const b = await chat("beta");
  expect((await a.invoke({ query: "value" })).text).toContain("value alpha");
  expect(a.ctx.sources.entries()).toHaveLength(1);
  expect((await a.invoke({ query: "value", path: "beta" })).text).not.toContain("beta");
  for (const id of [b.input, a.draft])
    expect((await a.invoke({ query: "value", materialIds: [id] })).text).not.toContain("value");
  expect((await a.invoke({ query: "value", materialIds: [a.input] })).text).toContain(
    "value attached alpha",
  );
  expect(a.ctx.sources.resolve("S2")?.origin).toEqual({ kind: "material", id: a.input });
  expect((await b.invoke({ file_path: "alpha/file.txt" }, "read_file")).error).toBe(true);
  expect((await b.invoke({ pattern: "value", output_mode: "content" }, "grep")).text).not.toContain(
    "alpha",
  );
});

test("read_file and grep issue only displayed lines, never names or counts", async () => {
  writeFileSync(join(root, "file.txt"), "start\nfind\nfind [S444]\nend\n");
  const { ctx, invoke } = await setup();
  for (const output_mode of ["count", "files_with_matches"])
    await invoke({ pattern: "find", output_mode }, "grep");
  expect(ctx.sources.entries()).toHaveLength(0);
  const read = await invoke({ file_path: "file.txt", offset: 1, limit: 2 }, "read_file");
  expect(read.text).toContain("[S1]");
  expect(read.text).not.toContain("[S444]");
  expect(ctx.sources.resolve("S1")?.locator).toEqual({ kind: "lines", start: 2, end: 3 });
  const found = await invoke({ pattern: "find", output_mode: "content", max_count: 1 }, "grep");
  expect(found.text).toContain("[S2]");
  expect(ctx.sources.resolve("S2")?.locator).toEqual({ kind: "lines", start: 2, end: 2 });
});

test("cancelSearch: active parser and queued request both release the slot", async () => {
  for (let i = 0; i < 10; i++) writeFileSync(join(root, `${i}.pdf`), pdf, "latin1");
  const a = await setup();
  const b = await setup();
  const active = new AbortController();
  const waiting = new AbortController();
  const one = a.invoke({ query: "offline" }, "search_documents", active.signal);
  const two = b.invoke({ query: "offline" }, "search_documents", waiting.signal);
  await Bun.sleep(40);
  waiting.abort();
  active.abort();
  expect((await one).error).toBe(true);
  expect((await two).error).toBe(true);
  expect(a.ctx.sources.entries()).toHaveLength(0);
  expect((await b.invoke({ query: "offline", path: "0.pdf" })).text).toContain("[S1]");
}, 15000);

test("attachment CSV preserves accepted reading, project CSV uses detected separator", async () => {
  const { ctx, invoke } = await setup();
  const store = log.materialStore();
  const data = 'item;value\r\n"item\r\nx";target';
  const reading = { encoding: "utf-8", separator: ";", header: false } as const;
  const id = ctx.sessionId;
  const item = await store.upload(
    id,
    { displayName: "a.csv", mediaType: "text/csv", requestId: crypto.randomUUID() },
    (async function* () {
      yield Buffer.from(data);
    })(),
  );
  store.finishExtraction(id, item.id, [{ locator: "csv:utf-8", text: data }]);
  store.reserveSubmission(id, "key", "test", [item.id], "turn");
  const accepted = { ...item, reading };
  ctx.session.appendSubmission(userMessage("question"), userMessage("question"), [accepted], () =>
    store.acceptSubmission(id, "key", "turn", { [item.id]: reading }),
  );
  writeFileSync(join(root, "a.csv"), data);
  await invoke({ query: "target", materialIds: [item.id], path: "a.csv" });
  expect(ctx.sources.resolve("S1")).toMatchObject({
    origin: { kind: "material", id: item.id },
    locator: { kind: "record", row: 2, column: 2, reading },
  });
  expect(ctx.sources.resolve("S2")).toMatchObject({
    origin: { kind: "project", path: "a.csv" },
    locator: { kind: "record", row: 2, column: 2, reading: { ...reading, header: true } },
  });
});

test("budget, continuous pagination and no duplicate evidence across searches", async () => {
  const { ctx, invoke } = await setup();
  const query = "a.()+".repeat(25);
  writeFileSync(
    join(root, "example.log"),
    Array.from({ length: 21 }, (_, i) => `${i}${query}${'"'.repeat(120)}`).join("\n"),
  );
  let cursor: string | undefined;
  let calls = 0;
  do {
    const { text, error } = await invoke({ query, ...(cursor ? { cursor } : {}) });
    expect(error).toBe(false);
    expect(text).toContain(query);
    expect(text.match(/\[S\d+\]/g)?.length).toBeLessThanOrEqual(8);
    cursor = ctx.sources.coverage?.cursor;
    expect(++calls).toBeLessThan(10);
  } while (cursor);
  expect(ctx.sources.coverage).toMatchObject({ checked: 1, skipped: 0, partial: false });
  expect(ctx.sources.entries()).toHaveLength(21);
  expect((await invoke({ query })).text).not.toContain(query);
});

test("size cap, policy revocation between pages, and no claim of completion", async () => {
  const { ctx, invoke } = await setup();
  writeFileSync(join(root, "large.txt"), "target");
  truncateSync(join(root, "large.txt"), DOCUMENT_LIMIT + 1);
  expect((await invoke({ query: "target", path: "large.txt" })).text).not.toContain("target");
  expect(ctx.sources.coverage).toMatchObject({ checked: 0, skipped: 1, partial: true });
  writeFileSync(join(root, "example.txt"), "target\n".repeat(10));
  await invoke({ query: "target", path: "example.txt" });
  const cursor = ctx.sources.coverage?.cursor;
  expect(cursor).toBeTruthy();
  ctx.agent.policy.rules.deny.push("fs:example.txt");
  const last = await invoke({ query: "target", cursor });
  expect(last.text).not.toContain("target");
  expect(JSON.parse(last.text)).toMatchObject({ skipped: 1, partial: true });
  expect(ctx.sources.coverage).toMatchObject({ skipped: 2, partial: true });
  expect(ctx.sources.entries()).toHaveLength(8);
});

test("grep does not issue clipped rows and read_file never splits a Unicode pair", async () => {
  const { ctx, invoke } = await setup();
  writeFileSync(join(root, "text.md"), `${"x".repeat(1999)}🍏\n`.repeat(50));
  const output = await invoke({ pattern: "x", output_mode: "content" }, "grep");
  expect(output.text).not.toMatch(/[\ud800-\udfff]/u);
  const rows = output.text.match(/\[S\d+\]/g) ?? [];
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.length).toBeLessThan(50);
  expect(ctx.sources.entries()).toHaveLength(rows.length);
  const read = await invoke({ file_path: "text.md" }, "read_file");
  expect(read.text).not.toMatch(/[\ud800-\udfff]/u);
});

test("кнопка продолжения — следующий ход получает новые ссылки без повтора первой порции", async () => {
  writeFileSync(
    join(root, "items.txt"),
    Array.from({ length: 12 }, (_, i) => `item ${i + 1}`).join("\n"),
  );
  const { ctx, invoke } = await setup();
  await invoke({ query: "item", path: "items.txt" });
  const cursor = ctx.sources.coverage?.cursor;
  expect(cursor).toBeTruthy();
  ctx.turnId = "next";
  ctx.sources = new SourceLedger();
  expect((await invoke({ query: "item", cursor })).error).toBe(false);
  expect(ctx.sources.resolve("S1")).toMatchObject({
    turnId: "next",
    locator: { kind: "lines", start: 9 },
  });
  expect(ctx.sources.entries()).toHaveLength(4);
  expect((await invoke({ query: "item", cursor })).error).toBe(true);
  expect(ctx.sources.coverage?.partial).toBe(true);
});

test("T3: новый запрет в проекте закрывает повторный поиск, read_file и grep", async () => {
  const { ctx, invoke } = await setup();
  const path = "server.log";
  writeFileSync(join(root, path), "value public");
  expect((await invoke({ query: "value" })).text).toContain("public");
  mkdirSync(join(root, ".luna"), { recursive: true });
  const permissions = join(root, ".luna", "permissions.toml");
  writeFileSync(permissions, '[permissions]\ndeny = ["read_file:*.log"]');
  writeFileSync(join(root, path), "value private");
  expect((await invoke({ query: "value", path })).text).not.toContain("private");
  expect(ctx.sources.coverage).toMatchObject({ checked: 0, skipped: 1, partial: true });
  expect((await invoke({ file_path: path }, "read_file")).text).not.toContain("private");
  expect((await invoke({ pattern: "value", output_mode: "content" }, "grep")).text).not.toContain(
    "private",
  );
  expect(ctx.sources.entries()).toHaveLength(1);
  await invoke({ query: "value", path: "./server.log" });
  expect(ctx.sources.coverage?.skipped).toBe(1);
  writeFileSync(permissions, "[permissions");
  expect((await invoke({ query: "private", path })).text).not.toContain("private");
  writeFileSync(permissions, "[permissions]");
  expect((await invoke({ query: "private", path })).text).toContain("private");
});

test("T3: правила пользователя перепроверяются при продолжении даже в full", async () => {
  const { ctx, invoke } = await setup(null, true, true);
  writeFileSync(join(root, "a.log"), "needle\n".repeat(10));
  await invoke({ query: "needle" });
  const cursor = ctx.sources.coverage?.cursor;
  expect(cursor).toBeTruthy();
  mkdirSync(join(tmp, "luna"), { recursive: true });
  writeFileSync(join(tmp, "luna/config.toml"), '[permissions]\nask = ["read_file:*.log"]');
  expect((await invoke({ query: "needle", cursor })).text).not.toContain("needle");
  expect(ctx.sources.coverage).toMatchObject({ checked: 0, skipped: 1, partial: true });
});

test("T3: после сокращения окна повторный поиск выдаёт шесть невидимых строк с прежними ID", async () => {
  const { ctx, invoke } = await setup();
  writeFileSync(join(root, "retry.log"), "target\n".repeat(8));
  await invoke({ query: "target" });
  ctx.sources.visible = new Set(["S1", "S2"]);
  const { text } = await invoke({ query: "target" });
  expect(text.match(/\[S\d+\]/g)).toEqual(["[S3]", "[S4]", "[S5]", "[S6]", "[S7]", "[S8]"]);
  expect(ctx.sources.entries()).toHaveLength(8);
  expect(ctx.sources.coverage?.checked).toBe(1);
});

test("T3: пустой запрос не теряет курсор, пропуски и проверенные файлы предыдущего поиска", async () => {
  const { ctx, invoke } = await setup();
  writeFileSync(join(root, "a.txt"), "nothing");
  writeFileSync(join(root, "b.png"), "scan");
  writeFileSync(join(root, "c.log"), "hit\n".repeat(10));
  writeFileSync(join(root, "d.txt"), "nothing");
  await invoke({ query: "hit" });
  const cursor = ctx.sources.coverage?.cursor;
  expect(cursor).toBeTruthy();
  const other = await invoke({ query: "absent", path: "d.txt" });
  expect(JSON.parse(other.text)).toEqual({ checked: 1, skipped: 0, partial: false, reasons: [] });
  expect(ctx.sources.coverage).toMatchObject({ checked: 2, skipped: 1, partial: true, cursor });
  expect(ctx.sources.coverage?.reasons).toHaveLength(1);
  ctx.turnId = "next";
  ctx.sources = new SourceLedger();
  const rest = await invoke({ query: "hit", cursor });
  expect(rest.text.match(/\[S\d+\]/g)).toHaveLength(2);
  expect(ctx.sources.coverage).toMatchObject({ checked: 3, skipped: 1, partial: true });
  expect(ctx.sources.coverage?.cursor).toBeUndefined();
  expect(ctx.sources.coverage?.reasons).toHaveLength(1);
});

test("T3: два незавершённых запроса можно продолжить по очереди без двойного счёта", async () => {
  const { ctx, invoke } = await setup();
  for (const path of ["a", "b"]) {
    writeFileSync(join(root, `${path}.txt`), `${path}-hit\n`.repeat(10));
    await invoke({ query: `${path}-hit`, path: `${path}.txt` });
  }
  const b = ctx.sources.coverage?.cursor;
  expect(b).toBeTruthy();
  ctx.turnId = "more";
  ctx.sources = new SourceLedger();
  expect((await invoke({ cursor: b })).text).toContain("b-hit");
  const a = ctx.sources.coverage?.cursor;
  expect(a).toBeTruthy();
  expect(ctx.sources.coverage).toMatchObject({ checked: 1, partial: true });
  expect((await invoke({ query: "a-hit", cursor: a })).text).toContain("a-hit");
  expect(ctx.sources.coverage).toEqual({ checked: 2, skipped: 0, partial: false, reasons: [] });
  await invoke({ query: "absent" });
  expect(ctx.sources.coverage?.checked).toBe(2);
});

test("T3: два курсора не удерживают два LOG по 25 МиБ, длинные строки не теряются", async () => {
  const a = await setup();
  const b = await setup();
  const prefix = "маркер\r\n".repeat(9);
  const tail = "🍏маркер в конце";
  const file = join(root, "big.log");
  function prepareLog() {
    const data = Buffer.alloc(DOCUMENT_LIMIT, 120);
    data.write(prefix);
    data.write(tail, DOCUMENT_LIMIT - Buffer.byteLength(tail));
    writeFileSync(file, data);
  }
  prepareLog();
  await Bun.sleep(0);
  Bun.gc(true);
  const before = heapStats().heapSize;
  for (const { ctx, invoke } of [a, b]) {
    await invoke({ query: "маркер" });
    expect(ctx.sources.coverage?.cursor).toBeTruthy();
    expect(ctx.sources.entries()).toHaveLength(8);
  }
  Bun.gc(true);
  expect(heapStats().heapSize - before).toBeLessThan(16 * 1024 * 1024);
  for (const { ctx, invoke } of [a, b]) {
    const { text } = await invoke({ query: "маркер", cursor: ctx.sources.coverage?.cursor });
    expect(text).toContain("🍏маркер в конце");
    expect(ctx.sources.resolve("S10")?.locator).toEqual({ kind: "lines", start: 10, end: 10 });
    expect(ctx.sources.coverage?.partial).toBe(false);
  }
}, 15000);

test("T3: перед выдачей порции проверяются права даже на ранее прочитанный файл", async () => {
  const { ctx, invoke } = await setup();
  mkdirSync(join(root, ".luna"), { recursive: true });
  writeFileSync(join(root, "a.log"), "target private");
  writeFileSync(join(root, "b.txt"), "target public");
  const open = fs.open;
  const opened = spyOn(fs, "open").mockImplementation(async (...args) => {
    if (args[0] === join(root, "b.txt"))
      writeFileSync(join(root, ".luna/permissions.toml"), 'deny=["read_file:*.log"]');
    return open(...args);
  });
  try {
    const { text } = await invoke({ query: "target" });
    expect(text).not.toContain("private");
    expect(text).toContain("public");
    expect(ctx.sources.entries()).toHaveLength(1);
    expect(ctx.sources.coverage).toMatchObject({ checked: 1, skipped: 1, partial: true });
  } finally {
    opened.mockRestore();
  }
});

test("T3: несколько страниц в одном блоке LOG не открывают файл повторно", async () => {
  const { ctx, invoke } = await setup();
  const file = join(root, "x.log");
  writeFileSync(file, `\ufeff${"🍉marker\r\n".repeat(31)}marker`);
  const opened = spyOn(fs, "open");
  try {
    let cursor: string | undefined;
    for (let i = 0; i < 4; i++) {
      const { text } = await invoke({ query: "marker", cursor });
      expect(text.match(/\[S\d+\]/g)).toHaveLength(8);
      cursor = ctx.sources.coverage?.cursor;
    }
    expect(cursor).toBeUndefined();
    expect(ctx.sources.resolve("S32")?.locator).toEqual({ kind: "lines", start: 32, end: 32 });
    expect(opened.mock.calls.filter(([path]) => path === file)).toHaveLength(1);
  } finally {
    opened.mockRestore();
  }
});

test("T3: переход через границу блока, разрыв внутри UTF-8 и CRLF после девятой строки", async () => {
  const { ctx, invoke } = await setup();
  const prefix = `\ufeff${"🍉маркер\n".repeat(8)}маркер`;
  const data =
    prefix +
    "x".repeat(65535 - Buffer.byteLength(prefix)) +
    "\r\n" +
    "y".repeat(65534) +
    "🍉маркер конец";
  writeFileSync(join(root, "edge.log"), data);
  await invoke({ query: "маркер" });
  const cursor = ctx.sources.coverage?.cursor;
  expect(cursor).toBeTruthy();
  const { text } = await invoke({ query: "маркер", cursor });
  expect(text).toContain("🍉маркер конец");
  expect(ctx.sources.resolve("S10")).toMatchObject({
    locator: { kind: "lines", start: 10, end: 10 },
    revision: createHash("sha256").update(data).digest("hex"),
  });
  expect(ctx.sources.coverage).toMatchObject({ checked: 1, partial: false });
});

test("T3: после 102010/88832 поиск повторно выдаёт все пропавшие из запроса строки", async () => {
  const args = { query: "marker", path: "retry.log" };
  const call = (id: string) => FakeProvider.call("search_documents", args, id);
  const files = Array.from({ length: 4 }, (_, i) => ({ query: "marker", path: `page-${i}.log` }));
  const provider = new FakeProvider([
    call("first"),
    ...files.map((args, i) => FakeProvider.call("search_documents", args, String(i))),
    [
      new ProviderError(
        "request (102010 tokens) exceeds the available context size (88832 tokens)",
        "context_length",
      ),
    ],
    call("again"),
    FakeProvider.text("Итог"),
  ]);
  const { ctx } = await setup(null, true, false, provider);
  for (const file of [args, ...files])
    writeFileSync(
      join(root, file.path),
      Array.from({ length: 8 }, (_, i) => `marker ${i} ${"я".repeat(240)}`).join("\n"),
    );
  const events = await Array.fromAsync(ctx.agent.run(ctx.session, { text: "Проверь журнал" }));
  expect(events.at(-1)?.event).toBe("turn_done");
  expect(provider.requests).toHaveLength(4 + files.length);
  const retry = provider.requests.at(-2)?.messages.find((m) => m.role === "tool")?.content[0];
  if (retry?.type !== "tool_result") throw Error("Нет сокращённой выдачи");
  const results = ctx.session
    .records()
    .filter((r) => r.type === "tool_results")
    .flatMap((r) => (r.payload.message as { content: ToolResultBlock[] }).content.map(resultText));
  const original = results[0]?.split("\n").slice(1) ?? [];
  expect(original).toHaveLength(8);
  const missing = original.filter((row) => !resultText(retry).includes(row));
  expect(missing.length).toBeGreaterThan(0);
  expect(results.at(-1)?.split("\n").slice(1)).toEqual(missing);
});

test("T3: в итоговом событии остаётся продолжение после второго поиска без совпадений", async () => {
  const provider = new FakeProvider([
    FakeProvider.call("search_documents", { query: "marker" }, "a"),
    FakeProvider.call("search_documents", { query: "missing" }, "b"),
    FakeProvider.text("Итог"),
  ]);
  const { ctx } = await setup(null, true, false, provider);
  writeFileSync(join(root, "report.log"), "marker\n".repeat(10));
  const events = await Array.fromAsync(ctx.agent.run(ctx.session, { text: "Проверь журнал" }));
  const done = events.at(-1);
  if (done?.event !== "turn_done") throw Error("Ход не завершён");
  expect(done.sources?.[0]?.coverage).toMatchObject({ checked: 1, skipped: 0, partial: true });
  expect(done.sources?.[0]?.coverage?.cursor).toBeTruthy();
});

test("T3: восемь скрытых строк и одна видимая не дают пустое продолжение", async () => {
  const { ctx, invoke } = await setup();
  writeFileSync(join(root, "a.txt"), `${"hit\n".repeat(8)}hit last`);
  await invoke({ query: "last" });
  ctx.sources.visible = new Set(["S1"]);
  const { text } = await invoke({ query: "hit" });
  expect(text.match(/\[S\d+\]/g)).toHaveLength(8);
  expect(text).not.toContain("last");
  expect(ctx.sources.coverage).toEqual({ checked: 1, skipped: 0, reasons: [], partial: false });
});
