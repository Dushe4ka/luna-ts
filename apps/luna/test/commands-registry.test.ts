/**
 * Каркас slash-команд: реестр, диспетчер, `CommandResult` (порт `PY/tests/test_command_registry.py`;
 * тесты встроенных команд — в задачах 2 и 3 фазы 4b).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, PinnedFiles } from "@luna/core";
import { parseCommandResult } from "@luna/protocol";
import {
  type CommandEnv,
  type CommandResult,
  commandKind,
  commandResult,
  dispatch,
  helpEntries,
  listCommands,
  needsAgent,
  REGISTRY,
  register,
  toJson,
  type UserCommand,
} from "../src/commands/index.ts";
import type { LunaConfig } from "../src/config/config.ts";

/** Python `FakeEnv`: только то, что нужно каркасу. */
function fakeEnv(fields: { workdir?: string; userCommands?: Map<string, UserCommand> } = {}) {
  let plan: boolean | null = false;
  const env = {
    workdir: fields.workdir ?? ".",
    userCommands: fields.userCommands ?? new Map(),
    pinned: new PinnedFiles(),
    session: null,
    state: null,
    bundle: null,
    manager: null,
    canRebuild: true,
    config: () => ({}) as LunaConfig,
    agent: () => ({}) as Agent,
    liveTasks: () => false,
    getPlan: () => plan,
    setPlan: (on: boolean) => {
      plan = on;
    },
    getAccess: () => null,
    setAccess: () => {},
    rebuild: async () => {},
    switchModel: async () => {},
    switchProvider: async () => {},
    switch: async () => {},
  };
  return env as unknown as CommandEnv;
}

const added: string[] = [];
/** Тестовая команда; убирается после теста (реестр общий для процесса). */
function testCommand(
  name: string,
  ...rest: Parameters<typeof register> extends [string, ...infer R] ? R : never
) {
  added.push(name);
  register(name, ...rest);
}
afterEach(() => {
  for (const name of added.splice(0)) REGISTRY.delete(name);
});

const userCmd = (name: string, description: string, body: string): UserCommand => ({
  name,
  description,
  body,
});

