/**
 * Общая RGB-математика truecolor-интерфейса (перенос `PY/luna/ui/colors.py`).
 * Чистые функции, без рендеринга.
 */

export type Rgb = readonly [number, number, number];

/** Округление как у Python `round`: половина — к чётному. */
export function pyRound(x: number): number {
  if (Math.abs(x % 1) === 0.5) return 2 * Math.round(x / 2);
  return Math.round(x);
}

/** `#aabbcc` → `[0xaa, 0xbb, 0xcc]`. */
export function hexToRgb(hex: string): Rgb {
  const h = hex.replace(/^#+/, "");
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

/** `[0xaa, 0xbb, 0xcc]` → `#aabbcc`; каналы зажимаются в 0..255. */
export function rgbToHex(rgb: Rgb): string {
  return `#${rgb
    .map((c) =>
      Math.max(0, Math.min(255, pyRound(c)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** Линейная интерполяция двух RGB: `t=0` — `a`, `t=1` — `b`. */
export function lerpRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    pyRound(a[0] + (b[0] - a[0]) * t),
    pyRound(a[1] + (b[1] - a[1]) * t),
    pyRound(a[2] + (b[2] - a[2]) * t),
  ];
}
