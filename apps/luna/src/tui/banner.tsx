/**
 * Стартовый баннер TUI: луна и вордмарк LUNA (перенос `PY/luna/tui/banner.py` и `_WORDMARK`,
 * `_TAGLINE`, `_gradient_stops` из `PY/luna/ui/splash.py`).
 *
 * Показывается один раз первым элементом ленты и прокручивается вместе с ней. Луна строится по
 * полю расстояний от центра (не нарисована руками): четыре полосы плотности `█▓▒░` сглаживают
 * край, `ASPECT` компенсирует вытянутые ячейки терминала. Свет — сверху слева: цвет идёт от
 * `strong` к `border`; ANSI-цвета не смешиваются — освещённая и теневая половины.
 */
import { memo, type ReactNode } from "react";
import { hexToRgb, lerpRgb, rgbToHex } from "../ui/colors.ts";
import { usePanelProbe } from "./probe.ts";
import { toRgba, useTheme } from "./theme.ts";

const ROWS = 13;
const COLS = 31;
const ASPECT = 2.05;
const RADIUS = (ROWS - 1) / 2;
/** Порог расстояния от края круга → символ плотности. */
const BANDS: readonly (readonly [number, string])[] = [
  [-0.9, "█"],
  [-0.35, "▓"],
  [0.15, "▒"],
  [0.55, "░"],
];
/** Направление на источник света (вверх-влево). */
const LIGHT = [-0.55, -0.85] as const;
const LIGHT_LEN = Math.hypot(LIGHT[0], LIGHT[1]);

/** Слоган под вордмарком (`_TAGLINE`). */
export const TAGLINE = "YOUR AI AGENT COMPANION";

/** Вордмарк «L U N A» из пяти строк (`_WORDMARK`). */
export const WORDMARK: readonly string[] = [
  "█        █    █    █    █     ███  ",
  "█        █    █    ██   █    █   █ ",
  "█        █    █    █ █  █    ██████",
  "█        █    █    █  █ █    █    █",
  "██████    ████     █   ██    █    █",
];

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** Ячейка баннера: символ и цвет (значение токена: `#rrggbb`, `ansi_*`, `default`). */
export interface BannerCell {
  ch: string;
  color: string | null;
}

/** Символ ячейки луны или `null` вне круга. */
function moonGlyphAt(dx: number, dy: number): string | null {
  const edge = Math.hypot(dx, dy) - RADIUS;
  for (const [threshold, glyph] of BANDS) {
    if (edge <= threshold) return glyph;
  }
  return null;
}

/** Цвет ячейки по освещённости; `nx`/`ny` нормированы в [-1, 1]. */
function moonColorAt(nx: number, ny: number, lit: string, shadow: string): string {
  const dot = (nx * LIGHT[0] + ny * LIGHT[1]) / LIGHT_LEN;
  const brightness = Math.max(0, Math.min(1, 0.5 + 0.5 * dot));
  if (!(HEX_RE.test(lit) && HEX_RE.test(shadow))) {
    // ANSI-цвета не смешиваются: освещённая половина / теневая
    return brightness >= 0.5 ? lit : shadow;
  }
  return rgbToHex(lerpRgb(hexToRgb(shadow), hexToRgb(lit), brightness));
}

