/**
 * Строка статуса TUI (перенос `PY/tests/test_tui_status_bar.py` и статус-частей
 * `PY/tests/test_tui_commands.py`): `formatStatusLine` дословно повторяет Python.
 */
import { describe, expect, test } from "bun:test";
import { formatStatusLine } from "../src/tui/status-bar.tsx";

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