describe("ported from test_command_registry.py", () => {
  test("test_user_command_expands_to_a_prompt", async () => {
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "команды-")));
    try {
      const userCommands = new Map([["greet", userCmd("greet", "say hi", "hi $ARGUMENTS")]]);
      const env = fakeEnv({ workdir: tmp, userCommands });
      expect(await dispatch(env, "/greet world")).toEqual(commandResult({ prompt: "hi world" }));
      expect(listCommands(userCommands)).toContainEqual({
        name: "/greet",
        help: "say hi",
        kind: "prompt",
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("test_unknown_command_is_an_error_notice", async () => {
    expect((await dispatch(fakeEnv(), "/nope")).notices).toEqual([
      { level: "error", text: "неизвестная команда /nope — /help" },
    ]);
  });

  test("test_result_serialises_for_the_api", () => {
    const result = commandResult({
      text: "x",
      notices: [{ level: "info", text: "y" }],
      choice: { title: "T", options: [["a", "A"]], resubmit: "/model {value}" },
    });
    const wire = toJson(result);
    expect(wire).toEqual({
      text: "x",
      notices: [{ level: "info", text: "y" }],
      choice: { title: "T", options: [["a", "A"]], resubmit: "/model {value}" },
      confirm: null,
      prompt: null,
      effects: {},
    });
    // ответ проходит схему протокола, которой его проверяет клиент
    expect(parseCommandResult(JSON.parse(JSON.stringify(wire)))).toEqual(wire);
  });

  test("test_help_is_built_from_the_registry", () => {
    expect(helpEntries()).toEqual(new Map([...REGISTRY.values()].map((c) => [c.name, c.help])));
  });

  test("test_exit_is_listed_but_its_quit_alias_is_not", () => {
    const listed = new Map(listCommands(new Map()).map((c) => [c.name, c]));
    expect(listed.get("/exit")?.kind).toBe("ui");
    expect(listed.get("/exit")?.help).toContain("/quit");
    expect(listed.has("/quit")).toBe(false);
  });
});

describe("registry and dispatch", () => {
  test("sync and async handlers; the argument is stripped", async () => {
    testCommand("/t-sync", "sync", "read", (_env, arg) => commandResult({ text: `<${arg}>` }));
    testCommand("/t-async", "async", "mutate", async (_env, arg) => commandResult({ text: arg }));
    expect((await dispatch(fakeEnv(), "  /t-sync   a b  ")).text).toBe("<a b>");
    expect((await dispatch(fakeEnv(), "/t-async x")).text).toBe("x");
    expect((await dispatch(fakeEnv(), "/t-sync")).text).toBe("<>");
  });

  test("a handler that throws becomes an error notice", async () => {
    testCommand("/t-boom", "boom", "mutate", () => {
      throw new Error("bad toml");
    });
    testCommand("/t-reject", "reject", "mutate", async () => {
      throw new Error("later");
    });
    const boom: CommandResult = await dispatch(fakeEnv(), "/t-boom");
    expect(boom.notices).toEqual([{ level: "error", text: "/t-boom failed: bad toml" }]);
    expect((await dispatch(fakeEnv(), "/t-reject")).notices).toEqual([
      { level: "error", text: "/t-reject failed: later" },
    ]);
  });

  test("a ui command is not run here: it is unknown to dispatch", async () => {
    expect((await dispatch(fakeEnv(), "/help")).notices).toEqual([
      { level: "error", text: "неизвестная команда /help — /help" },
    ]);
  });

  test("kinds: registered, user commands are prompts, unknown is mutate", () => {
    testCommand("/t-read", "r", "read", () => commandResult());
    const user = new Map([["ship", userCmd("ship", "", "x")]]);
    expect(commandKind("/t-read", user)).toBe("read");
    expect(commandKind("/help", user)).toBe("ui");
    expect(commandKind("/ship", user)).toBe("prompt");
    expect(commandKind("/nope", user)).toBe("mutate");
  });

  test("needsAgent marks handlers that read the agent", () => {
    testCommand("/t-agent", "a", "read", () => commandResult(), { agent: true });
    expect(needsAgent("/t-agent")).toBe(true);
    expect(needsAgent("/help")).toBe(false);
    expect(needsAgent("/nope")).toBe(false);
  });

  test("a built-in shadows a user command of the same name", async () => {
    testCommand("/t-dup", "builtin", "read", () => commandResult({ text: "builtin" }));
    const user = new Map([
      ["t-dup", userCmd("t-dup", "user", "user")],
      ["help", userCmd("help", "user help", "x")],
      ["b", userCmd("b", "bee", "b")],
      ["a", userCmd("a", "ay", "a")],
    ]);
    const listed = listCommands(user);
    expect(listed.filter((c) => c.name === "/t-dup")).toEqual([
      { name: "/t-dup", help: "builtin", kind: "read" },
    ]);
    expect(listed.filter((c) => c.name === "/help")).toHaveLength(1);
    // пользовательские — в конце, по имени
    expect(listed.slice(-2).map((c) => c.name)).toEqual(["/a", "/b"]);
    expect((await dispatch(fakeEnv({ userCommands: user }), "/t-dup")).text).toBe("builtin");
    // ui-команда перекрывает пользовательскую и здесь не выполняется (как Python)
    expect((await dispatch(fakeEnv({ userCommands: user }), "/help")).prompt).toBeNull();
  });

  test("built-ins are listed in Python's order whatever the registration order", () => {
    testCommand("/t-late", "late", "read", () => commandResult());
    const names = listCommands(new Map()).map((c) => c.name);
    const ui = ["/help", "/sessions", "/resume", "/background", "/new", "/clear", "/exit"];
    expect(names.filter((n) => ui.includes(n))).toEqual(ui);
    // команда не из списка Python — в конце
    expect(names.at(-1)).toBe("/t-late");
  });
});
