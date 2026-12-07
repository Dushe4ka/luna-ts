/**
 * Тема TUI: токены → цвета OpenTUI (R1), `SyntaxStyle` по теме (R2), общий таймер пульса
 * (`PulseProvider`/`PulseGlyph`) и блок «фон + полоса слева» (`StripeBlock`).
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapturedSpan, SyntaxStyle } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { act, type ReactNode, useContext, useState } from "react";
import { StripeBlock } from "../src/tui/blocks.tsx";
import { breath } from "../src/tui/motion.ts";
import { GLYPH_SECONDS, PulseGlyph, PulseProvider } from "../src/tui/pulse.tsx";
import {
  buildTuiTheme,
  SyntaxStyleContext,
  SyntaxStyleProvider,
  ThemeContext,
  type TuiTheme,
  toRgba,
  useSyntaxStyle,
} from "../src/tui/theme.ts";
import { loadThemes, type ThemeSpec, TOKENS } from "../src/ui/themes/index.ts";

const home = mkdtempSync(join(tmpdir(), "luna-tui-theme-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** Встроенные темы без пользовательских (пустой каталог конфигурации). */
const THEMES: ThemeSpec[] = loadThemes({ HOME: home, XDG_CONFIG_HOME: join(home, "cfg") }).themes;

function themeById(id: string): ThemeSpec {
  const spec = THEMES.find((t) => t.id === id);
  if (spec === undefined) throw new Error(`нет темы ${id}`);
  return spec;
}

/** Все клетки кадра по строкам: символ, fg и bg каждой ячейки (span делится посимвольно). */
function cells(spans: { lines: { spans: CapturedSpan[] }[] }) {
  return spans.lines.map((line) =>
    line.spans.flatMap((span) => [...span.text].map((ch) => ({ ch, fg: span.fg, bg: span.bg }))),
  );
}

/** Рендерит узел с темой, отдаёт рендерер-обвязку; уничтожение — на вызывающем. */
async function renderThemed(theme: TuiTheme, node: ReactNode, width = 30, height = 6) {
  return testRender(<ThemeContext.Provider value={theme}>{node}</ThemeContext.Provider>, {
    width,
    height,
  });
}

describe("toRgba", () => {
  test("#rrggbb — truecolor", () => {
    const c = toRgba("#ff0000", "fg");
    expect(c.intent).toBe("rgb");
    expect(c.toInts()).toEqual([255, 0, 0, 255]);
  });

  test("ansi_* всех встроенных тем — индексные цвета, bright_* +8", () => {
    const base: Record<string, number> = {
      black: 0,
      red: 1,
      green: 2,
      yellow: 3,
      blue: 4,
      magenta: 5,
      cyan: 6,
      white: 7,
    };
    const seen = new Set<string>();
    for (const spec of THEMES) {
      for (const value of Object.values(spec.tokens)) {
        if (value.startsWith("ansi_")) seen.add(value);
      }
    }
    expect(seen.size).toBeGreaterThan(5);
    for (const value of seen) {
      const name = value.slice("ansi_".length);
      const bright = name.startsWith("bright_");
      const index = (base[bright ? name.slice("bright_".length) : name] ?? -100) + (bright ? 8 : 0);
      for (const role of ["fg", "bg"] as const) {
        const c = toRgba(value, role);
        expect(c.intent).toBe("indexed");
        expect(c.slot).toBe(index);
      }
    }
  });

  test("default — цвет терминала по умолчанию в обеих ролях", () => {
    const fg = toRgba("default", "fg");
    const bg = toRgba("default", "bg");
    expect(fg.intent).toBe("default");
    expect(bg.intent).toBe("default");
    // по умолчанию fg светлый, bg тёмный (запасные RGB OpenTUI) — роли различаются
    expect(fg.equals(bg)).toBe(false);
  });

  test("неизвестное значение — ошибка", () => {
    expect(() => toRgba("ansi_orange", "fg")).toThrow();
    expect(() => toRgba("red", "fg")).toThrow();
  });
});

