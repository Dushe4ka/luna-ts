/**
 * Строка статуса TUI (перенос `PY/tests/test_tui_status_bar.py` и статус-частей
 * `PY/tests/test_tui_commands.py`): `formatStatusLine` дословно повторяет Python;
 * `fitStatusLine` и `StatusBar` подгоняют строку под ширину без обрезки посреди слова.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import {
  fitStatusLine,
  formatStatusLine,
  StatusBar,
  type StatusLineState,
} from "../src/tui/status-bar.tsx";
import { buildTuiTheme, ThemeContext } from "../src/tui/theme.ts";
import { loadThemes } from "../src/ui/themes/index.ts";

const BASE = {
  model: "",
  provider: "",
  costUsd: 0,
  usageSummary: "",
  contextFile: null,
  planMode: false,
  undoDepth: 0,
  pinned: 0,
};

describe("formatStatusLine", () => {
  test("все поля", () => {
    const line = formatStatusLine({
      ...BASE,
      model: "sonnet-5",
      costUsd: 0.14,
      contextFile: "toolguard.py",
      undoDepth: 3,
    });
    expect(line).toBe("sonnet-5 · $0.14 · @toolguard.py · plan: off · undo: 3");
  });

  test("plan: on", () => {
    expect(formatStatusLine({ ...BASE, model: "sonnet-5", planMode: true })).toContain("plan: on");
  });

  test("провайдер рядом с моделью", () => {
    const line = formatStatusLine({ ...BASE, model: "sonnet-5", provider: "anthropic" });
    expect(line).toBe("sonnet-5 (anthropic) · $0.00 · plan: off");
  });

  test("usage_summary вытесняет голую стоимость", () => {
    const line = formatStatusLine({
      ...BASE,
      model: "sonnet-5",
      provider: "anthropic",
      usageSummary: "ctx ~1.2k/200.0k · turn 100 in / 20 out · session 220",
    });
    expect(line).toContain("ctx ~1.2k/200.0k");
    expect(line).not.toContain("$0.00");
  });

  test("pinned: n только при n > 0", () => {
    const line = formatStatusLine({ ...BASE, model: "m", planMode: true, pinned: 2 });
    expect(line).toContain("plan: on");
    expect(line).toContain("pinned: 2");
    expect(formatStatusLine({ ...BASE, model: "m" })).not.toContain("pinned");
  });

  test("модель по умолчанию называет провайдера", () => {
    const line = formatStatusLine({ ...BASE, provider: "deepseek" });
    expect(line.startsWith("deepseek (модель по умолчанию)")).toBe(true);
  });

  test("без модели и провайдера — только стоимость и plan", () => {
    expect(formatStatusLine(BASE)).toBe("$0.00 · plan: off");
  });

  test("стоимость округляется как Python `:.2f` (половина — к чётному по двоичному значению)", () => {
    // 0.125 точно представимо: Python даёт 0.12, `toFixed` — 0.13
    expect(formatStatusLine({ ...BASE, costUsd: 0.125 })).toBe("$0.12 · plan: off");
    expect(formatStatusLine({ ...BASE, costUsd: 2.675 })).toBe("$2.67 · plan: off");
    expect(formatStatusLine({ ...BASE, costUsd: 1234.5 })).toBe("$1234.50 · plan: off");
  });

  test("порядок: pinned перед undo", () => {
    const line = formatStatusLine({ ...BASE, model: "m", pinned: 1, undoDepth: 2 });
    expect(line).toBe("m · $0.00 · plan: off · pinned: 1 · undo: 2");
  });
});

/** Полная строка: все части, подробный расход — как у сервера после хода. */
const FULL: StatusLineState = {
  ...BASE,
  model: "claude-sonnet-4-5",
  provider: "anthropic",
  usageSummary: "ctx ~1.2k/200.0k · turn 100 in / 20 out · session 220 · $0.01",
  contextFile: "packages/core/src/toolguard.ts",
  planMode: true,
  undoDepth: 3,
  pinned: 2,
};

/** Каждая часть строки — целиком одна из частей полной строки (ничего не обрезано). */
function wholeParts(line: string, full: string): void {
  const all = new Set(full.split(" · "));
  all.add("$0.00");
  for (const part of line.split(" · ")) {
    // части расхода сами разделены ` · ` — проверяются по вхождению в полную строку
    expect(all.has(part) || full.includes(part)).toBe(true);
  }
}

