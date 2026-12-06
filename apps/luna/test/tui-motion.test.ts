/**
 * «Дыхание» цвета и выключатель анимации (перенос `PY/tests/test_motion.py`).
 */
import { describe, expect, test } from "bun:test";
import { breath, motionEnabled } from "../src/tui/motion.ts";

describe("breath", () => {
  test("начало периода — середина, period/4 — гребень high", () => {
    expect(["#7f7f7f", "#808080"]).toContain(breath(0, 4, "#000000", "#ffffff"));
    expect(breath(1, 4, "#000000", "#ffffff")).toBe("#ffffff");
  });

  test("floor держит минимальную яркость во впадине", () => {
    expect(["#7f7f7f", "#808080"]).toContain(breath(3, 4, "#000000", "#ffffff", { floor: 0.5 }));
  });

  test("без floor впадина — ровно low", () => {
    expect(breath(3, 4, "#000000", "#ffffff")).toBe("#000000");
  });

  test("ANSI-цвета не смешиваются — возвращается high", () => {
    expect(breath(0.3, 4, "ansi_blue", "ansi_bright_blue")).toBe("ansi_bright_blue");
    expect(breath(0.3, 4, "#000000", "default")).toBe("default");
  });
});

describe("motionEnabled", () => {
  test("по умолчанию включена", () => {
    expect(motionEnabled({}, true)).toBe(true);
  });

  test("три выключателя: настройка, TEXTUAL_ANIMATIONS=none, NO_MOTION", () => {
    expect(motionEnabled({}, false)).toBe(false);
    expect(motionEnabled({ TEXTUAL_ANIMATIONS: " None " }, true)).toBe(false);
    expect(motionEnabled({ NO_MOTION: "1" }, true)).toBe(false);
  });

  test("пустой NO_MOTION и другие уровни TEXTUAL_ANIMATIONS не выключают", () => {
    expect(motionEnabled({ NO_MOTION: "" }, true)).toBe(true);
    expect(motionEnabled({ TEXTUAL_ANIMATIONS: "full" }, true)).toBe(true);
  });
});
