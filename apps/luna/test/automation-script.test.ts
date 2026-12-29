import { expect, spyOn, test } from "bun:test";
import { LunaClient } from "@luna/client";
import { AutomationStoreError } from "@luna/core";
import { type AutomationNode, AutomationValue, AutomationVersion } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { executeCode, probeSandbox } from "../src/server/automation/code.ts";
import { runScript, validateScript } from "../src/server/automation/script.ts";
import { ScriptError } from "../src/server/automation/script-parser.ts";
import { reviewOf } from "../src/server/automation/suggestions.ts";
import { cleanup, makeApp, makeEnv, until } from "./support/server.ts";

function step(code: string, language = "javascript"): AutomationNode {
  return { nodeId: "s", type: "script", version: 1, inputs: {}, config: { language, code } };
}

test("JavaScript преобразует заказ, собирает JSON и не меняет вход", () => {
  const node = step(
    [
      "// Цена с доставкой",
      "const order = input.value;",
      "let total = Number(order.price) * order.lines[0].qty + 50;",
      'return {total: total, ok: total >= 150, city: order["город"].trim().toUpperCase(),',
      'items: [order.lines.length, order.lines, null, true, "итого " + String(total)]};',
    ].join("\n"),
  );
  const lines = [{ qty: 3 }];
  const inputs = { value: { price: "40.5", lines, город: "  Орёл " } };
  validateScript(node);
  const result = runScript(node, inputs);
  expect(AutomationValue.parse(result)).toEqual({
    total: 171.5,
    ok: true,
    city: "ОРЁЛ",
    items: [1, lines, null, true, "итого 171.5"],
  });
  expect(runScript(step("input.value.lines"), inputs)).not.toBe(lines);
  expect(runScript(step("return input.a + input.b"), { a: 2, b: 3 })).toBe(5);
});

test("Python читает словари, считает символы и возвращает последнее выражение", () => {
  const node = step(
    [
      "name = inputs['name'].strip().lower() # имя",
      'amount = float(input["prices"][0]) * int("2")',
      'return {"имя": name, "размер": len(name), "цена": str(amount), "данные": [None, False, amount == 5]}',
    ].join("\r\n"),
    "python",
  );
  validateScript(node);
  expect(runScript(node, { name: " ЛУНА🌙 ", prices: ["2.5"] })).toEqual({
    имя: "луна🌙",
    размер: 5,
    цена: "5",
    данные: [null, false, true],
  });
  expect(runScript(step("input['a'] + input['b']", "python"), { a: 2, b: 3 })).toBe(5);
  expect(runScript(step("-(7 + 1) / 2 - 1", "python"), {})).toBe(-5);
});

test("редактор и запуск отклоняют неподдерживаемые команды целиком", () => {
  for (const node of [
    step(""),
    step("return"),
    step("return 1", "ruby"),
    step("return 1; return 2"),
    step("while (true) {}"),
    step("import os", "python"),
    step("print(1)", "python"),
    step("return process.env"),
    step("return fetch('x')"),
    step("return input.constructor"),
    step("return input['__class__']", "python"),
    step("input['__proto__']"),
    step("input.value = 3"),
    step("input.value.trim(1)"),
    step("input[input.x]"),
    step("const x = x; return x"),
    step("return [1, 2"),
    step("return {x: 1, x: 2}"),
    step("return input.value", "python"),
    step("len(input)"),
    step("return 1e999"),
    step("return 2 // 1", "python"),
    step("input.x.upper()"),
    step("return 'bad"),
    { ...step("return 1"), type: "code" },
  ]) {
    expect(() => validateScript(node)).toThrow(ScriptError);
    expect(() => runScript(node, {})).toThrow(AutomationStoreError);
  }
});

test("нет неявного приведения типов и утечки входных данных в ошибки", () => {
  for (const code of ["input.missing", "input.x + 2", "Number(input.x)", "1 / 0", "1e308 * 2"]) {
    const node = step(code);
    validateScript(node);
    const run = () => runScript(node, { x: "PRIVATE_INPUT" });
    expect(run).toThrow(AutomationStoreError);
    expect(run).not.toThrow(/PRIVATE_INPUT/);
  }
  expect(() => validateScript(step("const x = 4;\nreturn PRIVATE_CODE"))).toThrow(/Строка 2/);
});

test("доступны только собственные поля данных без геттеров и служебных ссылок", () => {
  let calls = 0;
  const getter = Object.defineProperty({}, "value", {
    enumerable: true,
    get() {
      calls++;
      return 2;
    },
  });
  for (const input of [
    getter,
    { nested: [{ kind: "file", ref: "f", version: 1 }] },
    { nested: { kind: "recipient", ref: "r" } },
    { x: NaN },
    { constructor: "x" },
  ])
    expect(() => runScript(step("1"), input)).toThrow(AutomationStoreError);
  expect(calls).toBe(0);
  expect(() => runScript(step('return [{kind:"fi" + "le"}]'), {})).toThrow("Ссылки");
  expect(() => runScript(step('{"kind": input["t"]}', "python"), { t: "recipient" })).toThrow(
    "Ссылки",
  );
});

