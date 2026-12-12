import { expect, test } from "bun:test";
import { ExtensionChange, ExtensionList } from "../src/index.ts";

test("подключение принимает одну команду без дополнительных полей", () => {
  const input: ExtensionChange = {
    action: "connect",
    scope: "project",
    name: "docs",
    mode: "command",
    value: " docs --local ",
  };
  expect(ExtensionChange.parse(input)).toEqual({ ...input, value: "docs --local" });
  for (const patch of [
    { value: "one\ntwo" },
    { value: "\0" },
    { value: " " },
    { env: { SECRET: "value" } },
    { mode: "shell" },
    { scope: "global" },
  ]) {
    expect(ExtensionChange.safeParse({ ...input, ...patch }).success).toBe(false);
  }
});
test("статус сервера не может содержать исходный текст ошибки", () => {
  const item = {
    kind: "mcp",
    scope: "user",
    name: "docs",
    enabled: true,
    shadowed: false,
    status: "failed at private URL",
  };
  expect(ExtensionList.safeParse({ offline: false, items: [item] }).success).toBe(false);
});