describe("fitStatusLine", () => {
  test("влезает целиком — без изменений", () => {
    const full = formatStatusLine(FULL);
    expect(fitStatusLine(FULL, Bun.stringWidth(full))).toBe(full);
  });

  test("порядок вытеснения: pinned, undo, @file, расход; модель и план остаются", () => {
    const full = formatStatusLine(FULL);
    const seen: string[] = [];
    for (let w = Bun.stringWidth(full); w >= 0; w--) {
      const line = fitStatusLine(FULL, w);
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(w);
      if (seen.at(-1) !== line) seen.push(line);
    }
    const has = (s: string) => seen.findIndex((l) => !l.includes(s));
    // первая строка, где части уже нет: pinned уходит раньше undo, undo — раньше @file, …
    expect(has("pinned: 2")).toBeLessThan(has("undo: 3"));
    expect(has("undo: 3")).toBeLessThan(has("@packages"));
    expect(has("@packages")).toBeLessThan(has("ctx ~1.2k"));
    const bare = seen.findIndex((l) => l.includes("$0.00"));
    expect(has("ctx ~1.2k")).toBe(bare);
    expect(seen.findIndex((l, i) => i > bare && !l.includes("$0.00"))).toBeGreaterThan(bare);
    // подробный расход сначала сжимается до голой стоимости
    expect(seen.some((l) => l === "claude-sonnet-4-5 (anthropic) · $0.00 · plan: on")).toBe(true);
    expect(seen).toContain("claude-sonnet-4-5 (anthropic) · plan: on");
  });

  test("модель не влезает — сокращается с «…», план виден целиком", () => {
    const line = fitStatusLine(FULL, 24);
    expect(line).toEndWith("… · plan: on");
    expect(line).toBe("claude-sonne… · plan: on");
    expect(Bun.stringWidth(line)).toBeLessThanOrEqual(24);
  });

  test("полный доступ важнее длинной модели и остаётся целиком даже без модели", () => {
    for (const state of [FULL, BASE]) {
      for (const width of [13, 24, 28, 34, 58]) {
        const line = fitStatusLine({ ...state, access: "full" }, width);
        expect(line).toContain("Полный доступ");
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
        if (width >= 28) expect(line).toContain("plan:");
      }
    }
  });

  test("совсем узко — только модель с «…»", () => {
    expect(fitStatusLine(FULL, 8)).toBe("claude-…");
    expect(fitStatusLine(FULL, 0)).toBe("");
  });
});

const home = mkdtempSync(join(tmpdir(), "luna-tui-status-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const DARK = buildTuiTheme(
  loadThemes({ HOME: home, XDG_CONFIG_HOME: join(home, "cfg") }).themes.find(
    (t) => t.id === "moonlight",
  ) ?? (undefined as never),
);

/** Строка статуса, отрисованная в `width` колонок. */
async function rendered(state: StatusLineState, width: number): Promise<string> {
  const setup = await testRender(
    <ThemeContext.Provider value={DARK}>
      <box width="100%" height="100%" flexDirection="column">
        <StatusBar {...state} />
      </box>
    </ThemeContext.Provider>,
    { width, height: 2 },
  );
  try {
    // замер ширины (`onSizeChange`) приходит при отрисовке и меняет состояние
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await setup.renderOnce();
      });
    }
    return (setup.captureCharFrame().split("\n")[0] ?? "").trimEnd();
  } finally {
    act(() => setup.renderer.destroy());
  }
}

describe("StatusBar по ширине", () => {
  const NARROW: StatusLineState = {
    ...BASE,
    provider: "anthropic",
    usageSummary: "0k in · 0k out",
    planMode: false,
  };

  for (const width of [60, 80, 100]) {
    test(`${width} колонок: не шире экрана, части целые, модель и план видны`, async () => {
      for (const state of [FULL, NARROW]) {
        const row = await rendered(state, width);
        expect(Bun.stringWidth(row)).toBeLessThanOrEqual(width);
        const text = row.trim();
        wholeParts(text, formatStatusLine(state));
        expect(text).toMatch(/plan: (on|off)$/);
        expect(text.startsWith(state.model || state.provider)).toBe(true);
      }
    });
  }

  test("60 колонок: «plan: o» больше не обрезается (кадр узкого терминала)", async () => {
    const row = await rendered(NARROW, 60);
    expect(row.trim()).toBe("anthropic (модель по умолчанию) · $0.00 · plan: off");
  });

  test("100 колонок: полная строка без потерь, если влезает", async () => {
    const row = await rendered(NARROW, 100);
    expect(row.trim()).toBe(formatStatusLine(NARROW));
  });
});
