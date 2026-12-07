/**
 * Тема TUI: отображение ролевых токенов (`ui/themes`) в цвета OpenTUI и `SyntaxStyle`
 * для markdown по текущей теме.
 *
 * - `#rrggbb` → truecolor (`RGBA.fromHex`);
 * - `ansi_<имя>` → индекс палитры терминала (`RGBA.fromIndex`), `bright_*` — +8;
 * - `default` → цвет терминала по умолчанию: для фоновых токенов — фон, для остальных — текст.
 */
import { RGBA, type StyleDefinitionInput, SyntaxStyle } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { type ThemeSpec, type ThemeToken, TOKENS } from "../ui/themes/index.ts";

/** Роль токена: цвет текста или цвет фона (важно для `default`). */
export type TokenRole = "fg" | "bg";

/** Явная таблица ролей токенов: фоны — поверхности и фоны строк диффа. */
export const TOKEN_ROLES: Readonly<Record<ThemeToken, TokenRole>> = Object.freeze({
  bg: "bg",
  panel: "bg",
  element: "bg",
  border: "fg",
  border_subtle: "fg",
  text: "fg",
  muted: "fg",
  strong: "fg",
  primary: "fg",
  on_primary: "fg",
  accent: "fg",
  tool: "fg",
  code: "fg",
  ok: "fg",
  warn: "fg",
  err: "fg",
  add: "fg",
  del: "fg",
  add_bg: "bg",
  del_bg: "bg",
});

/** Базовые индексы ANSI-цветов; `bright_*` — плюс 8. */
const ANSI_INDEX: Readonly<Record<string, number>> = {
  black: 0,
  red: 1,
  green: 2,
  yellow: 3,
  blue: 4,
  magenta: 5,
  cyan: 6,
  white: 7,
};

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** Значение токена (`#rrggbb`, `ansi_*`, `default`) → цвет OpenTUI; неизвестное — ошибка. */
export function toRgba(value: string, role: TokenRole): RGBA {
  if (HEX_RE.test(value)) return RGBA.fromHex(value);
  if (value === "default") {
    return role === "bg" ? RGBA.defaultBackground() : RGBA.defaultForeground();
  }
  if (value.startsWith("ansi_")) {
    let name = value.slice("ansi_".length);
    let offset = 0;
    if (name.startsWith("bright_")) {
      name = name.slice("bright_".length);
      offset = 8;
    }
    const base = ANSI_INDEX[name];
    if (base !== undefined) return RGBA.fromIndex(base + offset);
  }
  throw new Error(`неизвестный цвет темы: ${JSON.stringify(value)}`);
}

/** Тема в цветах OpenTUI: исходная спецификация и цвет каждого токена. */
export interface TuiTheme {
  spec: ThemeSpec;
  color: Readonly<Record<ThemeToken, RGBA>>;
}

/**
 * Кэш собранных тем. Ключ — сам объект `ThemeSpec`, а не его `id`: после перечитывания тем
 * пользовательская тема с тем же `id` может иметь другие токены.
 */
const builtThemes = new WeakMap<ThemeSpec, TuiTheme>();

/**
 * Собрать цвета OpenTUI для всех токенов темы. Результат мемоизирован по спецификации: для одной
 * и той же `ThemeSpec` возвращается тот же объект, поэтому значение `ThemeContext` стабильно и
 * `SyntaxStyle` не пересоздаётся на каждом рендере.
 */
export function buildTuiTheme(spec: ThemeSpec): TuiTheme {
  const cached = builtThemes.get(spec);
  if (cached !== undefined) return cached;
  const color = {} as Record<ThemeToken, RGBA>;
  for (const token of TOKENS) color[token] = toRgba(spec.tokens[token], TOKEN_ROLES[token]);
  const theme: TuiTheme = { spec, color: Object.freeze(color) };
  builtThemes.set(spec, theme);
  return theme;
}

/**
 * Запасная тема контекста (до того как приложение подставит выбранную): все токены — цвета
 * терминала по умолчанию, без чтения файлов.
 */
const FALLBACK_SPEC: ThemeSpec = {
  id: "fallback",
  title: "Цвета терминала",
  dark: true,
  ansi: true,
  tokens: Object.freeze(
    Object.fromEntries(TOKENS.map((t) => [t, "default"])) as Record<ThemeToken, string>,
  ),
};

