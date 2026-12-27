import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsPath, EventLog, toAbsPath } from "@luna/core";
import { taskTree, treeForPath, withTaskTrust } from "../src/server/review.ts";

let dir: AbsPath;
let log: EventLog;
let db: Database;

beforeEach(() => {
  dir = toAbsPath(mkdtempSync(join(tmpdir(), "luna-tree-")));
  const path = join(dir, "test.db");
  log = new EventLog(path);
  db = new Database(path);
});

afterEach(() => {
  db.close();
  log.close();
  rmSync(dir, { recursive: true, force: true });
});

function treeForBranch(branch: string) {
  return { workdir: dir, projectRoot: join(dir, branch), branch, base: "abc", baseBranch: "main" };
}

test("treeForPath повторяет порядок list и пропускает неподходящие метаданные", () => {
  const a = treeForBranch("a");
  const b = treeForBranch("b");
  log.create(dir, { id: "a", meta: { taskTree: a } });
  log.create(dir, { id: "b", parentId: "a", meta: { taskTree: b } });
  log.create(dir, { meta: { taskTree: { ...b, projectRoot: 42 } } });
  log.create(dir, { meta: { taskTree: { ...b, workdir: b.projectRoot } } });
  log.create(dir);
  db.run("UPDATE sessions SET updated=2, created=1 WHERE id='a'");
  db.run("UPDATE sessions SET updated=1, created=2 WHERE id='b'");
  expect(treeForPath(log, dir)).toEqual(a);
  db.run("UPDATE sessions SET updated=2 WHERE id='b'");
  expect(treeForPath(log, dir)).toEqual(b);
  db.run("UPDATE sessions SET created=1 WHERE id='b'");
  expect(treeForPath(log, dir)).toEqual(log.list(dir, -1).map(taskTree).find(Boolean));
  expect(treeForPath(log, toAbsPath(b.projectRoot))).toBeUndefined();
});

test("доверие рабочей копии не читает список сессий и сразу учитывает изменение связи", () => {
  const projectRoot = join(dir, "project");
  const id = log.create(dir, { meta: { taskTree: { workdir: dir, projectRoot } } });
  log.transaction(() => {
    for (let i = 0; i < 1000; i++) log.create(dir);
  });
  const list = spyOn(log, "list");
  const trusted = withTaskTrust((path) => path === projectRoot, log);
  try {
    expect(trusted?.(dir)).toBe(true);
    log.setMeta(id, { taskTree: null });
    expect(trusted?.(dir)).toBe(false);
    log.setMeta(id, { taskTree: { workdir: dir, projectRoot } });
    expect(trusted?.(dir)).toBe(true);
    expect(log.delete(id)).toBe(true);
    expect(treeForPath(log, dir)).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
  } finally {
    list.mockRestore();
  }
});

test("повреждённый JSON не мешает искать связь с проектом и открывать журнал", () => {
  const tree = treeForBranch("project");
  log.create(dir, { meta: { taskTree: tree } });
  const bad = log.create(dir);
  db.run("UPDATE sessions SET meta='{' WHERE id=?", [bad]);
  expect(treeForPath(log, dir)).toEqual(tree);
  log.close();
  // Имитируем обновление профиля, в котором индекс ещё предстоит построить.
  db.run("DROP INDEX sessions_task_tree");
  log = new EventLog(join(dir, "test.db"));
  expect(treeForPath(log, dir)).toEqual(tree);
  expect(
    db.query("SELECT 1 FROM sqlite_master WHERE name='sessions_task_tree'").get(),
  ).toBeTruthy();
});
