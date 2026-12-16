import { describe, expect, test } from "bun:test";
import { FALLBACK_COMMANDS, filterCommands } from "../src/index.ts";

describe("команды (перенос luna/tui/commands.py)", () => {
  test("автодополнение по списку сервера: префикс по имени", () => {
    const cmds = [
      { name: "/ship", help: "ship it", kind: "prompt" },
      { name: "/model", help: "m", kind: "mutate" },
    ];
    expect(filterCommands("/sh", cmds)).toEqual([{ name: "/ship", help: "ship it" }]);
  });

  test("без списка — FALLBACK_COMMANDS", () => {
    expect(filterCommands("/re")).toEqual([
      { name: "/resume", help: "resume a past session" },
      { name: "/review", help: "ревью текущих изменений Git без правок (/review [фокус])" },
      { name: "/redo", help: "re-apply the last undone turn" },
      { name: "/rewind", help: "undo the last N turns (/rewind 3)" },
      { name: "/reload", help: "rebuild the agent with the current config" },
    ]);
    expect(filterCommands("/").length).toBe(FALLBACK_COMMANDS.length);
    expect(filterCommands("/нет")).toEqual([]);
  });

  test("FALLBACK_COMMANDS — HELP Python по порядку, без повторов", () => {
    const names = FALLBACK_COMMANDS.map((c) => c.name);
    expect(names[0]).toBe("/help");
    expect(names.at(-1)).toBe("/exit");
    expect(names).toHaveLength(38);
    expect(new Set(names).size).toBe(names.length);
    for (const extra of [
      "/background",
      "/btw",
      "/steer",
      "/rewind",
      "/export",
      "/fork",
      "/access",
    ]) {
      expect(names).toContain(extra);
    }
    expect(FALLBACK_COMMANDS.find((c) => c.name === "/theme")).toEqual({
      name: "/theme",
      help: "pick the color theme, or /theme <id|auto> to switch directly",
      kind: "mutate",
    });
    expect(FALLBACK_COMMANDS.filter((c) => c.kind === "read").map((c) => c.name)).toEqual([
      "/mcp",
      "/skill",
      "/skills",
      "/review",
      "/doctor",
    ]);
    expect(Object.isFrozen(FALLBACK_COMMANDS)).toBe(true);
  });
});