/**
 * Текущая тема TUI; приложение кладёт сюда выбранную через `ThemeContext.Provider`. Значение —
 * результат `buildTuiTheme` (мемоизирован по спецификации): новый объект темы на каждом рендере
 * пересоздал бы `SyntaxStyle`.
 */
export const ThemeContext = createContext<TuiTheme>(buildTuiTheme(FALLBACK_SPEC));

/** Текущая тема TUI. */
export function useTheme(): TuiTheme {
  return useContext(ThemeContext);
}

/** Стили markdown и подсветки кода (scope'ы tree-sitter и `markup.*`) из токенов темы. */
function syntaxStyles(theme: TuiTheme): Record<string, StyleDefinitionInput> {
  const c = theme.color;
  return {
    default: { fg: c.text },
    keyword: { fg: c.accent },
    "keyword.function": { fg: c.accent },
    string: { fg: c.ok },
    comment: { fg: c.muted, italic: true },
    number: { fg: c.warn },
    constant: { fg: c.warn },
    boolean: { fg: c.warn },
    function: { fg: c.primary },
    "function.method": { fg: c.primary },
    type: { fg: c.tool },
    variable: { fg: c.text },
    property: { fg: c.text },
    operator: { fg: c.muted },
    punctuation: { fg: c.muted },
    "markup.heading": { fg: c.primary, bold: true },
    "markup.strong": { bold: true },
    "markup.italic": { italic: true },
    "markup.strikethrough": { strikethrough: true },
    "markup.list": { fg: c.primary },
    "markup.quote": { fg: c.muted, italic: true },
    "markup.raw": { fg: c.code },
    "markup.link": { fg: c.accent, underline: true },
    "markup.link.url": { fg: c.accent, underline: true },
    "markup.link.label": { fg: c.accent },
  };
}

/**
 * Создаёт `SyntaxStyle` текущей темы. Вызывать один раз на уровне приложения
 * (`SyntaxStyleProvider`) и раздавать вниз через `SyntaxStyleContext`, а не в каждом сообщении.
 *
 * Стиль создаётся только при живом рендерере (владелец — `renderer.nativeScene`), поэтому на
 * первом кадре — `null`. При смене темы прежний стиль освобождается (`destroy`) лишь после того,
 * как новый попал в отрисованное дерево: в промежутке markdown не держит уничтоженный стиль.
 * При размонтировании освобождаются все созданные стили.
 */
export function useSyntaxStyle(): SyntaxStyle | null {
  const renderer = useRenderer();
  const theme = useTheme();
  const [style, setStyle] = useState<SyntaxStyle | null>(null);
  // все созданные и ещё не освобождённые стили (включая не дошедший до коммита)
  const owned = useRef<Set<SyntaxStyle>>(new Set());
  useEffect(() => {
    const next = SyntaxStyle.fromStyles(syntaxStyles(theme), renderer.nativeScene);
    owned.current.add(next);
    setStyle(next);
  }, [renderer, theme]);
  useEffect(() => {
    // новый стиль закоммичен — прежние больше никто не держит
    if (style === null) return;
    for (const old of owned.current) {
      if (old === style) continue;
      old.destroy();
      owned.current.delete(old);
    }
  }, [style]);
  useEffect(() => {
    const all = owned.current;
    return () => {
      for (const old of all) old.destroy();
      all.clear();
    };
  }, []);
  return style;
}

/** `SyntaxStyle` приложения; `null` — стиль ещё не создан (первый кадр) или провайдера нет. */
export const SyntaxStyleContext = createContext<SyntaxStyle | null>(null);

/** Создаёт `SyntaxStyle` текущей темы один раз и раздаёт его через `SyntaxStyleContext`. */
export function SyntaxStyleProvider(props: { children: ReactNode }): ReactNode {
  const style = useSyntaxStyle();
  return createElement(SyntaxStyleContext.Provider, { value: style }, props.children);
}

/** Общий `SyntaxStyle` приложения из `SyntaxStyleContext` (для markdown в сообщениях). */
export function useAppSyntaxStyle(): SyntaxStyle | null {
  return useContext(SyntaxStyleContext);
}