describe("buildTuiTheme", () => {
  test("каждая встроенная тема собирается, все токены на месте", () => {
    expect(THEMES.map((t) => t.id)).toEqual([
      "moonlight",
      "daymoon",
      "moonlight-cb",
      "daymoon-cb",
      "ansi-dark",
      "ansi-light",
    ]);
    for (const spec of THEMES) {
      const theme = buildTuiTheme(spec);
      expect(theme.spec).toBe(spec);
      for (const token of TOKENS) expect(theme.color[token]).toBeDefined();
    }
  });

  test("мемоизирован по спецификации", () => {
    const spec = themeById("moonlight");
    expect(buildTuiTheme(spec)).toBe(buildTuiTheme(spec));
    expect(buildTuiTheme({ ...spec })).not.toBe(buildTuiTheme(spec));
  });

  test("ansi-dark: фоны — default, тексты — индексы", () => {
    const theme = buildTuiTheme(themeById("ansi-dark"));
    for (const token of ["bg", "panel", "element", "add_bg", "del_bg"] as const) {
      expect(theme.color[token].intent).toBe("default");
    }
    expect(theme.color.primary.intent).toBe("indexed");
    expect(theme.color.primary.slot).toBe(12);
    expect(theme.color.text.intent).toBe("default");
  });
});

/** Ручка теста: компонент кладёт сюда сеттер темы. */
interface ThemeHandle {
  set: ((theme: TuiTheme) => void) | null;
}

/** Показывает, есть ли `SyntaxStyle`, и записывает каждый полученный стиль. */
function StyleProbe({ seen }: { seen: SyntaxStyle[] }) {
  const style = useSyntaxStyle();
  if (style !== null && !seen.includes(style)) seen.push(style);
  return <text>{style === null ? "нет" : "стиль"}</text>;
}

/** Провайдер темы, которую тест меняет через `handle.set`. */
function Switchable({
  initial,
  handle,
  children,
}: {
  initial: TuiTheme;
  handle: ThemeHandle;
  children: ReactNode;
}) {
  const [theme, setTheme] = useState(initial);
  handle.set = setTheme;
  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>;
}

/** Записывает стиль из `SyntaxStyleContext` на каждом рендере. */
function ContextProbe({ got }: { got: (SyntaxStyle | null)[] }) {
  got.push(useContext(SyntaxStyleContext));
  return <text>x</text>;
}

