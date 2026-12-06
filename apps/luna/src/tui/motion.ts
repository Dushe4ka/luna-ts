/**
 * Анимация: синусоидальное «дыхание» между двумя цветами темы и выключатель анимации
 * (перенос `PY/luna/ui/motion.py`). Чистые функции, без рендеринга.
 */
import { hexToRgb, lerpRgb, rgbToHex } from "../ui/colors.ts";

type Env = Record<string, string | undefined>;

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * Смешать `low → high` по синусу с периодом `periodSec` секунд.
 *
 * Яркость — `floor + (1 − floor) · (0.5 + 0.5 · sin(2π · elapsed / period))`, поэтому
 * `elapsed = period / 4` — гребень (ровно `high`). ANSI-цвета не смешиваются: если хоть один
 * цвет не `#rrggbb`, возвращается `high`.
 */
export function breath(
  elapsedSec: number,
  periodSec: number,
  low: string,
  high: string,
  opts: { floor?: number } = {},
): string {
  if (!(HEX_RE.test(low) && HEX_RE.test(high))) return high;
  const floor = opts.floor ?? 0;
  const wave = 0.5 + 0.5 * Math.sin((2 * Math.PI * elapsedSec) / periodSec);
  const brightness = floor + (1 - floor) * wave;
  return rgbToHex(lerpRgb(hexToRgb(low), hexToRgb(high), brightness));
}

/**
 * Анимировать ли интерфейс. Выключено при `setting = false` (`ui.motion`),
 * `TEXTUAL_ANIMATIONS=none` или непустом `NO_MOTION`.
 */
export function motionEnabled(env: Env, setting: boolean): boolean {
  if (!setting) return false;
  if ((env.TEXTUAL_ANIMATIONS ?? "").trim().toLowerCase() === "none") return false;
  return !env.NO_MOTION;
}
