// Математика фона «Созвездия»: чистые функции без DOM (рисует ConstellationBackground).

export type Density = "few" | "medium" | "many";

export const STAR_COUNT: Record<Density, number> = { few: 40, medium: 64, many: 90 };
/** Линия между звёздами — ближе этой доли меньшей стороны области. */
export const LINK_RATIO = 0.24;
/** Курсор достаёт дальше звёзд друг до друга. */
export const CURSOR_RATIO = 1.4;
const SPEED = 6; // пикселей в секунду

export interface Star {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
}

export function makeStars(count: number, w: number, h: number, rand: () => number): Star[] {
  return Array.from({ length: count }, () => {
    const angle = rand() * Math.PI * 2;
    return {
      x: rand() * w,
      y: rand() * h,
      vx: Math.cos(angle) * SPEED,
      vy: Math.sin(angle) * SPEED,
      r: 0.6 + rand() * 1.2,
    };
  });
}

export function stepStars(stars: Star[], w: number, h: number, dt: number): void {
  for (const s of stars) {
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    if (s.x < 0 || s.x > w) {
      s.vx = -s.vx;
      s.x = Math.min(w, Math.max(0, s.x));
    }
    if (s.y < 0 || s.y > h) {
      s.vy = -s.vy;
      s.y = Math.min(h, Math.max(0, s.y));
    }
  }
}

/** Пары звёзд ближе LINK_RATIO меньшей стороны. O(n²), n ≤ 90. */
export function links(
  stars: Star[],
  w: number,
  h: number,
): { a: number; b: number; alpha: number }[] {
  const max = Math.min(w, h) * LINK_RATIO;
  const maxSquared = max * max;
  const out: { a: number; b: number; alpha: number }[] = [];
  for (let a = 0; a < stars.length; a++) {
    const sa = stars[a] as Star;
    for (let b = a + 1; b < stars.length; b++) {
      const sb = stars[b] as Star;
      const dx = sa.x - sb.x;
      const dy = sa.y - sb.y;
      const squared = dx * dx + dy * dy;
      if (squared < maxSquared) out.push({ a, b, alpha: 1 - Math.sqrt(squared) / max });
    }
  }
  return out;
}

/** Связи курсора со звёздами в радиусе LINK_RATIO × CURSOR_RATIO. */
export function cursorLinks(
  stars: Star[],
  w: number,
  h: number,
  cx: number,
  cy: number,
): { i: number; alpha: number }[] {
  const max = Math.min(w, h) * LINK_RATIO * CURSOR_RATIO;
  const maxSquared = max * max;
  const out: { i: number; alpha: number }[] = [];
  stars.forEach((s, i) => {
    const dx = s.x - cx;
    const dy = s.y - cy;
    const squared = dx * dx + dy * dy;
    if (squared < maxSquared) out.push({ i, alpha: 1 - Math.sqrt(squared) / max });
  });
  return out;
}

/** Новый размер области: звёзды остаются, координаты растягиваются пропорционально. */
export function rescaleStars(
  stars: Star[],
  fromW: number,
  fromH: number,
  w: number,
  h: number,
): void {
  if (fromW <= 0 || fromH <= 0) return;
  const kx = w / fromW;
  const ky = h / fromH;
  for (const s of stars) {
    s.x *= kx;
    s.y *= ky;
  }
}