describe("useSyntaxStyle", () => {
  test("стиль создаётся при живом рендерере, старый освобождается при смене темы", async () => {
    const seen: SyntaxStyle[] = [];
    const handle: ThemeHandle = { set: null };
    const setup = await testRender(
      <Switchable initial={buildTuiTheme(themeById("moonlight"))} handle={handle}>
        <StyleProbe seen={seen} />
      </Switchable>,
      { width: 20, height: 2 },
    );
    try {
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("стиль");
      expect(seen).toHaveLength(1);
      const first = seen[0] as SyntaxStyle;
      expect(first.getStyle("default")).toBeDefined();
      // сколько стилей уже отрисовано к моменту освобождения старого
      let renderedAtDestroy = -1;
      const destroy = spyOn(first, "destroy").mockImplementation(() => {
        renderedAtDestroy = seen.length;
      });
      act(() => handle.set?.(buildTuiTheme(themeById("daymoon"))));
      await setup.renderOnce();
      expect(destroy).toHaveBeenCalledTimes(1);
      // старый освобождён только после того, как новый попал в дерево
      expect(renderedAtDestroy).toBe(2);
      expect(seen).toHaveLength(2);
      expect(setup.captureCharFrame()).toContain("стиль");
      const second = seen[1] as SyntaxStyle;
      const destroySecond = spyOn(second, "destroy");
      act(() => setup.renderer.destroy());
      // при размонтировании освобождается и текущий стиль
      expect(destroySecond).toHaveBeenCalledTimes(1);
    } finally {
      if (!setup.renderer.isDestroyed) act(() => setup.renderer.destroy());
    }
  });

  test("та же тема (мемоизированный TuiTheme) не пересоздаёт стиль", async () => {
    const seen: SyntaxStyle[] = [];
    const handle: ThemeHandle = { set: null };
    const setup = await testRender(
      <Switchable initial={buildTuiTheme(themeById("moonlight"))} handle={handle}>
        <StyleProbe seen={seen} />
      </Switchable>,
      { width: 20, height: 2 },
    );
    try {
      await setup.renderOnce();
      act(() => handle.set?.(buildTuiTheme(themeById("moonlight"))));
      await setup.renderOnce();
      expect(seen).toHaveLength(1);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("SyntaxStyleProvider: один стиль на всех потребителей", async () => {
    const got: (SyntaxStyle | null)[] = [];
    const setup = await renderThemed(
      buildTuiTheme(themeById("moonlight")),
      <SyntaxStyleProvider>
        <ContextProbe got={got} />
        <ContextProbe got={got} />
      </SyntaxStyleProvider>,
    );
    try {
      await setup.renderOnce();
      const last = got.slice(-2);
      expect(last[0]).not.toBeNull();
      expect(last[0]).toBe(last[1] as SyntaxStyle);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });
});

interface GlyphsHandle {
  set(n: number): void;
}

/** `n` глифов пульса; число меняет тест через `handle.set`. */
function Glyphs(props: { handle: GlyphsHandle }): ReactNode {
  const [n, setN] = useState(0);
  props.handle.set = setN;
  return (
    <box flexDirection="column">
      {Array.from({ length: n }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: глифы одинаковы
        <PulseGlyph key={i} label={`глиф ${i}`} />
      ))}
    </box>
  );
}

/** Ручной планировщик тиков пульса: тест сам «двигает» время. */
function manualClock() {
  const clock = {
    now: 0,
    tick: null as (() => void) | null,
    scheduled: 0,
    schedule(cb: () => void) {
      clock.scheduled += 1;
      clock.tick = cb;
      return () => {
        clock.tick = null;
      };
    },
  };
  return clock;
}

/** Первая ячейка-глиф кадра (строка 0, колонка 0). */
function glyphCell(spans: { lines: { spans: CapturedSpan[] }[] }) {
  const first = cells(spans)[0]?.[0];
  if (first === undefined) throw new Error("пустой кадр");
  return first;
}

describe("PulseGlyph", () => {
  test("enabled=false: статичный ⏺, таймера нет, кадр не меняется", async () => {
    const clock = manualClock();
    const setup = await renderThemed(
      buildTuiTheme(themeById("moonlight")),
      <PulseProvider enabled={false} now={() => clock.now} schedule={clock.schedule}>
        <PulseGlyph label="Luna думает" />
      </PulseProvider>,
    );
    try {
      await setup.renderOnce();
      const before = setup.captureCharFrame();
      expect(before.split("\n")[0]?.trimEnd()).toBe("⏺ Luna думает");
      clock.now = 1.3;
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toBe(before);
      expect(clock.scheduled).toBe(0);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("enabled=true: глиф мерцает и цвет дышит по общему тику", async () => {
    const clock = manualClock();
    const theme = buildTuiTheme(themeById("moonlight"));
    const setup = await renderThemed(
      theme,
      <PulseProvider enabled now={() => clock.now} schedule={clock.schedule}>
        <PulseGlyph label="Luna думает" />
        <PulseGlyph label="read_file" />
      </PulseProvider>,
    );
    try {
      await setup.renderOnce();
      expect(clock.scheduled).toBe(1);
      const start = glyphCell(setup.captureSpans());
      expect(start.ch).toBe("✳");
      expect(setup.captureCharFrame()).toContain("Luna думает");
      const { primary, accent } = theme.spec.tokens;
      expect(start.fg.equals(toRgba(breath(0, 3.2, primary, accent), "fg"))).toBe(true);

      clock.now = GLYPH_SECONDS;
      act(() => clock.tick?.());
      await setup.renderOnce();
      const next = glyphCell(setup.captureSpans());
      expect(next.ch).toBe("✦");
      expect(next.fg.equals(start.fg)).toBe(false);
      expect(next.fg.equals(toRgba(breath(GLYPH_SECONDS, 3.2, primary, accent), "fg"))).toBe(true);
      // один таймер на все глифы
      expect(clock.scheduled).toBe(1);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("A7: таймер идёт, только пока смонтирован хотя бы один глиф", async () => {
    const clock = manualClock();
    const show: GlyphsHandle = { set: () => {} };
    const setup = await renderThemed(
      buildTuiTheme(themeById("moonlight")),
      <PulseProvider enabled now={() => clock.now} schedule={clock.schedule}>
        <Glyphs handle={show} />
      </PulseProvider>,
    );
    try {
      await setup.renderOnce();
      // без глифов таймера нет
      expect(clock.scheduled).toBe(0);
      expect(clock.tick).toBeNull();
      act(() => show.set(2));
      await setup.renderOnce();
      expect(clock.scheduled).toBe(1);
      expect(clock.tick).not.toBeNull();
      // один глиф из двух ушёл — таймер тот же
      act(() => show.set(1));
      await setup.renderOnce();
      expect(clock.scheduled).toBe(1);
      expect(clock.tick).not.toBeNull();
      // последний ушёл — таймер снят; новый глиф заводит его снова
      act(() => show.set(0));
      await setup.renderOnce();
      expect(clock.tick).toBeNull();
      act(() => show.set(1));
      await setup.renderOnce();
      expect(clock.scheduled).toBe(2);
      expect(clock.tick).not.toBeNull();
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("A7: без анимации глифы таймер не заводят", async () => {
    const clock = manualClock();
    const setup = await renderThemed(
      buildTuiTheme(themeById("moonlight")),
      <PulseProvider enabled={false} now={() => clock.now} schedule={clock.schedule}>
        <PulseGlyph label="думает" />
        <PulseGlyph label="read_file" />
      </PulseProvider>,
    );
    try {
      await setup.renderOnce();
      expect(clock.scheduled).toBe(0);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("ANSI-тема: цвет глифа — статичный primary", async () => {
    const clock = manualClock();
    const theme = buildTuiTheme(themeById("ansi-dark"));
    const setup = await renderThemed(
      theme,
      <PulseProvider enabled now={() => clock.now} schedule={clock.schedule}>
        <PulseGlyph label="думает" />
      </PulseProvider>,
    );
    try {
      await setup.renderOnce();
      clock.now = 0.9;
      act(() => clock.tick?.());
      await setup.renderOnce();
      const cell = glyphCell(setup.captureSpans());
      expect(cell.fg.intent).toBe("indexed");
      expect(cell.fg.slot).toBe(12);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });
  test("не-ANSI тема с ansi_* primary: не смешивается, статичный primary", async () => {
    const clock = manualClock();
    const base = themeById("moonlight");
    // пользовательская тема в обход валидации `loadThemes`: `ansi: false`, но primary — ANSI
    const spec: ThemeSpec = {
      ...base,
      id: "mixed",
      ansi: false,
      tokens: { ...base.tokens, primary: "ansi_blue" },
    };
    const theme = buildTuiTheme(spec);
    const setup = await renderThemed(
      theme,
      <PulseProvider enabled now={() => clock.now} schedule={clock.schedule}>
        <PulseGlyph label="думает" />
      </PulseProvider>,
    );
    try {
      await setup.renderOnce();
      clock.now = 0.9;
      act(() => clock.tick?.());
      await setup.renderOnce();
      const cell = glyphCell(setup.captureSpans());
      expect(cell.fg.intent).toBe("indexed");
      expect(cell.fg.slot).toBe(4);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });
});

/** Проверка блока: полоса `▌` слева на каждой строке и фон содержимого. */
async function stripeRows(theme: TuiTheme, stripe: "primary" | "warn") {
  const setup = await renderThemed(
    theme,
    <box flexDirection="column">
      <StripeBlock stripe={stripe}>
        <text>первая строка</text>
        <text>вторая</text>
      </StripeBlock>
    </box>,
    30,
    5,
  );
  try {
    await setup.renderOnce();
    const rows = cells(setup.captureSpans());
    const frame = setup.captureCharFrame().split("\n");
    return { rows: rows.slice(0, 2), frame };
  } finally {
    act(() => setup.renderer.destroy());
  }
}

/** Ячейка, или ошибка теста. */
function at<T>(row: T[] | undefined, col: number): T {
  const cell = row?.[col];
  if (cell === undefined) throw new Error(`нет ячейки ${col}`);
  return cell;
}

describe("StripeBlock", () => {
  test("полоса слева на каждой строке, фон блока — panel", async () => {
    const theme = buildTuiTheme(themeById("moonlight"));
    const { rows, frame } = await stripeRows(theme, "primary");
    expect(frame[0]).toContain("первая строка");
    expect(frame[1]).toContain("вторая");
    // блок только по высоте содержимого: строки рамки сверху/снизу нет
    expect(frame[2]?.trim()).toBe("");
    for (const row of rows) {
      const bar = at(row, 0);
      expect(bar.ch).toBe("▌");
      expect(bar.fg.equals(theme.color.primary)).toBe(true);
      expect(bar.bg.equals(theme.color.panel)).toBe(true);
      // содержимое и хвост строки — на фоне panel
      expect(at(row, 2).bg.equals(theme.color.panel)).toBe(true);
      expect(at(row, 29).bg.equals(theme.color.panel)).toBe(true);
    }
  });

  test("ansi-dark: кадр рендерится, полоса — индексный цвет, фон — default", async () => {
    const theme = buildTuiTheme(themeById("ansi-dark"));
    const { rows, frame } = await stripeRows(theme, "warn");
    expect(frame[0]).toContain("первая строка");
    for (const row of rows) {
      const bar = at(row, 0);
      expect(bar.ch).toBe("▌");
      expect(bar.fg.intent).toBe("indexed");
      expect(bar.fg.slot).toBe(3);
      expect(at(row, 2).bg.intent).toBe("default");
    }
  });

  test("paddingY=1: полоса покрывает и строки отступа", async () => {
    const theme = buildTuiTheme(themeById("moonlight"));
    const setup = await renderThemed(
      theme,
      <box flexDirection="column">
        <StripeBlock stripe="warn" background="element" paddingY={1}>
          <text>модалка</text>
        </StripeBlock>
      </box>,
      20,
      5,
    );
    try {
      await setup.renderOnce();
      const rows = cells(setup.captureSpans());
      const frame = setup.captureCharFrame().split("\n");
      expect(frame[1]).toContain("модалка");
      expect(frame[3]?.trim()).toBe("");
      for (const row of rows.slice(0, 3)) {
        const bar = at(row, 0);
        expect(bar.ch).toBe("▌");
        expect(bar.fg.equals(theme.color.warn)).toBe(true);
        expect(at(row, 5).bg.equals(theme.color.element)).toBe(true);
      }
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("background переопределяет фон (текущая сессия — element)", async () => {
    const theme = buildTuiTheme(themeById("moonlight"));
    const setup = await renderThemed(
      theme,
      <StripeBlock stripe="primary" background="element">
        <text>сессия</text>
      </StripeBlock>,
      20,
      2,
    );
    try {
      await setup.renderOnce();
      const row = cells(setup.captureSpans())[0];
      expect(at(row, 3).bg.equals(theme.color.element)).toBe(true);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });
});
