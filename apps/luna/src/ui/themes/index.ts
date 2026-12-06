/**
 * Цветовые темы: ролевые токены из TOML (перенос `PY/luna/ui/themes/__init__.py`).
 *
 * Модуль не зависит от рендерера: отображение токенов в OpenTUI — забота TUI.
 * В отличие от Python здесь нет глобального списка предупреждений и «активной» темы:
 * предупреждения возвращаются вместе с результатом, а выбранная тема живёт в TUI.
 * Встроенные темы импортируются как TOML-модули, поэтому попадают в собранный бинарник.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { comparePy, pyFixed, pyRepr, pyStr, userConfigDir } from "@luna/core";
import { parse, TomlError } from "smol-toml";
import { hexToRgb, lerpRgb, rgbToHex } from "../colors.ts";
import ansiDark from "./ansi-dark.toml";
import ansiLight from "./ansi-light.toml";
import daymoon from "./daymoon.toml";
import daymoonCb from "./daymoon-cb.toml";
import moonlight from "./moonlight.toml";
import moonlightCb from "./moonlight-cb.toml";

type Env = Record<string, string | undefined>;

export const TOKENS = [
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
] as const;

export type ThemeToken = (typeof TOKENS)[number];

/** Текстовые токены, контраст которых проверяется на каждой поверхности. */
export const READABLE: readonly ThemeToken[] = [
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
];
export const SURFACES: readonly ThemeToken[] = ["bg", "panel", "element"];
export const MIN_CONTRAST = 4.5;
export const BUILTIN_ORDER: readonly string[] = [
  "moonlight",
  "daymoon",
  "moonlight-cb",
  "daymoon-cb",
  "ansi-dark",
  "ansi-light",
];
export const AUTO = "auto";
export const AUTO_TITLE = "Авто (по фону терминала)";

const BUILTIN_RAW: Readonly<Record<string, unknown>> = {
  moonlight,
  daymoon,
  "moonlight-cb": moonlightCb,
  "daymoon-cb": daymoonCb,
  "ansi-dark": ansiDark,
  "ansi-light": ansiLight,
};

const LIFT_STEP = 0.05;
const LIFT_MAX_STEPS = 20;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const ANSI_RE = /^(default|ansi_[a-z_]+)$/;
const TOKEN_SET: ReadonlySet<string> = new Set(TOKENS);

/** Одна разрешённая тема: все токены заданы, плюс метаданные. */
export interface ThemeSpec {
  id: string;
  title: string;
  dark: boolean;
  ansi: boolean;
  tokens: Readonly<Record<ThemeToken, string>>;
}

/** Встроенные темы в порядке `BUILTIN_ORDER`, затем корректные пользовательские. */
export interface ThemeSet {
  themes: ThemeSpec[];
  warnings: string[];
}

/** Ошибка формата темы (аналог `ValueError` в Python): тема пропускается. */
class ThemeError extends Error {}

type Table = Record<string, unknown>;

/** Таблица TOML (не массив и не дата) — аналог `Mapping` в Python. */
function isTable(value: unknown): value is Table {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Истинность значения по правилам Python `bool()`. */
function pyBool(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isTable(value)) return Object.keys(value).length > 0;
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  return Boolean(value);
}

/** Есть ли ключ в таблице (`key in raw` у Python). */
const has = (raw: Table, key: string) => Object.hasOwn(raw, key);

/** Прочитать пользовательский TOML; ошибки формата — `ThemeError` с понятным текстом. */
function readTheme(path: string): Table {
  const data = readFileSync(path);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch (err) {
    throw new ThemeError((err as Error).message);
  }
  try {
    return parse(text) as Table;
  } catch (err) {
    if (err instanceof TomlError) {
      // Первая строка smol-toml без префикса — в духе `tomllib`: «Invalid value (at line 1, column 10)».
      const first = (err.message.split("\n")[0] ?? "").replace(/^Invalid TOML document: /, "");
      const reason = first.charAt(0).toUpperCase() + first.slice(1);
      throw new ThemeError(
        `некорректный TOML (${reason} (at line ${err.line}, column ${err.column}))`,
      );
    }
    throw err;
  }
}