test("бюджеты проверяются до разрастания строк, вложенных структур и программ", () => {
  const code = Array.from({ length: 20 }, (_, i) => `const x${i + 1} = [x${i}, x${i}];`).join("");
  for (const run of [
    () => validateScript(step("1".repeat(8193))),
    () => validateScript(step(`${"(".repeat(100)}1${")".repeat(100)}`)),
    () => validateScript(step(`${"1+".repeat(260)}1`)),
    () => validateScript(step(`${"1+".repeat(520)}1`)),
    () =>
      validateScript(
        step(`${Array.from({ length: 33 }, (_, i) => `x${i} = 1\n`).join("")}1`, "python"),
      ),
    () => runScript(step("input"), { a: Array(4096).fill(1) }),
    () => runScript(step("input"), { a: "x".repeat(65536) }),
    () => runScript(step("input.x + input.x"), { x: "x".repeat(34000) }),
    () => runScript(step(`const x0 = 1;${code}return x20`), {}),
    () => runScript(step("[input.x,input.x]"), { x: "x".repeat(34000) }),
  ]) {
    try {
      run();
      throw Error("Лимит не сработал");
    } catch (error) {
      expect(error).toMatchObject({ code: "limit" });
    }
  }
});

test("обычный код остаётся заблокированным, script не регистрирует среду", async () => {
  for (const language of ["javascript", "python"] as const) {
    expect(runScript(step("return 5", language), {})).toBe(5);
    expect(probeSandbox(language).available).toBe(false);
    await expect(
      executeCode({ language, code: "return 5", input: {} }, new AbortController().signal),
    ).rejects.toThrow("изоляц");
  }
});

test("проверка и запуск прерываются по сроку без ожидания реальных таймеров", () => {
  let ms = 0;
  const time = spyOn(performance, "now").mockImplementation(() => (ms += 10));
  try {
    const node = step("return input.value * 2;");
    expect(() => validateScript(node)).toThrow("время");
    expect(() => runScript(node, { value: 1 })).toThrow("время");
  } finally {
    time.mockRestore();
  }
});

test("отладка и запуск возвращают одинаковое значение цепочки JavaScript → Python", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "t",
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  try {
    const api = client.automations(await client.createSession(tmp));
    const source = { nodeId: "start", type: "manual", version: 1, inputs: {}, config: {} };
    const js = {
      ...step("return Number(input.value) * 2;"),
      nodeId: "js",
      inputs: { value: { kind: "field", nodeId: "start", field: "amount" } },
    };
    const py = {
      ...step('return input["value"] + 1', "python"),
      nodeId: "py",
      inputs: { value: { kind: "field", nodeId: "js", field: "value" } },
    };
    const content = AutomationVersion.parse({
      schemaVersion: 1,
      settings: { history: "full" },
      dependencies: [],
      permissions: [],
      graph: {
        nodes: [source, js, py],
        edges: [
          { from: { nodeId: "start" }, to: { nodeId: "js" } },
          { from: { nodeId: "js" }, to: { nodeId: "py" } },
        ],
      },
    });
    const draft = await api.createDraft({
      title: "Расчёт",
      expectedRevision: 0,
      baseVersion: 0,
      expectedDraftRevision: 0,
      requestId: "create",
      content,
    });
    const { automationId: id, draftId } = draft;
    const review = reviewOf(draft);
    expect(await api.validate(draftId, review)).toMatchObject({ valid: true });
    const published = await api.publish(draftId, {
      ...review,
      confirmed: true,
      requestId: "publish",
    });
    const input = { id: "item", fields: { amount: "12" } };
    const trial = await api.debug(id, { version: 1, action: "run", input });
    expect(trial.steps.at(-1)).toMatchObject({
      nodeId: "py",
      simulated: false,
      value: { value: 25 },
    });
    const { runId } = await api.action(id, {
      action: "run",
      expectedRevision: published.revision,
      requestId: "run",
      items: [input],
    });
    if (!runId) throw Error("Нет запуска");
    const runs = app.state.automations?.execution.runs;
    await until(() => !!runs?.run(runId)?.finishedAt, 1500);
    expect(runs?.run(runId)).toMatchObject({ status: "ok", succeeded: 3 });
    const history = await api.history(id, { runId });
    expect(
      history.items.find((item) => item.nodeId === "py" && item.status === "succeeded")?.output,
    ).toEqual(trial.steps.at(-1)?.value);
  } finally {
    client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});
