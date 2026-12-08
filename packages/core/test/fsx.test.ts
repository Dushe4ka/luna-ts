import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDir, isFile, isWithin, isWithinReal } from "@luna/core";

const repo = join(import.meta.dir, "../../..");
const HOME = "packages/core/src/util/fsx.ts";
// десктоп (Electron) не может импортировать @luna/core: одна копия, равенство — в его тестах
const DESKTOP_COPY = "apps/desktop/src/main/paths.ts";
const BODY = /startsWith\(`\.\.\$\{sep\}`\)/;

describe("fsx", () => {
  test("isWithin is lexical: the root itself and paths below, not siblings", () => {
    const root = join(tmpdir(), "проект");
    expect(isWithin(root, root)).toBe(true);
    expect(isWithin(join(root, "a", "b"), root)).toBe(true);
    expect(isWithin(join(root, "..проект"), root)).toBe(true); // имя на «..», а не выход
    expect(isWithin(`${root}-2`, root)).toBe(false);
    expect(isWithin(join(root, ".."), root)).toBe(false);
    expect(isWithin(tmpdir(), root)).toBe(false);
  });

  test("isFile / isDir follow links and never throw", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fsx-")));
    try {
      writeFileSync(join(dir, "f"), "x");
      mkdirSync(join(dir, "d"));
      expect(isFile(join(dir, "f"))).toBe(true);
      expect(isDir(join(dir, "f"))).toBe(false);
      expect(isDir(join(dir, "d"))).toBe(true);
      expect(isFile(join(dir, "d"))).toBe(false);
      expect(isFile(join(dir, "нет"))).toBe(false);
      expect(isDir(join(dir, "нет"))).toBe(false);
      expect(isWithinReal(join(dir, "d", "x"), dir)).toBe(true);
      expect(isWithinReal(join(dir, "f"), join(dir, "d"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("isWithinReal ignores case where the file system does", () => {
    if (process.platform !== "darwin" && process.platform !== "win32") return;
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fsx-")));
    try {
      mkdirSync(join(dir, "Sub"));
      expect(isWithinReal(join(dir, "SUB", "x"), join(dir, "sub"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("the copy detector sees a method body too", () => {
    // склейкой: шаблон `${…}` в обычной строке — предупреждение biome noTemplateCurlyInString
    const body = "return rel === '' || !rel.startsWith(`..$" + "{sep}`);";
    expect(BODY.test(body)).toBe(true);
  });

  test("isWithin / isDir / isFile live only in util/fsx.ts", () => {
    const copy =
      /\b(?:function\s+(?:isWithin|isDir|isFile)\b|const\s+(?:isWithin|isDir|isFile)\s*=\s*(?:\(|function))/;
    const offenders: string[] = [];
    for (const file of new Bun.Glob("{packages,apps}/*/src/**/*.{ts,tsx}").scanSync({
      cwd: repo,
    })) {
      const rel = file.replaceAll("\\", "/");
      const text = readFileSync(join(repo, file), "utf8");
      // и копия тела (метод `under`, лямбда): проверка «не выходит через `..`»
      if (rel === HOME || rel === DESKTOP_COPY) continue;
      if (copy.test(text) || BODY.test(text)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});
