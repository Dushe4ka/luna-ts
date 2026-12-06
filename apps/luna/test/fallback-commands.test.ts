/**
 * Запасной список slash-команд `@luna/react` (`FALLBACK_COMMANDS`) не расходится с реестром
 * приложения. `/theme` — команда клиента TUI: её регистрирует фаза 5b вместе с выбором темы,
 * поэтому до тех пор в TS-реестре её нет.
 */
import { describe, expect, test } from "bun:test";
import { FALLBACK_COMMANDS } from "@luna/react";
import { builtins } from "../src/commands/index.ts";

/** Команды, которые TS-реестр зарегистрирует позже (фаза 5b). */
const LATER = new Set(["/theme"]);

describe("FALLBACK_COMMANDS и реестр команд", () => {
  test("имена без /theme совпадают с реестром, в том же порядке", () => {
    const fallback = FALLBACK_COMMANDS.map((c) => c.name).filter((n) => !LATER.has(n));
    expect(fallback).toEqual(builtins().map((c) => c.name));
  });

  test("описания совпадают с реестром дословно", () => {
    const registry = new Map(builtins().map((c) => [c.name, c.help]));
    for (const command of FALLBACK_COMMANDS) {
      if (LATER.has(command.name)) continue;
      expect([command.name, registry.get(command.name)]).toEqual([command.name, command.help]);
    }
  });
});