/** Ячейки луны: `ROWS` строк по `COLS`; вне круга — пробел без цвета. */
export function moonCells(lit: string, shadow: string): BannerCell[][] {
  const cx = (COLS - 1) / 2;
  const cy = (ROWS - 1) / 2;
  const rows: BannerCell[][] = [];
  for (let y = 0; y < ROWS; y++) {
    const row: BannerCell[] = [];
    for (let x = 0; x < COLS; x++) {
      const dx = (x - cx) / ASPECT;
      const dy = y - cy;
      const glyph = moonGlyphAt(dx, dy);
      row.push(
        glyph === null
          ? { ch: " ", color: null }
          : { ch: glyph, color: moonColorAt(dx / RADIUS, dy / RADIUS, lit, shadow) },
      );
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Градиент из нескольких `#rrggbb` в `steps` равноотстоящих точках (`_gradient_stops`): концы
 * попадают точно; `steps <= 1` — только первый цвет.
 */
export function gradientStops(colors: readonly string[], steps: number): string[] {
  const first = colors[0] ?? "#000000";
  if (steps <= 1) return [first];
  const rgb = colors.map(hexToRgb);
  const segments = rgb.length - 1;
  const out: string[] = [];
  for (let i = 0; i < steps; i++) {
    const t = (i / (steps - 1)) * segments;
    const seg = Math.min(Math.floor(t), segments - 1);
    const from = rgb[seg];
    const to = rgb[seg + 1];
    if (from === undefined || to === undefined) throw new Error("градиенту нужно ≥ 2 цветов");
    out.push(rgbToHex(lerpRgb(from, to, t - seg)));
  }
  return out;
}

/** Ячейки вордмарка: градиент по колонкам; если цвет не `#rrggbb` — сплошной первый цвет. */
export function wordmarkCells(gradient: readonly string[]): BannerCell[][] {
  const width = WORDMARK[0]?.length ?? 0;
  const first = gradient[0] ?? "default";
  const stops = gradient.every((c) => HEX_RE.test(c))
    ? gradientStops(gradient, width)
    : Array.from({ length: width }, () => first);
  return WORDMARK.map((row) => [...row].map((ch, x) => ({ ch, color: stops[x] ?? first })));
}

/**
 * Хвостовой пробел строки баннера. Rich `Align.center` ставит строку с отступом
 * `(ширина − длина) // 2` (вниз), а yoga при `alignItems: center` округляет половину вверх.
 * Лишний пробел справа делает разность чётной ровно тогда, когда она была нечётной, и колонки
 * совпадают с Python при любой ширине.
 */
const PAD = " ";

/** Строка ячеек одним `<text>`: подряд идущие ячейки одного цвета — один `<span>`. */
function CellLine(props: { cells: readonly BannerCell[] }): ReactNode {
  const runs: { text: string; color: string | null }[] = [];
  for (const cell of [...props.cells, { ch: PAD, color: null }]) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.color === cell.color) last.text += cell.ch;
    else runs.push({ text: cell.ch, color: cell.color });
  }
  return (
    <text>
      {runs.map((run, i) =>
        run.color === null ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: порядок отрезков строки неизменен
          <span key={i}>{run.text}</span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: порядок отрезков строки неизменен
          <span key={i} fg={toRgba(run.color, "fg")}>
            {run.text}
          </span>
        ),
      )}
    </text>
  );
}

/**
 * Луна, вордмарк, версия и слоган; каждая строка по центру (как `Align.center` в Python).
 * Отступы `padding: 1 0 2 0` — из `luna.tcss` (`LunaBanner`).
 */
export const LunaBanner = memo(function LunaBanner(props: { version: string }): ReactNode {
  usePanelProbe("banner");
  const theme = useTheme();
  const t = theme.spec.tokens;
  const moon = moonCells(t.strong, t.border);
  const word = wordmarkCells([t.primary, t.strong, t.accent, t.primary]);
  return (
    <box flexDirection="column" alignItems="center" flexShrink={0} paddingTop={1} paddingBottom={2}>
      {moon.map((row, y) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: строки луны неизменны
        <CellLine key={`m${y}`} cells={row} />
      ))}
      <text> </text>
      {word.map((row, y) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: строки вордмарка неизменны
        <CellLine key={`w${y}`} cells={row} />
      ))}
      <text> </text>
      <text fg={theme.color.primary}>{`v${props.version}  ·  AI AGENT HARNESS${PAD}`}</text>
      <text fg={theme.color.accent}>{`${TAGLINE}${PAD}`}</text>
    </box>
  );
});
