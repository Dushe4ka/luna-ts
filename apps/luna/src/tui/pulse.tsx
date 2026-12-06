/**
 * Пульс: единственная анимация TUI (перенос `PulseGlyph` из `PY/luna/tui/widgets.py`).
 *
 * `PulseProvider` держит один таймер на всё приложение (период `GLYPH_SECONDS`, как общий
 * `set_interval` в Python `LunaApp`) и раздаёт текущее время; каждый `PulseGlyph` считает свой
 * кадр от момента монтирования: мерцающий глиф и «дыхание» цвета `primary → accent`.
 * При выключенной анимации таймера нет, глиф статичный (`⏺`, цвет `primary`).
 */
import { TextAttributes } from "@opentui/core";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { breath } from "./motion.ts";
import { toRgba, useTheme } from "./theme.ts";

/** Медленное мерцание: в основном четырёхлучевая звезда с короткими тонкими фазами. */
const GLYPHS = ["✳", "✦", "✳", "✧"] as const;
/** Секунд на кадр глифа; это же — период общего таймера пульса. */
export const GLYPH_SECONDS = 0.4;
/** Секунд на полный вдох (тускло → ярко → тускло) цвета. */
export const PULSE_SECONDS = 3.2;
/** Статичный глиф при выключенной анимации. */
const STATIC_GLYPH = "⏺";
/** Цвет, который можно смешивать. */
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** Монотонное время в секундах. */
const monotonic = () => performance.now() / 1000;

/** Планировщик тиков по умолчанию: интервал `GLYPH_SECONDS`. */
function everyGlyph(tick: () => void): () => void {
  const id = setInterval(tick, GLYPH_SECONDS * 1000);
  return () => clearInterval(id);
}

interface PulseState {
  enabled: boolean;
  /** Время последнего тика, секунды. */
  now: number;
  /** Источник времени (для отсчёта момента монтирования глифа). */
  clock: () => number;
}

const PulseContext = createContext<PulseState>({ enabled: false, now: 0, clock: monotonic });

/**
 * Общий таймер пульса. `now` и `schedule` подменяются в тестах (время и тики без реального
 * ожидания); по умолчанию — `performance.now()` и `setInterval(GLYPH_SECONDS)`.
 */
export function PulseProvider(props: {
  enabled: boolean;
  children: ReactNode;
  now?: () => number;
  schedule?: (tick: () => void) => () => void;
}): ReactNode {
  const { enabled, children } = props;
  const clock = props.now ?? monotonic;
  const schedule = props.schedule ?? everyGlyph;
  // источник времени и планировщик — в ref: новые функции на каждом рендере не должны
  // перезапускать таймер (он один на приложение)
  const clockRef = useRef(clock);
  clockRef.current = clock;
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;
  const [now, setNow] = useState(clock);
  useEffect(() => {
    if (!enabled) return;
    setNow(clockRef.current());
    return scheduleRef.current(() => setNow(clockRef.current()));
  }, [enabled]);
  return <PulseContext.Provider value={{ enabled, now, clock }}>{children}</PulseContext.Provider>;
}

/**
 * Строка «глиф + подпись» курсивом: «Luna думает» и бегущий инструмент. `glyph` заменяет
 * статичный глиф при выключенной анимации.
 */
export function PulseGlyph(props: { label: string; glyph?: string }): ReactNode {
  const { enabled, now, clock } = useContext(PulseContext);
  const theme = useTheme();
  const mountedAt = useRef<number | null>(null);
  if (mountedAt.current === null) mountedAt.current = clock();
  if (!enabled) {
    return (
      <text fg={theme.color.primary} attributes={TextAttributes.ITALIC}>
        {`${props.glyph ?? STATIC_GLYPH} ${props.label}`}
      </text>
    );
  }
  const elapsed = Math.max(0, now - mountedAt.current);
  const glyph = GLYPHS[Math.floor(elapsed / GLYPH_SECONDS) % GLYPHS.length];
  const { primary, accent } = theme.spec.tokens;
  // смешивать можно только два `#rrggbb` (Python `_color`); иначе — статичный `primary`:
  // `breath` вернул бы `accent`, а Python оставляет `primary`
  const color =
    HEX_RE.test(primary) && HEX_RE.test(accent)
      ? toRgba(breath(elapsed, PULSE_SECONDS, primary, accent), "fg")
      : theme.color.primary;
  return (
    <text fg={color} attributes={TextAttributes.ITALIC}>
      {`${glyph} ${props.label}`}
    </text>
  );
}
