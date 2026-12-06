/**
 * Баннер TUI (перенос `PY/luna/tui/banner.py`): луна по полю расстояний и вордмарк с градиентом.
 * Эталон — `test/fixtures/banner-<тема>.txt`, сгенерированный один раз из Python
 * (`luna.tui.banner._moon_lines`/`_wordmark_lines` с токенами темы).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapturedSpan } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { LunaBanner, moonCells, wordmarkCells } from "../src/tui/banner.tsx";
import { buildTuiTheme, ThemeContext, toRgba } from "../src/tui/theme.ts";
import { loadThemes, type ThemeSpec } from "../src/ui/themes/index.ts";

const home = mkdtempSync(join(tmpdir(), "luna-tui-banner-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const THEMES: ThemeSpec[] = loadThemes({ HOME: home, XDG_CONFIG_HOME: join(home, "cfg") }).themes;

function specById(id: string): ThemeSpec {
  const spec = THEMES.find((t) => t.id === id);
  if (spec === undefined) throw new Error(`нет темы ${id}`);
  return spec;
}

interface Fixture {
  moon: string[];
  moonColors: string[][];
  wordmark: string[];
  wordmarkColors: string[][];
  tagline: string;
}

/** Разобрать эталон: секции `[moon]`, `[moon-colors]`, `[wordmark]`, `[wordmark-colors]`, `[tagline]`. */
function readFixture(themeId: string): Fixture {
  const text = readFileSync(join(import.meta.dir, "fixtures", `banner-${themeId}.txt`), "utf8");
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of text.split("\n")) {
    const head = /^\[([a-z-]+)\]$/.exec(line);
    if (head?.[1] !== undefined) {
      current = [];
      sections.set(head[1], current);
    } else if (current !== null && line !== "") {
      current.push(line);
    }
  }
  const get = (name: string) => sections.get(name) ?? [];
  return {
    moon: get("moon"),
    moonColors: get("moon-colors").map((l) => l.split(" ")),
    wordmark: get("wordmark"),
    wordmarkColors: get("wordmark-colors").map((l) => l.split(" ")),
    tagline: get("tagline")[0] ?? "",
  };
}

/** Цвет эталона (`#rrggbb` или имя rich вроде `bright_white`) → значение токена темы. */
const tokenValue = (c: string) => (c.startsWith("#") ? c : `ansi_${c}`);

/** Клетки кадра по строкам. */
function cells(spans: { lines: { spans: CapturedSpan[] }[] }) {
  return spans.lines.map((line) =>
    line.spans.flatMap((span) => [...span.text].map((ch) => ({ ch, fg: span.fg }))),
  );
}

const CASES = [
  ["moonlight", "тёмная"],
  ["daymoon", "светлая"],
  ["ansi-dark", "ANSI (половины)"],
] as const;

describe("луна и вордмарк совпадают с Python", () => {
  for (const [id, title] of CASES) {
    test(`ячейки: ${title} (${id})`, () => {
      const spec = specById(id);
      const fx = readFixture(id);
      const moon = moonCells(spec.tokens.strong, spec.tokens.border);
      expect(moon.map((row) => row.map((c) => c.ch).join(""))).toEqual(fx.moon);
      expect(moon.map((row) => row.map((c) => c.color ?? "-"))).toEqual(
        fx.moonColors.map((row) => row.map((c) => (c === "-" ? c : tokenValue(c)))),
      );
      const t = spec.tokens;
      const word = wordmarkCells([t.primary, t.strong, t.accent, t.primary]);
      expect(word.map((row) => row.map((c) => c.ch).join(""))).toEqual(fx.wordmark);
      expect(word.map((row) => row.map((c) => c.color))).toEqual(
        fx.wordmarkColors.map((row) => row.map(tokenValue)),
      );
    });

    test(`кадр: ${title} (${id})`, async () => {
      const spec = specById(id);
      const fx = readFixture(id);
      const setup = await testRender(
        <ThemeContext.Provider value={buildTuiTheme(spec)}>
          <LunaBanner version="9.9.9" />
        </ThemeContext.Provider>,
        { width: 80, height: 30 },
      );
      try {
        await setup.renderOnce();
        const frame = setup.captureCharFrame();
        const lines = frame.split("\n");
        const grid = cells(setup.captureSpans());
        // padding сверху 1: луна начинается со второй строки, по центру 80 колонок
        const left = Math.floor((80 - 31) / 2);
        fx.moon.forEach((row, y) => {
          expect(lines[1 + y]?.slice(left, left + 31)).toBe(row);
          [...row].forEach((ch, x) => {
            const expected = fx.moonColors[y]?.[x];
            if (ch === " " || expected === undefined || expected === "-") return;
            const cell = grid[1 + y]?.[left + x];
            expect(cell?.ch).toBe(ch);
            expect(cell?.fg.equals(toRgba(tokenValue(expected), "fg"))).toBe(true);
          });
        });
        const wordTop = 1 + fx.moon.length + 1;
        const wordLeft = Math.floor((80 - 35) / 2);
        fx.wordmark.forEach((row, y) => {
          expect(lines[wordTop + y]?.slice(wordLeft, wordLeft + 35)).toBe(row);
          [...row].forEach((ch, x) => {
            const expected = fx.wordmarkColors[y]?.[x];
            if (ch === " " || expected === undefined) return;
            expect(
              grid[wordTop + y]?.[wordLeft + x]?.fg.equals(toRgba(tokenValue(expected), "fg")),
            ).toBe(true);
          });
        });
        const versionRow = wordTop + fx.wordmark.length + 1;
        expect(lines[versionRow]?.trim()).toBe("v9.9.9  ·  AI AGENT HARNESS");
        expect(lines[versionRow + 1]?.trim()).toBe(fx.tagline);
        const theme = buildTuiTheme(spec);
        const vCol = lines[versionRow]?.indexOf("v") ?? -1;
        expect(grid[versionRow]?.[vCol]?.fg.equals(theme.color.primary)).toBe(true);
        const tCol = lines[versionRow + 1]?.indexOf("Y") ?? -1;
        expect(grid[versionRow + 1]?.[tCol]?.fg.equals(theme.color.accent)).toBe(true);
        // padding снизу 2: строки после слогана пустые
        expect(lines[versionRow + 2]?.trim()).toBe("");
        expect(lines[versionRow + 3]?.trim()).toBe("");
      } finally {
        act(() => setup.renderer.destroy());
      }
    });
  }
});
