import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = join(import.meta.dir, "..", "src", "renderer", "src");
const tokensCss = readFileSync(join(src, "styles", "tokens.css"), "utf8");

type Rgba = { r: number; g: number; b: number; a: number };

/** Токены темы: блок с нужным селектором (у ночи он общий с :root). */
function themeTokens(selector: string): Map<string, string> {
  const re = new RegExp(`(?:^|\\n)${selector}\\s*\\{([^}]*)\\}`);
  const body = re.exec(tokensCss)?.[1] ?? "";
  const out = new Map<string, string>();
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    out.set(m[1] as string, (m[2] as string).trim());
  }
  return out;
}

function parseColor(value: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = Number.parseInt(hex[1] as string, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const fn = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+))?\s*\)$/.exec(value);
  if (fn) {
    return {
      r: +(fn[1] as string),
      g: +(fn[2] as string),
      b: +(fn[3] as string),
      a: fn[4] ? +fn[4] : 1,
    };
  }
  throw new Error(`Не разобрать цвет: ${value}`);
}

/** Накладывает цвет с альфой на непрозрачный фон. */
function over(top: Rgba, bottom: Rgba): Rgba {
  const mix = (t: number, b: number) => t * top.a + b * (1 - top.a);
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: 1 };
}

function luminance({ r, g, b }: Rgba): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi as number) + 0.05) / ((lo as number) + 0.05);
}

const THEMES = [
  { name: "dark", selector: "\\[data-theme='dark'\\]" },
  { name: "light", selector: "\\[data-theme='light'\\]" },
] as const;

describe("контраст токенов", () => {
  for (const theme of THEMES) {
    const tokens = themeTokens(theme.selector);
    const color = (name: string): Rgba => parseColor(tokens.get(name) ?? "");
    const bg = color("--bg");
    const pairs: [string, string][] = [
      ["--text", "--bg"],
      ["--text-2", "--bg"],
      ["--text", "--bubble-user"],
      ["--text", "--bubble-luna"],
    ];
    for (const [fg, back] of pairs) {
      test(`${theme.name}: ${fg} на ${back} не ниже 4.5:1`, () => {
        const background = over(color(back), bg);
        const foreground = over(color(fg), background);
        expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

describe("литералы цвета", () => {
  test("вне tokens.css нет #hex и rgb(", () => {
    const files = [...new Bun.Glob("**/*.{tsx,css}").scanSync({ cwd: src })].filter(
      // на Windows Glob отдаёт пути с «\»
      (f) => f.replaceAll("\\", "/") !== "styles/tokens.css",
    );
    expect(files.length).toBeGreaterThan(0);
    const bad = files.filter((f) =>
      /#[0-9a-f]{3,8}\b|rgba?\(/i.test(readFileSync(join(src, f), "utf8")),
    );
    expect(bad).toEqual([]);
  });
});
