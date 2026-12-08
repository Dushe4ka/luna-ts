import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJson, writeJson } from "../src/main/jsonfile.ts";
import {
  DEFAULT_WINDOW,
  type DisplayArea,
  loadWindowState,
  saveWindowState,
  validBounds,
} from "../src/main/window.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "desktop-window-state-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const screen: DisplayArea[] = [{ workArea: { x: 0, y: 25, width: 1440, height: 875 } }];

describe("размер и положение окна", () => {
  test("validBounds: видимое окно — да; за экраном, крошечное, кривое — нет", () => {
    expect(validBounds({ x: 100, y: 100, width: 1000, height: 700 }, screen)).toBe(true);
    expect(validBounds({ x: 5000, y: 100, width: 1000, height: 700 }, screen)).toBe(false);
    expect(validBounds({ x: 100, y: -600, width: 1000, height: 700 }, screen)).toBe(false);
    expect(validBounds({ x: 100, y: 100, width: 100, height: 700 }, screen)).toBe(false);
    expect(validBounds({ x: Number.NaN, y: 100, width: 1000, height: 700 }, screen)).toBe(false);
    expect(validBounds({ x: 100, y: 100, width: 1000, height: 700 }, [])).toBe(false);
    // второй монитор слева
    const two = [...screen, { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } }];
    expect(validBounds({ x: -1800, y: 50, width: 1000, height: 700 }, two)).toBe(true);
  });

  test("сохранение и чтение; нет файла, мусор, другой экран — размер по умолчанию", () => {
    const file = join(tmp, "window-state.json");
    expect(loadWindowState(file, screen)).toEqual(DEFAULT_WINDOW);
    expect(DEFAULT_WINDOW).toEqual({ width: 1100, height: 760, maximized: false });

    saveWindowState(file, { x: 10, y: 40, width: 900, height: 600, maximized: true });
    expect(loadWindowState(file, screen)).toEqual({
      x: 10,
      y: 40,
      width: 900,
      height: 600,
      maximized: true,
    });

    writeFileSync(file, "{не json");
    expect(loadWindowState(file, screen)).toEqual(DEFAULT_WINDOW);
    writeFileSync(file, JSON.stringify({ x: "1", y: 2, width: 900, height: 600 }));
    expect(loadWindowState(file, screen)).toEqual(DEFAULT_WINDOW);

    // монитор отключили: окно было на нём — по умолчанию, но развёрнутость сохраняется
    saveWindowState(file, { x: 3000, y: 40, width: 900, height: 600, maximized: true });
    expect(loadWindowState(file, screen)).toEqual({ ...DEFAULT_WINDOW, maximized: true });
  });

  test("readJson/writeJson: ошибки не бросаются, лишние поля файла сохраняются", () => {
    const file = join(tmp, "nested", "state.json");
    expect(readJson(file)).toEqual({});
    writeJson(file, { a: 1 });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
    // каталог вместо файла — запись молча не удалась
    expect(() => writeJson(tmp, { a: 2 })).not.toThrow();
    expect(existsSync(join(tmp, "nested"))).toBe(true);
  });
});