/** Собрать `ThemeSpec` из сырой таблицы (с необязательным `extends`). */
function build(themeId: string, raw: Table, base: ReadonlyMap<string, ThemeSpec>): ThemeSpec {
  const tokens = new Map<string, string>();
  let dark = pyBool(has(raw, "dark") ? raw.dark : true);
  let ansi = pyBool(has(raw, "ansi") ? raw.ansi : false);
  const parentId = has(raw, "extends") ? raw.extends : undefined;
  if (parentId !== undefined) {
    if (typeof parentId !== "string") throw new ThemeError("extends должен быть строкой");
    const parent = base.get(parentId);
    if (parent === undefined) throw new ThemeError(`неизвестная база extends=${pyRepr(parentId)}`);
    for (const [name, value] of Object.entries(parent.tokens)) tokens.set(name, value);
    dark = pyBool(has(raw, "dark") ? raw.dark : parent.dark);
    ansi = pyBool(has(raw, "ansi") ? raw.ansi : parent.ansi);
  }
  const own = has(raw, "tokens") ? raw.tokens : {};
  if (!isTable(own)) throw new ThemeError("[tokens] должен быть таблицей");
  for (const [name, value] of Object.entries(own)) {
    if (!TOKEN_SET.has(name)) throw new ThemeError(`unknown token ${pyRepr(name)}`);
    if (typeof value !== "string")
      throw new ThemeError(`токен ${pyRepr(name)} должен быть строкой`);
    tokens.set(name, value);
  }
  const pattern = ansi ? ANSI_RE : HEX_RE;
  for (const [name, value] of tokens) {
    if (!pattern.test(value)) {
      const kind = ansi ? "ansi_*/default" : "#rrggbb";
      throw new ThemeError(`токен ${pyRepr(name)}: значение ${pyRepr(value)} не в формате ${kind}`);
    }
  }
  const missing = TOKENS.filter((name) => !tokens.has(name));
  if (missing.length) throw new ThemeError(`не заданы токены: ${missing.join(", ")}`);
  return {
    id: themeId,
    title: has(raw, "title") ? titleText(raw.title) : themeId,
    dark,
    ansi,
    tokens: Object.freeze(orderedTokens((name) => tokens.get(name) as string)),
  };
}

/**
 * Python `str()` для значения `title`: строка как есть, таблицы и массивы — как их `repr`,
 * дата TOML — в её текстовой записи. Никогда не бросает (таблица smol-toml без прототипа
 * ломает `String()`).
 */
