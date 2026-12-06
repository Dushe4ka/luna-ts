import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTO,
  AUTO_TITLE,
  BUILTIN_ORDER,
  contrast,
  contrastIssues,
  loadThemes,
  MIN_CONTRAST,
  READABLE,
  resolveTheme,
  SURFACES,
  type ThemeSpec,
  TOKENS,
} from "../src/ui/themes/index.ts";

let home: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "luna-themes-")));
  env = { XDG_CONFIG_HOME: join(home, ".config") };
});
afterEach(() => {
  const dir = join(home, ".config", "luna", "themes");
  try {
    chmodSync(dir, 0o755);
  } catch {
    // каталога может не быть
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const themesDir = () => join(home, ".config", "luna", "themes");
const userTheme = (name: string, body: string) => {
  mkdirSync(themesDir(), { recursive: true });
  writeFileSync(join(themesDir(), `${name}.toml`), body);
};
const ids = () => loadThemes(env).themes.map((t) => t.id);
const theme = (id: string): ThemeSpec => {
  const found = loadThemes(env).themes.find((t) => t.id === id);
  if (!found) throw new Error(`нет темы ${id}`);
  return found;
};
const COLORED = BUILTIN_ORDER.filter((id) => !id.startsWith("ansi"));

describe("constants", () => {
  test("parity with Python", () => {
    expect(TOKENS).toEqual([
      "bg",
      "panel",
      "element",
      "border",
      "border_subtle",
      "text",
      "muted",
      "strong",
      "primary",
      "on_primary",
      "accent",
      "tool",
      "code",
      "ok",
      "warn",
      "err",
      "add",
      "del",
      "add_bg",
      "del_bg",
    ]);
    expect(READABLE).toEqual([
      "text",
      "muted",
      "strong",
      "primary",
      "tool",
      "code",
      "ok",
      "warn",
      "err",
      "add",
      "del",
    ]);
    expect(SURFACES).toEqual(["bg", "panel", "element"]);
    expect(MIN_CONTRAST).toBe(4.5);
    expect(BUILTIN_ORDER).toEqual([
      "moonlight",
      "daymoon",
      "moonlight-cb",
      "daymoon-cb",
      "ansi-dark",
      "ansi-light",
    ]);
    expect(AUTO).toBe("auto");
    expect(AUTO_TITLE).toBe("Авто (по фону терминала)");
  });
});

describe("built-in themes", () => {
  test("order and titles", () => {
    expect(ids().slice(0, BUILTIN_ORDER.length)).toEqual([...BUILTIN_ORDER]);
    expect(theme("moonlight").title).toBe("Лунный свет");
    expect(theme("daymoon").title).toBe("Дневная луна");
    expect(theme("daymoon").dark).toBe(false);
    expect(theme("ansi-dark").ansi).toBe(true);
    expect(loadThemes(env).warnings).toEqual([]);
  });

  test.each([...BUILTIN_ORDER])("%s defines every token in TOKENS order", (id) => {
    expect(Object.keys(theme(id).tokens)).toEqual([...TOKENS]);
  });

  test("extends inherits dark/ansi of the parent", () => {
    expect(theme("moonlight-cb").dark).toBe(true);
    expect(theme("daymoon-cb").dark).toBe(false);
    expect(theme("moonlight-cb").tokens.bg).toBe(theme("moonlight").tokens.bg);
  });

  test.each(COLORED)("%s contrast", (id) => {
    const tk = theme(id).tokens;
    for (const name of READABLE)
      for (const surface of SURFACES)
        expect(contrast(tk[name], tk[surface])).toBeGreaterThanOrEqual(4.5);
    for (const surface of ["add_bg", "del_bg"] as const)
      expect(contrast(tk.text, tk[surface])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tk.on_primary, tk.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastIssues(theme(id))).toEqual([]);
  });

  test.each(COLORED)("%s decision button contrast", (id) => {
    const tk = theme(id).tokens;
    expect(contrast(tk.text, tk.panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tk.text, tk.border)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tk.on_primary, tk.primary)).toBeGreaterThanOrEqual(4.5);
    for (const bar of ["ok", "err", "warn"] as const)
      expect(contrast(tk[bar], tk.panel)).toBeGreaterThanOrEqual(3);
  });

  test("exact spec values", () => {
    expect(theme("moonlight").tokens.primary).toBe("#a3b5ff");
    expect(theme("daymoon").tokens.bg).toBe("#f8f7f3");
    expect(theme("moonlight-cb").tokens.ok).toBe("#6cb8ee");
    expect(theme("daymoon-cb").tokens.err).toBe("#9a4806");
    expect(theme("ansi-light").tokens.primary).toBe("ansi_blue");
    expect(theme("ansi-light").tokens.bg).toBe("default");
  });

  test("contrast math", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#000000")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#777777")).toBe(1);
  });

  test("contrastIssues lists pairs below the minimum; empty for ANSI", () => {
    const base = theme("moonlight");
    const dim = { ...base, tokens: { ...base.tokens, muted: "#20242c" } };
    const issues = contrastIssues(dim);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((i) => /^muted\/(bg|panel|element) \d+\.\d\d$/.test(i))).toBe(true);
    expect(contrastIssues(theme("ansi-dark"))).toEqual([]);
  });
});

