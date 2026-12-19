import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CANVAS_DOC_LIMIT, CANVAS_HISTORY_LIMIT, CANVAS_TEXT_LIMIT } from "@luna/protocol";
import { EventLog, toAbsPath } from "../src/index.ts";

const input = { title: "План", format: "markdown", content: "😀abcde" } as const;
const logs: EventLog[] = [];
let dir: string | undefined;

function open(path = ":memory:") {
  const log = new EventLog(path);
  logs.push(log);
  return log;
}

afterEach(() => {
  for (const log of logs.splice(0)) log.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

test("review applies a batch against the same UTF-16 source and shifts only pending ranges", () => {
  const log = open();
  const sid = log.create(toAbsPath(process.cwd()));
  const store = log.canvasStore();
  const { id } = store.create(sid, input, "turn");
  const suggested = store.suggest(sid, id, 1, [
    { start: 5, end: 6, text: "D" },
    { start: 0, end: 2, text: "" },
    { start: 4, end: 4, text: "+++" },
    { start: 2, end: 3, text: "A" },
  ]);
  expect(suggested.version).toBe(2);
  expect(suggested.content).toBe(input.content);
  const [emoji, first, insert, last] = suggested.changes;
  if (!emoji || !first || !insert || !last) throw new Error("missing changes");
  const action = { kind: "review", id, version: 2, ids: [insert.id, emoji.id], accept: true };
  const doc = store.action(sid, action);
  expect(doc).toEqual({
    ...suggested,
    version: 3,
    content: "ab+++cde",
    changes: [
      { ...first, start: 0, end: 1 },
      { ...last, start: 6, end: 7 },
    ],
  });
  const edited = store.action(sid, { ...action, version: 3, ids: [first.id], text: "✨😀" });
  expect(edited.content).toBe("✨😀b+++cde");
  expect(edited.changes).toEqual([{ ...last, start: 8, end: 9 }]);
  const rejected = store.action(sid, { ...action, version: 4, ids: [last.id], accept: false });
  expect(rejected).toEqual({ ...edited, version: 5, changes: [] });
  expect(store.list(sid)).toEqual([rejected]);
  expect(rejected.turnId).toBe("turn");
});

test("suggest merges batches, rejects overlaps, invalid boundaries and forged ids atomically", () => {
  const log = open();
  const sid = log.create(toAbsPath(process.cwd()));
  const store = log.canvasStore();
  const { id } = store.create(sid, input);
  const first = store.suggest(sid, id, 1, [{ start: 3, end: 5, text: "bc" }]);
  const second = store.suggest(sid, id, 2, [{ start: 2, end: 3, text: "" }]);
  expect(second.changes[1]).toEqual(first.changes[0]);
  for (const bad of [
    { start: 0, end: 1 },
    { start: 1, end: 2 },
    { start: 4, end: 4 },
    { start: 3, end: 6 },
    { start: 5, end: 8 },
    { start: 7, end: 6 },
    { start: 5.5, end: 6 },
    { start: -1, end: 0 },
    { start: 0, end: 2, id: "fake" },
  ]) {
    expect(() =>
      store.suggest(sid, id, 3, [
        { start: 6, end: 7, text: "E" },
        { ...bad, text: "x" },
      ]),
    ).toThrow("bad_request");
  }
  expect(() => store.suggest(sid, id, 3, [])).toThrow("bad_request");
  expect(() =>
    store.action(sid, {
      kind: "review",
      id,
      version: 3,
      ids: [...second.changes.map((c) => c.id), "unknown"],
      accept: true,
    }),
  ).toThrow("canvas_changed");
  expect(store.list(sid)).toEqual([second]);
  expect(store.history(sid, id)).toHaveLength(3);
});

test("other connections observe committed proposals, conflicts, rollback and cascade deletion", () => {
  dir = mkdtempSync(join(tmpdir(), "canvas-"));
  const path = join(dir, "luna.db");
  const log = open(path);
  const sid = log.create(toAbsPath(dir));
  const store = log.canvasStore();
  const { id } = store.create(sid, input);
  const other = open(path).canvasStore();
  const doc = other.suggest(sid, id, 1, [{ start: 0, end: 0, text: "+" }]);
  const save = { kind: "save", id, version: 2, content: "новый текст" };
  expect(() => store.action(sid, { ...save, version: 1 })).toThrow("canvas_changed");
  expect(() =>
    log.transaction(() => {
      store.action(sid, save);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(other.list(sid)).toEqual([doc]);
  expect(other.history(sid, id)).toHaveLength(2);
  expect(store.action(sid, save)).toEqual({
    ...doc,
    version: 3,
    changes: [],
    content: save.content,
  });
  expect(() => other.suggest(sid, id, 2, [{ start: 0, end: 0, text: "+" }])).toThrow(
    "canvas_changed",
  );
  expect(log.delete(sid)).toBe(true);
  expect(other.list(sid)).toEqual([]);
  expect(() => other.history(sid, id)).toThrow("not_found");
  expect(() => other.create(sid, input)).toThrow("not_found");
});

test("document, text and history bounds hold after review and repeated saves", () => {
  const log = open();
  const sid = log.create(toAbsPath(process.cwd()));
  const store = log.canvasStore();
  const { id } = store.create(sid, { ...input, content: "x".repeat(CANVAS_TEXT_LIMIT) });
  const suggestion = store.suggest(sid, id, 1, [{ start: 0, end: 0, text: "y" }]);
  expect(() =>
    store.action(sid, {
      kind: "review",
      id,
      version: 2,
      ids: suggestion.changes.map((c) => c.id),
      accept: true,
    }),
  ).toThrow("canvas_limit");
  for (let version = 2; version < CANVAS_HISTORY_LIMIT + 2; version++) {
    store.action(sid, { kind: "save", id, version, content: String(version) });
  }
  const versions = store.history(sid, id);
  expect(versions).toHaveLength(CANVAS_HISTORY_LIMIT);
  expect(versions.at(-1)?.version).toBe(3);
  for (let i = 1; i < CANVAS_DOC_LIMIT; i++) store.create(sid, input);
  expect(() => store.create(sid, input)).toThrow("canvas_limit");
});

test("history evicts the oldest adjacent duplicate before distinct edits", () => {
  const log = open();
  const sid = log.create(toAbsPath(process.cwd()));
  const store = log.canvasStore();
  const { id } = store.create(sid, input);
  for (let version = 1; version < CANVAS_HISTORY_LIMIT; version++) {
    // v1 and v3 are equal but separated by an edit. Only v3 and v4 are adjacent.
    const content = version === 2 || version === 3 ? input.content : String(version);
    store.action(sid, { kind: "save", id, version, content });
  }
  const versions = () => store.history(sid, id).map((v) => v.version);
  expect(versions()).toHaveLength(CANVAS_HISTORY_LIMIT);
  const suggestion = store.suggest(sid, id, CANVAS_HISTORY_LIMIT, [
    { start: 0, end: 0, text: "+" },
  ]);
  expect(versions().slice(-4)).toEqual([5, 4, 2, 1]);
  expect(versions().slice(0, 2)).toEqual([CANVAS_HISTORY_LIMIT + 1, CANVAS_HISTORY_LIMIT]);

  const rejected = store.action(sid, {
    kind: "review",
    id,
    version: suggestion.version,
    ids: suggestion.changes.map((c) => c.id),
    accept: false,
  });
  expect(versions().slice(0, 3)).toEqual([
    rejected.version,
    suggestion.version,
    CANVAS_HISTORY_LIMIT - 1,
  ]);
  store.action(sid, { kind: "save", id, version: rejected.version, content: "новый текст" });
  expect(versions()).not.toContain(suggestion.version);
  expect(versions().at(-1)).toBe(1);
  store.action(sid, { kind: "save", id, version: rejected.version + 1, content: "ещё правка" });
  expect(versions().at(-1)).toBe(2);
  expect(versions()).toHaveLength(CANVAS_HISTORY_LIMIT);
});

test("history counts stored rows and compares neighbours across a version gap", () => {
  dir = mkdtempSync(join(tmpdir(), "canvas-"));
  const path = join(dir, "luna.db");
  const log = open(path);
  const sid = log.create(toAbsPath(dir));
  const store = log.canvasStore();
  const { id } = store.create(sid, input);
  for (let version = 1; version < CANVAS_HISTORY_LIMIT; version++) {
    const content = version === 3 ? "1" : String(version);
    store.action(sid, { kind: "save", id, version, content });
  }
  // Simulate an existing gap between identical v2 and v4.
  const db = new Database(path);
  try {
    db.run("DELETE FROM canvas_versions WHERE id = ? AND version = 3", [id]);
  } finally {
    db.close();
  }
  const save = (version: number) =>
    store.action(sid, { kind: "save", id, version, content: String(version) });
  save(CANVAS_HISTORY_LIMIT);
  expect(store.history(sid, id)).toHaveLength(CANVAS_HISTORY_LIMIT);
  save(CANVAS_HISTORY_LIMIT + 1);
  const versions = store.history(sid, id).map((v) => v.version);
  expect(versions).toHaveLength(CANVAS_HISTORY_LIMIT);
  expect(versions.slice(-3)).toEqual([5, 4, 1]);
});

test("список не читает тексты, выбор по номеру учитывает пропуски и владельца", () => {
  const log = open();
  const sid = log.create(toAbsPath(process.cwd()));
  const other = log.create(toAbsPath(process.cwd()));
  const store = log.canvasStore();
  const { id } = store.create(sid, input);
  for (let version = 1; version <= CANVAS_HISTORY_LIMIT; version++) {
    const content = version === 3 ? "2" : String(version);
    store.action(sid, { kind: "save", id, version, content });
  }
  const history = store.history(sid, id);
  expect(store.versions(sid, id)).toEqual(
    history.map(({ version, createdAt }) => ({ version, createdAt })),
  );
  expect(history.find((row) => row.version === 4)).toEqual(store.version(sid, id, 4));
  expect(() => store.version(sid, id, 3)).toThrow("not_found");
  expect(() => store.versions(other, id)).toThrow("not_found");
  expect(() => store.version(other, id, 4)).toThrow("not_found");
  log.delete(sid);
  expect(() => store.version(sid, id, 4)).toThrow("not_found");
});

test("инкрементальный список сверяет версии рецензий и сохраняет порядок создания", () => {
  const log = open();
  const sid = log.create(toAbsPath(process.cwd()));
  const other = log.create(toAbsPath(process.cwd()));
  const store = log.canvasStore();
  const first = store.create(sid, input);
  const second = store.create(sid, input);
  const foreign = store.create(other, input);
  const known = new Map([first, second, foreign].map((d) => [d.id, d.version]));
  const ref = { id: second.id, version: second.version };
  expect(store.listChanges(sid, known)).toEqual([ref, { id: first.id, version: first.version }]);
  const suggested = store.suggest(sid, first.id, 1, [{ start: 0, end: 0, text: "Текст" }]);
  expect(suggested.content).toBe(first.content);
  const added = store.create(sid, input);
  expect(store.listChanges(sid, known)).toEqual([added, ref, suggested]);
  expect(store.listChanges(sid, new Map())).toEqual(store.list(sid));
  known.set(first.id, 99);
  expect(store.listChanges(sid, known)).toEqual([added, ref, suggested]);
  log.delete(sid);
  expect(store.listChanges(sid, known)).toEqual([]);
});