function titleText(value: unknown): string {
  try {
    return value instanceof Date ? value.toString() : pyStr(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** Токены в порядке `TOKENS`. */
function orderedTokens(get: (name: ThemeToken) => string): Record<ThemeToken, string> {
  const out = {} as Record<ThemeToken, string>;
  for (const name of TOKENS) out[name] = get(name);
  return out;
}

/** Относительная яркость WCAG для `#rrggbb`. */
function luminance(color: string): number {
  const [r, g, b] = hexToRgb(color).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Контраст WCAG двух цветов `#rrggbb` (1.0 .. 21.0). */
export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function worst(tokens: Readonly<Record<ThemeToken, string>>, token: ThemeToken): number {
  return Math.min(...SURFACES.map((s) => contrast(tokens[token], tokens[s])));
}

/** Пары `токен/поверхность отношение` ниже минимума (для ANSI-тем всегда пусто). */
export function contrastIssues(spec: ThemeSpec): string[] {
  if (spec.ansi) return [];
  const issues: string[] = [];
  for (const token of READABLE) {
    for (const surface of SURFACES) {
      const ratio = contrast(spec.tokens[token], spec.tokens[surface]);
      if (ratio < MIN_CONTRAST) issues.push(`${token}/${surface} ${pyFixed(ratio, 2)}`);
    }
  }
  return issues;
}

/** Подтянуть малоконтрастные текстовые токены к белому (тёмная тема) или чёрному (светлая). */
function liftContrast(spec: ThemeSpec, warnings: string[]): ThemeSpec {
  const target = hexToRgb(spec.dark ? "#ffffff" : "#000000");
  const tokens: Record<ThemeToken, string> = { ...spec.tokens };
  for (const token of READABLE) {
    if (worst(tokens, token) >= MIN_CONTRAST) continue;
    const start = hexToRgb(tokens[token]);
    for (let step = 1; step <= LIFT_MAX_STEPS; step++) {
      tokens[token] = rgbToHex(lerpRgb(start, target, LIFT_STEP * step));
      if (worst(tokens, token) >= MIN_CONTRAST) break;
    }
    warnings.push(`тема ${spec.id}: ${token} подтянут до контраста 4.5:1`);
  }
  return { ...spec, tokens: Object.freeze(tokens) };
}

/** Сообщение ошибки ввода-вывода (аналог `str(OSError)`). */
const errText = (err: unknown) => (err instanceof Error ? err.message : titleText(err));

/** Пути `*.toml` каталога в порядке Python `sorted(glob)`; `null` — каталога нет. */
function listThemeFiles(dir: string): string[] | null {
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  return readdirSync(dir)
    .filter((name) => name.endsWith(".toml"))
    .sort(comparePy);
}

/** Загрузить встроенные темы, затем пользовательские из `<config>/themes`. */
export function loadThemes(env: Env): ThemeSet {
  const warnings: string[] = [];
  const themes = new Map<string, ThemeSpec>();
  for (const id of BUILTIN_ORDER) {
    const raw = BUILTIN_RAW[id];
    if (!isTable(raw)) throw new Error(`встроенная тема ${id} не найдена`);
    themes.set(id, build(id, raw, themes));
  }
  const builtin = new Set(themes.keys());
  const userDir = join(userConfigDir(env), "themes");
  let names: string[];
  try {
    names = listThemeFiles(userDir) ?? [];
  } catch (err) {
    warnings.push(`темы пользователя: ${errText(err)} — пропущены`);
    return { themes: [...themes.values()], warnings };
  }
  for (const name of names) {
    const id = name.length > ".toml".length ? name.slice(0, -".toml".length) : name;
    if (builtin.has(id)) {
      warnings.push(`тема ${id}: имя занято встроенной темой, файл пропущен`);
      continue;
    }
    let spec: ThemeSpec;
    try {
      spec = build(id, readTheme(join(userDir, name)), themes);
      if (!spec.ansi) spec = liftContrast(spec, warnings);
    } catch (err) {
      // Любая ошибка одной темы — пропуск с предупреждением: битая тема не роняет TUI.
      warnings.push(`тема ${id}: ${errText(err)} — пропущена`);
      continue;
    }
    themes.set(id, spec);
  }
  return { themes: [...themes.values()], warnings };
}

/** Выбрать тему по настройке; `auto` следует фону терминала, неизвестная — «Авто». */
export function resolveTheme(
  choice: string,
  opts: { darkTerminal: boolean; env: Env },
): { theme: ThemeSpec; warnings: string[] } {
  const { themes, warnings } = loadThemes(opts.env);
  const autoId = opts.darkTerminal ? "moonlight" : "daymoon";
  const byId = (id: string) => themes.find((t) => t.id === id);
  const auto = byId(autoId) as ThemeSpec;
  if (choice === AUTO) return { theme: auto, warnings };
  const picked = byId(choice);
  if (picked) return { theme: picked, warnings };
  warnings.push(`неизвестная тема ${pyRepr(choice)} — используется «Авто»`);
  return { theme: auto, warnings };
}
