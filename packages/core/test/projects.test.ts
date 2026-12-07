import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsPath, EventLog, LunaError, ProjectIndex, toAbsPath } from "../src/index.ts";

const posix = process.platform !== "win32";
let dir: string;
let db: string;
let project: AbsPath;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "проекты-"));
  db = join(dir, "cfg", "luna.db");
  mkdirSync(join(dir, "work"));
  project = toAbsPath(join(dir, "work"));
});
afterEach(() => {
  chmodSync(dir, 0o755);
  rmSync(dir, { recursive: true, force: true });
});

const rows = (path: string) => {
  const conn = new Database(path, { readonly: true });
  try {
    return conn.query("SELECT path, trusted_at, last_opened FROM luna_projects").all() as {
      path: string;
      trusted_at: number | null;
      last_opened: number;
    }[];
  } finally {
    conn.close();
  }
};

describe("ProjectIndex", () => {
  test("an unknown folder is not trusted", () => {
    const index = new ProjectIndex(db);
    expect(index.isTrusted(project)).toBe(false);
    index.close();
  });

  test("trust persists across connections", () => {
    const index = new ProjectIndex(db);
    index.trust(project);
    expect(index.isTrusted(project)).toBe(true);
    index.close();
    const again = new ProjectIndex(db);
    expect(again.isTrusted(project)).toBe(true);
    again.close();
    const [row] = rows(db);
    expect(row?.path).toBe(project);
    expect(row?.trusted_at).toBeGreaterThan(0);
    expect(row?.last_opened).toBe(row?.trusted_at as number);
  });

  // симлинк на Windows требует прав администратора или режима разработчика
  test.if(posix)("the key is the realpath: a symlink to a trusted folder is trusted", () => {
    const link = join(dir, "link");
    symlinkSync(join(dir, "work"), link);
    const index = new ProjectIndex(db);
    index.trust(link as AbsPath);
    expect(index.isTrusted(project)).toBe(true);
    expect(rows(db).map((r) => r.path)).toEqual([project]);
    index.close();
  });

  test("touch bumps last_opened and does not trust", () => {
    const index = new ProjectIndex(db);
    index.touch(project);
    expect(rows(db)).toEqual([]);
    index.trust(project);
    const before = rows(db)[0]?.last_opened as number;
    Bun.sleepSync(5);
    index.touch(project);
    expect(rows(db)[0]?.last_opened).toBeGreaterThan(before);
    expect(index.isTrusted(project)).toBe(true);
    index.close();
  });

  test("shares luna.db with the event log", () => {
    const log = new EventLog(db);
    log.create(project, { title: "x" });
    const index = new ProjectIndex(db);
    // сессии в папке не делают её доверенной
    expect(index.isTrusted(project)).toBe(false);
    index.trust(project);
    expect(index.isTrusted(project)).toBe(true);
    index.close();
    expect(log.list(project).length).toBe(1);
    log.close();
  });

  test("an unusable database fails closed: not trusted, trust is a clear error", () => {
    const broken = join(dir, "not-a-db");
    writeFileSync(broken, "this is not sqlite ".repeat(100));
    const index = new ProjectIndex(broken);
    expect(index.isTrusted(project)).toBe(false);
    expect(() => index.trust(project)).toThrow(LunaError);
    expect(() => index.touch(project)).not.toThrow();
    index.close();
  });

  // chmod не запрещает запись на Windows, а root пишет куда угодно
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a database that cannot be created is not trusted",
    () => {
      chmodSync(dir, 0o500);
      const index = new ProjectIndex(join(dir, "nope", "luna.db"));
      expect(index.isTrusted(project)).toBe(false);
      expect(() => index.trust(project)).toThrow(/luna\.db/);
      index.close();
    },
  );
});

describe("ProjectIndex.list / untrust", () => {
  test("list возвращает доверенные и недоверенные с lastUsed", () => {
    const index = new ProjectIndex(db);
    const other = toAbsPath(join(dir, "other"));
    mkdirSync(other);
    index.trust(project);
    index.touch(other); // не в таблице: touch не создаёт строку
    expect(index.list()).toEqual([
      { path: project, trusted: true, lastUsed: expect.any(Number) as number },
    ]);
    index.untrust(project);
    const [row] = index.list();
    expect(row).toMatchObject({ path: project, trusted: false });
    expect(row?.lastUsed).toBeGreaterThan(0);
    index.close();
  });

  test("untrust делает isTrusted ложным, повторное trust возвращает доверие", () => {
    const index = new ProjectIndex(db);
    index.trust(project);
    expect(index.isTrusted(project)).toBe(true);
    index.untrust(project);
    expect(index.isTrusted(project)).toBe(false);
    index.trust(project);
    expect(index.isTrusted(project)).toBe(true);
    index.close();
  });

  test("list без базы пуст, untrust без базы — LunaError", () => {
    const broken = join(dir, "not-a-db");
    writeFileSync(broken, "this is not sqlite ".repeat(100));
    const index = new ProjectIndex(broken);
    expect(index.list()).toEqual([]);
    expect(() => index.untrust(project)).toThrow(LunaError);
    index.close();
  });
});