describe("user themes", () => {
  test("extends a built-in", () => {
    userTheme("mine", 'title = "Моя"\nextends = "moonlight"\n[tokens]\nprimary = "#ffaa00"\n');
    const spec = theme("mine");
    expect(spec.title).toBe("Моя");
    expect(spec.tokens.primary).toBe("#ffaa00");
    expect(spec.tokens.bg).toBe(theme("moonlight").tokens.bg);
    expect(spec.dark).toBe(true);
    expect(ids()).toEqual([...BUILTIN_ORDER, "mine"]);
  });

  test("title defaults to the id; extends of an earlier user theme works", () => {
    userTheme("a", 'extends = "daymoon"\n');
    userTheme("b", 'extends = "a"\n[tokens]\nprimary = "#1d3fb8"\n');
    expect(theme("a").title).toBe("a");
    expect(theme("b").dark).toBe(false);
    expect(theme("b").tokens.bg).toBe(theme("daymoon").tokens.bg);
  });

  test("broken TOML is skipped with a warning", () => {
    userTheme("bad", "title = [unclosed");
    const set = loadThemes(env);
    expect(set.themes.map((t) => t.id)).not.toContain("bad");
    expect(set.warnings.some((w) => w.startsWith("тема bad: некорректный TOML ("))).toBe(true);
    expect(set.warnings.every((w) => w.endsWith(" — пропущена"))).toBe(true);
  });

  test("cannot shadow a built-in", () => {
    userTheme("moonlight", 'title = "X"\nextends = "daymoon"\n');
    const set = loadThemes(env);
    expect(set.themes.find((t) => t.id === "moonlight")?.title).toBe("Лунный свет");
    expect(set.warnings).toEqual(["тема moonlight: имя занято встроенной темой, файл пропущен"]);
  });

  test("unknown token skips the theme", () => {
    userTheme("odd", 'title = "Odd"\nextends = "moonlight"\n[tokens]\nsparkle = "#fff000"\n');
    const set = loadThemes(env);
    expect(set.themes.map((t) => t.id)).not.toContain("odd");
    expect(set.warnings).toEqual(["тема odd: unknown token 'sparkle' — пропущена"]);
  });

  test("low-contrast user theme is lifted", () => {
    userTheme("dim", 'title = "Dim"\nextends = "moonlight"\n[tokens]\nmuted = "#20242c"\n');
    const set = loadThemes(env);
    const spec = set.themes.find((t) => t.id === "dim");
    if (!spec) throw new Error("нет dim");
    expect(contrast(spec.tokens.muted, spec.tokens.element)).toBeGreaterThanOrEqual(4.5);
    expect(spec.tokens.muted).not.toBe("#20242c");
    expect(set.warnings).toEqual(["тема dim: muted подтянут до контраста 4.5:1"]);
  });

  test("lifting a light theme blends toward black", () => {
    userTheme("pale", 'extends = "daymoon"\n[tokens]\nmuted = "#e0e0e0"\n');
    const spec = theme("pale");
    expect(contrast(spec.tokens.muted, spec.tokens.element)).toBeGreaterThanOrEqual(4.5);
    expect(Number.parseInt(spec.tokens.muted.slice(1, 3), 16)).toBeLessThan(0xe0);
  });

  test("ANSI user theme is not lifted", () => {
    userTheme("term", 'extends = "ansi-dark"\n[tokens]\nmuted = "ansi_black"\n');
    const set = loadThemes(env);
    expect(set.themes.find((t) => t.id === "term")?.tokens.muted).toBe("ansi_black");
    expect(set.warnings).toEqual([]);
  });

  test("dark uses Python truthiness", () => {
    userTheme("t1", 'extends = "moonlight"\ndark = 0\n');
    userTheme("t2", 'extends = "daymoon"\ndark = "no"\n');
    expect(theme("t1").dark).toBe(false);
    expect(theme("t2").dark).toBe(true);
  });

  const BAD: [string, string][] = [
    [
      'extends = "moonlight"\n[tokens]\nprimary = "red"\n',
      "токен 'primary': значение 'red' не в формате #rrggbb",
    ],
    [
      'extends = "moonlight"\n[tokens]\nprimary = "#fff"\n',
      "токен 'primary': значение '#fff' не в формате #rrggbb",
    ],
    [
      'extends = "moonlight"\n[tokens]\nprimary = "#12"\n',
      "токен 'primary': значение '#12' не в формате #rrggbb",
    ],
    [
      'extends = "ansi-dark"\n[tokens]\nprimary = "#123456"\n',
      "токен 'primary': значение '#123456' не в формате ansi_*/default",
    ],
    ["tokens = 5\n", "[tokens] должен быть таблицей"],
    ['extends = "moonlight"\n[tokens]\nprimary = 5\n', "токен 'primary' должен быть строкой"],
    ["extends = [1]\n", "extends должен быть строкой"],
    ["extends = 7\n", "extends должен быть строкой"],
    ['extends = "ghost"\n', "неизвестная база extends='ghost'"],
    [
      '[tokens]\nbg = "#000000"\n',
      "не заданы токены: panel, element, border, border_subtle, text, muted, strong, primary, " +
        "on_primary, accent, tool, code, ok, warn, err, add, del, add_bg, del_bg",
    ],
  ];
  test.each(BAD)("bad theme %p is skipped with a warning", (body, reason) => {
    userTheme("bad", body);
    const set = loadThemes(env);
    const got = set.themes.map((t) => t.id);
    expect(got).toEqual([...BUILTIN_ORDER]);
    expect(set.warnings).toEqual([`тема bad: ${reason} — пропущена`]);
  });

  test("unreadable themes directory keeps the built-ins", () => {
    userTheme("x", 'extends = "moonlight"\n');
    chmodSync(themesDir(), 0o000);
    let blocked = true;
    try {
      readdirSync(themesDir());
      blocked = false;
    } catch {
      // ожидаемо: каталог не читается
    }
    if (!blocked) return; // Windows или root: права не мешают чтению
    const set = loadThemes(env);
    expect(set.themes.map((t) => t.id)).toEqual([...BUILTIN_ORDER]);
    expect(set.warnings.length).toBe(1);
    expect(set.warnings[0]).toStartWith("темы пользователя: ");
    expect(set.warnings[0]).toEndWith(" — пропущены");
  });

  test("every kind of damage at once leaves the built-ins intact", () => {
    userTheme("broken", "title = [unclosed");
    userTheme("odd", 'extends = "moonlight"\n[tokens]\nsparkle = "#fff000"\n');
    userTheme("daymoon", 'extends = "moonlight"\n');
    userTheme("ghost", 'extends = "nowhere"\n');
    userTheme("good", 'title = "Хорошая"\nextends = "moonlight-cb"\n');
    mkdirSync(join(themesDir(), "folder.toml"));
    writeFileSync(join(themesDir(), "notes.txt"), "не тема");
    const set = loadThemes(env);
    expect(set.themes.map((t) => t.id)).toEqual([...BUILTIN_ORDER, "good"]);
    expect(set.themes.find((t) => t.id === "daymoon")?.title).toBe("Дневная луна");
    const byTheme = set.warnings.map((w) => w.split(":")[0]);
    expect(byTheme).toEqual([
      "тема broken",
      "тема daymoon",
      "тема folder",
      "тема ghost",
      "тема odd",
    ]);
    const { theme: picked, warnings } = resolveTheme("good", { darkTerminal: false, env });
    expect(picked.title).toBe("Хорошая");
    expect(warnings).toEqual(set.warnings);
  });

  test("a missing config directory is fine", () => {
    const set = loadThemes({ XDG_CONFIG_HOME: join(home, "nope") });
    expect(set.themes.map((t) => t.id)).toEqual([...BUILTIN_ORDER]);
    expect(set.warnings).toEqual([]);
  });
});

describe("resolveTheme", () => {
  test("auto follows the terminal", () => {
    expect(resolveTheme("auto", { darkTerminal: true, env }).theme.id).toBe("moonlight");
    expect(resolveTheme("auto", { darkTerminal: false, env }).theme.id).toBe("daymoon");
    expect(resolveTheme("daymoon-cb", { darkTerminal: true, env }).theme.id).toBe("daymoon-cb");
  });

  test("unknown choice falls back to auto with a warning", () => {
    const { theme: picked, warnings } = resolveTheme("neon", { darkTerminal: false, env });
    expect(picked.id).toBe("daymoon");
    expect(warnings).toEqual(["неизвестная тема 'neon' — используется «Авто»"]);
  });
});
