/**
 * Запасной список slash-команд `@luna/react` (`FALLBACK_COMMANDS`) не расходится с реестром
 * приложения.
 */
import { describe, expect, test } from "bun:test";
import { FALLBACK_COMMANDS } from "@luna/react";
import { builtins } from "../src/commands/index.ts";

describe("FALLBACK_COMMANDS и реестр команд", () => {
  test("имена совпадают с реестром, в том же порядке", () => {
    expect(FALLBACK_COMMANDS.map((c) => c.name)).toEqual(builtins().map((c) => c.name));
  });

  test("описания совпадают с реестром дословно", () => {
    const registry = new Map(builtins().map((c) => [c.name, c.help]));
    for (const command of FALLBACK_COMMANDS) {
      expect([command.name, registry.get(command.name)]).toEqual([command.name, command.help]);
    }
  });
});
