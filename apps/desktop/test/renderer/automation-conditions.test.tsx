/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type AutomationGraph, AutomationNode, type AutomationValue } from "@luna/protocol";
import { fireEvent, render } from "@testing-library/react";
import { resolveInputs } from "../../../../packages/core/src/automation/expressions.ts";
import {
  advanceLoop,
  checkCondition,
  selectPorts,
} from "../../../../packages/core/src/automation/flow.ts";
import { ConditionFields } from "../../src/renderer/src/views/automation/ConditionFields.tsx";
import { rememberTrial } from "../../src/renderer/src/views/automation/trialData.ts";
import { withDom } from "./setup.ts";

withDom();

const order: AutomationNode = {
  type: "manual",
  nodeId: "s-1",
  version: 1,
  inputs: {},
  config: {},
  label: "Заказ",
};
function step(
  type: string,
  config: AutomationNode["config"] = {},
  inputs: AutomationNode["inputs"] = {},
): AutomationNode {
  return { type, nodeId: "route", version: 1, config, inputs };
}
function editor(initial: AutomationNode, graph?: AutomationGraph) {
  let current = initial;
  const sources = graph ? [order] : undefined;
  function change(next: AutomationNode) {
    current = AutomationNode.parse(next);
    view.rerender(
      <ConditionFields node={current} change={change} sources={sources} graph={graph} />,
    );
  }
  const view = render(
    <ConditionFields node={current} change={change} sources={sources} graph={graph} />,
  );
  return {
    ...view,
    read: () => current,
    fill(label: string, value: string) {
      const control = view.getByLabelText(label);
      (control.tagName === "SELECT" ? fireEvent.change : fireEvent.input)(control, {
        target: { value },
      });
    },
    click(name: string) {
      fireEvent.click(view.getByRole("button", { name }));
    },
    resolve(fields: AutomationValue) {
      return resolveInputs(
        current.inputs,
        { id: "i", fields: { "s-1": fields } },
        { nodes: [order] },
      );
    },
  };
}
test("Выбор по пробе, два выхода, порядок и отсутствие совпадений", () => {
  const node = step("switch", { cases: ["large", "city"], mode: "first", other: 4 });
  const graph = { nodes: [order, node], edges: [] };
  rememberTrial(graph, {
    id: "test",
    status: "ok",
    steps: [
      {
        stepId: "1",
        nodeId: order.nodeId,
        simulated: false,
        value: { sum: 100, customer: { city: "Орёл" }, token: "SECRET" },
      },
    ],
  });
  const form = editor(node, graph);
  expect(form.container.textContent).not.toContain("SECRET");
  form.fill("Что сравнить", '["s-1"]["sum"]');
  form.fill("Правило", ">=");
  form.fill("Значение", "42,5");
  form.click("Применить условие");
  form.fill("Выход", "city");
  form.fill("Что сравнить", '["s-1"]["customer"]["city"]');
  form.fill("Правило", "contains");
  form.fill("Значение", 'О"р');
  form.click("Применить условие");
  const route = (sum: number, city: string, mode: "first" | "all") => {
    const inputs = form.resolve({ sum, customer: { city } });
    return selectPorts(
      (form.read().config.cases as string[]).map((port) => ({ port, when: port })),
      mode,
      (key) => inputs[key] ?? null,
    );
  };
  expect(route(42.5, 'О"рёл', "first")).toEqual(["large"]);
  expect(route(43, 'О"рёл', "all")).toEqual(["large", "city"]);
  expect(route(42, "Тверь", "all")).toEqual(["default"]);
  form.click("Выше");
  expect(route(45, 'О"рёл', "first")).toEqual(["city"]);
  expect(form.read().config).toEqual({ cases: ["city", "large"], mode: "first", other: 4 });
  form.fill("Выход", "large");
  expect((form.getByLabelText("Значение") as HTMLInputElement).value).toBe("42.5");
});
test("Создание выходов, зарезервированные имена и защита существующей связи", () => {
  const node = step(
    "switch",
    { cases: ["a"], mode: "all" },
    { a: { kind: "literal", value: true } },
  );
  const form = editor(node, {
    nodes: [node],
    edges: [{ from: { nodeId: "route", port: "a" }, to: { nodeId: "out", port: "in" } }],
  });
  expect((form.getByRole("button", { name: "Удалить выход" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  for (const key of ["a", "default", "error", "__proto__", "a b"]) {
    form.fill("Новый выход", key);
    form.click("Добавить");
    expect(form.getByRole("alert")).toBeTruthy();
  }
  form.fill("Новый выход", "b");
  form.click("Добавить");
  expect(form.read().config.cases).toEqual(["a", "b"]);
  form.click("Удалить выход");
  expect(form.read()).toEqual(node);
});
test("Существующие when и вложенные условия редактируются без замены структуры", () => {
  const cases = [
    { port: "send", when: { and: ["ok", { not: "blocked" }] } },
    { port: "later", when: "ok" },
  ];
  const node = step(
    "switch",
    { cases },
    {
      ok: { kind: "field", nodeId: "s-1", field: "ok" },
      blocked: { kind: "literal", value: false },
    },
  );
  const form = editor(node);
  expect(form.read()).toBe(node);
  form.fill("Выход", "later");
  form.fill("Правило", "no");
  form.click("Применить условие");
  expect(form.read().config.cases).toEqual(cases);
  expect(form.read().inputs.blocked).toEqual(node.inputs.blocked);
  expect(form.resolve({ ok: false }).ok).toBe(true);
});
test("Если без графа, число и экранирование полей", () => {
  const form = editor(step("if", { onError: "stop" }));
  form.fill("Шаг", "s-1");
  form.fill("Поле", 'поле "сумма"');
  form.fill("Правило", ">");
  form.fill("Значение", "abc");
  form.click("Применить условие");
  expect(form.getByRole("alert").textContent).toContain("число");
  expect(form.read().inputs).toEqual({});
  form.fill("Значение", "-1");
  form.click("Применить условие");
  const inputs = form.resolve({ 'поле "сумма"': 0 });
  expect(checkCondition("condition", (key) => inputs[key] ?? null)).toBe(true);
  expect(form.read().config).toEqual({ onError: "stop" });
});
for (const kind of ["while", "until"] as const)
  test(`Цикл ${kind} использует логический вход`, () => {
    const form = editor(step("loop", { kind, count: 3 }, { count: { kind: "literal", value: 3 } }));
    form.fill("Шаг", "s-1");
    form.fill("Поле", "ready");
    form.fill("Правило", "yes");
    form.click("Применить условие");
    const condition = form.resolve({ ready: true }).condition;
    expect(condition).toBe(true);
    expect(
      advanceLoop(
        { kind },
        { condition: condition === true, index: 1, steps: 2, cancelled: false, control: "next" },
      ).port,
    ).toBe(kind === "until" ? "done" : "body");
    expect(form.read().inputs.count).toEqual({ kind: "literal", value: 3 });
  });
test("Сложное выражение открывается вручную и сохраняет закреплённое имя", () => {
  const refs = [{ name: "заказ", nodeId: "s-1" }];
  const node = step(
    "if",
    {},
    { condition: { kind: "expression", text: "{{заказ.x > 1 && заказ.y}}", refs } },
  );
  const form = editor(node);
  expect(form.read()).toBe(node);
  form.fill("Выражение", "{{заказ.x + 2}}");
  form.click("Применить условие");
  expect(form.read()).toBe(node);
  form.fill("Выражение", "{{заказ.x > 2 && заказ.y}}");
  form.click("Применить условие");
  expect(form.read().inputs.condition).toMatchObject({ refs });
  expect(form.resolve({ x: 4, y: true }).condition).toBe(true);
});
test("Цикл с количеством повторений не получает условий", () => {
  expect(editor(step("loop", { kind: "repeat" })).container.textContent).toBe("");
});

test("При переключении режима сохраняется ручной черновик, составное правило не упрощается", () => {
  const form = editor(
    step("if", {}, { condition: { kind: "field", nodeId: "s-1", field: "active" } }),
  );
  form.fill("Способ настройки", "manual");
  const expression = '{{["s-1"].active && ["s-1"].amount > 0}}';
  form.fill("Выражение", expression);
  form.fill("Способ настройки", "visual");
  form.fill("Способ настройки", "manual");
  expect((form.getByLabelText("Выражение") as HTMLTextAreaElement).value).toBe(expression);
  form.click("Применить условие");
  expect(form.resolve({ active: true, amount: 1 }).condition).toBe(true);
});

test("Меняется только условие выбранной ветви с постоянным значением", () => {
  const cases = [{ port: "one", when: false, caption: "Первый" }, "two"];
  const form = editor(step("switch", { cases }, { two: { kind: "literal", value: true } }));
  form.fill("Шаг", "s-1");
  form.fill("Поле", "text");
  form.fill("Правило", "!contains");
  form.fill("Значение", "отказ");
  form.click("Применить условие");
  expect(form.read().config.cases).toEqual([
    { port: "one", when: "one", caption: "Первый" },
    "two",
  ]);
  expect(form.resolve({ text: "отказ" })).toEqual({ one: false, two: true });
});
