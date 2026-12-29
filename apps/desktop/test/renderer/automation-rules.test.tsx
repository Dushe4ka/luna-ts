/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type AutomationGraph, AutomationNode, type AutomationValue } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import { resolveInputs } from "../../../../packages/core/src/automation/expressions.ts";
import { ConditionFields } from "../../src/renderer/src/views/automation/ConditionFields.tsx";
import { rememberTrial } from "../../src/renderer/src/views/automation/trialData.ts";
import { withDom } from "./setup.ts";

withDom();

function step(nodeId: string, type: string, label?: string): AutomationNode {
  return { nodeId, type, version: 1, label, config: {}, inputs: {} };
}
const source = step("order", "manual", "Заказ");
const yes = step("send", "notify", "Сообщить о заказе");
const no = step("record", "log");
const comparison = { kind: "expression" as const, text: "{{order.amount > 500000}}" };
const condition = { ...step("check", "if"), inputs: { condition: comparison } };
function edge(port: string, nodeId: string) {
  return { from: { nodeId: "check", port }, to: { nodeId, port: "in" } };
}

function editor(
  initial: AutomationNode,
  trial?: AutomationValue,
  edges = [edge("yes", "send"), edge("no", "record")],
) {
  let node = initial;
  const changes: AutomationNode[] = [];
  const ports: (string | null)[] = [];
  const pending: boolean[] = [];
  const selected: string[] = [];
  const graph: AutomationGraph = { nodes: [source, node, yes, no], edges };
  function sample(value: AutomationValue) {
    rememberTrial(graph, {
      id: "t",
      status: "ok",
      steps: [{ nodeId: source.nodeId, stepId: "1", value, simulated: false }],
    });
  }
  if (trial !== undefined) sample(trial);
  function show() {
    return (
      <ConditionFields
        node={node}
        graph={{ ...graph, nodes: [source, node, yes, no] }}
        sources={[source]}
        select={(id) => selected.push(id)}
        onPreview={(port) => ports.push(port)}
        onPending={(dirty) => pending.push(dirty)}
        change={(next) => {
          node = AutomationNode.parse(next);
          changes.push(node);
          ui.rerender(show());
        }}
      />
    );
  }
  const ui = render(show());
  return {
    ...ui,
    changes,
    ports,
    pending,
    selected,
    status: within(ui.getByRole("status")),
    input(label: string, value: string) {
      fireEvent.input(ui.getByLabelText(label), { target: { value } });
    },
    trial(value: AutomationValue) {
      act(() => sample(value));
    },
    undo() {
      node = initial;
      ui.rerender(show());
    },
  };
}

test("Порог сразу меняет маршрут и узел, сохраняя фокус и оповещая только о смене порта", () => {
  const ui = editor(condition, { amount: 720000 });
  const slider = ui.getByRole("slider", { name: "Порог сравнения" });
  slider.focus();
  expect(ui.status.getByText("720 000")).toBeTruthy();
  expect(ui.status.getByText("Да")).toBeTruthy();
  fireEvent.click(ui.status.getByRole("button", { name: "Сообщить о заказе" }));
  expect(ui.selected).toEqual(["send"]);
  ui.input("Порог сравнения", "600000");
  ui.input("Порог сравнения", "720000");
  ui.input("Порог сравнения", "800000");
  expect(ui.ports).toEqual(["yes", "no"]);
  expect(ui.getByRole("slider")).toBe(slider);
  expect(document.activeElement).toBe(slider);
  expect((ui.getByLabelText("Значение") as HTMLInputElement).value).toBe("800000");
  const next = ui.changes.at(-1);
  if (!next) throw Error("Порог не сохранился");
  expect(
    resolveInputs(next.inputs, { id: "x", fields: { order: { amount: 800001 } } }).condition,
  ).toBe(true);
  expect(
    resolveInputs(next.inputs, { id: "x", fields: { order: { amount: 800000 } } }).condition,
  ).toBe(false);
  expect(ui.status.getByText("Нет")).toBeTruthy();
  fireEvent.click(ui.status.getByRole("button", { name: "Записать в журнал" }));
  expect(ui.selected).toEqual(["send", "record"]);
  ui.undo();
  expect((slider as HTMLInputElement).value).toBe("500000");
  ui.unmount();
  expect(ui.ports).toEqual(["yes", "no", "yes", null]);
});

test("Локальный пример и некорректное число не меняют граф, проба заменяет пример", () => {
  const ui = editor({
    ...condition,
    inputs: { condition: { ...comparison, text: "{{order.data.amount >= -2.5}}" } },
  });
  expect(ui.status.queryByRole("button")).toBeNull();
  ui.input("Число для примера", "-2,5");
  expect(ui.status.getByText("Да")).toBeTruthy();
  expect(ui.changes).toHaveLength(0);
  ui.input("Значение", "-2,49");
  expect(ui.status.getByText("Нет")).toBeTruthy();
  ui.input("Значение", "1e9999");
  expect(ui.status.queryByRole("button")).toBeNull();
  expect(ui.ports.at(-1)).toBeNull();
  expect(ui.changes).toHaveLength(1);
  expect(ui.pending.at(-1)).toBe(true);
  ui.input("Значение", "0");
  ui.input("Число для примера", "-");
  expect(ui.status.queryByRole("button")).toBeNull();
  ui.input("Число для примера", "0");
  expect(ui.status.getByText("Да")).toBeTruthy();
  expect(ui.changes).toHaveLength(2);
  expect(ui.pending).toEqual([false, true, false]);
  ui.trial({ data: { amount: -1 } });
  expect(ui.queryByLabelText("Число для примера")).toBeNull();
  expect(ui.status.getByText("Нет")).toBeTruthy();
  expect(ui.changes).toHaveLength(2);
  expect(ui.pending).toEqual([false, true, false]);
});

test("Локальное число не попадает в сохранённое условие и сбрасывается при смене поля", () => {
  const ui = editor(condition);
  ui.input("Число для примера", "712345");
  ui.input("Порог сравнения", "800000");
  expect(ui.status.getByText("Нет")).toBeTruthy();
  expect(JSON.stringify(ui.changes)).not.toContain("712345");
  ui.input("Поле", "debt");
  expect((ui.getByLabelText("Число для примера") as HTMLInputElement).value).toBe("");
  expect(ui.status.queryByRole("button")).toBeNull();
});

test("Ручное выражение учитывает закреплённое имя, ошибки и несохранённые изменения", () => {
  const refs = [{ name: "старое", nodeId: "order" }];
  const input = { ...comparison, text: "{{старое.amount > 0 && старое.ready}}", refs };
  const ui = editor({ ...condition, inputs: { condition: input } }, { amount: 8, ready: true });
  expect(ui.queryByRole("slider")).toBeNull();
  expect(ui.status.getByText("Да")).toBeTruthy();
  ui.input("Выражение", "{{старое.amount > }}");
  expect(ui.status.queryByRole("button")).toBeNull();
  const text = "{{старое.amount > 8 && старое.ready}}";
  ui.input("Выражение", text);
  expect(ui.status.getByText("Нет")).toBeTruthy();
  expect(ui.changes).toHaveLength(0);
  fireEvent.click(ui.getByRole("button", { name: "Применить условие" }));
  expect(ui.changes[0]?.inputs.condition).toEqual({ ...input, text });
});

test("Секреты и ссылки из пробы не попадают в форму, отсутствие поля не даёт ложного маршрута", () => {
  const ui = editor(condition, {
    amount: "Bearer actual-credential",
    token: "hidden-token",
    sender: { kind: "recipient", ref: "hidden_ref" },
    payload: { chatId: "hidden-id", other: "sk-1234567890abc" },
  });
  expect(ui.container.innerHTML).not.toMatch(/actual-credential|hidden|1234567890abc|redacted/);
  expect(ui.status.queryByRole("button")).toBeNull();
  ui.trial({ amount: "720000" });
  expect(ui.status.queryByRole("button")).toBeNull();
  expect(ui.ports.at(-1)).toBeNull();
});

test("Учитываются составное условие, все совпадения switch и выход без связи", () => {
  const ui = editor(
    {
      ...step("check", "switch"),
      config: {
        mode: "all",
        cases: [{ port: "big", when: { and: ["over", { not: "blocked" }] } }, "fast"],
      },
      inputs: {
        over: comparison,
        blocked: { kind: "literal", value: false },
        fast: { kind: "expression", text: "{{order.amount >= 700000}}" },
      },
    },
    { amount: 720000 },
    [edge("big", "send"), edge("fast", "record")],
  );
  expect(ui.status.getAllByRole("button")).toHaveLength(2);
  expect(ui.ports.at(-1)).toBeNull();
  ui.input("Порог сравнения", "800000");
  expect(ui.status.getAllByRole("button")).toHaveLength(1);
  expect(ui.ports.at(-1)).toBe("fast");
  ui.trial({ amount: 1000 });
  expect(ui.status.getByText("Иначе")).toBeTruthy();
  expect(ui.status.getByText("Ветка закончится здесь")).toBeTruthy();
  expect(ui.ports.at(-1)).toBe("default");
});

test("У until показывается выход после обязательного первого повтора", () => {
  const ui = editor({ ...condition, type: "loop", config: { kind: "until" } }, { amount: 520000 }, [
    edge("done", "send"),
    edge("body", "record"),
  ]);
  expect(ui.status.getByText("После первого повтора")).toBeTruthy();
  expect(ui.ports).toEqual(["done"]);
  ui.input("Порог сравнения", "600000");
  expect(ui.ports).toEqual(["done", "body"]);
});

test("Порог с запятой и смена оператора сразу изменяют граф и маршрут", () => {
  const ui = editor(condition, { amount: 720000.1 });
  ui.input("Значение", "720000,25");
  const slider = ui.getByRole("slider") as HTMLInputElement;
  expect(slider.value).toBe("720000.25");
  expect(Number(slider.step)).toBe(0.01);
  expect(ui.status.getByText("Нет")).toBeTruthy();
  fireEvent.change(ui.getByLabelText("Правило"), { target: { value: "<=" } });
  expect(ui.status.getByText("Да")).toBeTruthy();
  expect(ui.pending).toEqual([false]);
  expect(ui.changes).toHaveLength(2);
  expect(ui.changes[0]?.inputs.condition).toEqual({
    ...comparison,
    text: "{{order.amount > 720000.25}}",
  });
  const applied = ui.changes.at(-1);
  if (!applied) throw Error("Порог не применился");
  expect(
    resolveInputs(applied.inputs, { id: "i", fields: { order: { amount: 720000.25 } } }).condition,
  ).toBe(true);
  expect(
    resolveInputs(applied.inputs, { id: "i", fields: { order: { amount: 720000.26 } } }).condition,
  ).toBe(false);
});

test("Ползунок меняет только порог у выражения с закреплённой ссылкой", () => {
  const refs = [{ name: "счёт", nodeId: "order" }];
  const input = { ...comparison, text: "{{ счёт.amount >= 500000 }}", refs };
  const ui = editor({ ...condition, inputs: { condition: input } }, { amount: 720000 });
  ui.input("Порог сравнения", "800000");
  expect(ui.changes[0]?.inputs.condition).toEqual({
    ...input,
    text: "{{ счёт.amount >= 800000 }}",
  });
  expect(ui.status.getByText("Нет")).toBeTruthy();
});

test("Текстовое условие показывает только безопасное значение и реагирует на ввод", () => {
  const input = { ...comparison, text: '{{contains(order.name, "ев")}}' };
  const ui = editor(
    { ...condition, inputs: { condition: input } },
    { name: "Север", token: "не показывать" },
  );
  expect(ui.queryByRole("slider")).toBeNull();
  expect(ui.status.getByText("Север")).toBeTruthy();
  expect(ui.status.getByText("Да")).toBeTruthy();
  ui.input("Значение", "юг");
  expect(ui.status.getByText("Нет")).toBeTruthy();
  expect(ui.container.innerHTML).not.toContain("не показывать");
  expect(ui.changes).toHaveLength(0);
});

test("Ручной порог доступен для сохранения сразу, промежуточное число не сбрасывается", () => {
  const ui = editor(condition);
  expect(ui.getByRole("group", { name: "Условие" }).hasAttribute("data-threshold")).toBe(true);
  const exact = ui.getByLabelText("Значение") as HTMLInputElement;
  exact.focus();
  ui.input("Значение", "800000");
  expect(ui.changes.at(-1)?.inputs.condition).toEqual({
    ...comparison,
    text: "{{order.amount > 800000}}",
  });
  expect(ui.pending).toEqual([false]);
  for (const value of ["", "-", "-1,"]) {
    ui.input("Значение", value);
    expect(exact.value).toBe(value);
    expect(exact.getAttribute("aria-invalid")).toBe("true");
    expect(ui.changes).toHaveLength(1);
  }
  expect(ui.pending).toEqual([false, true]);
  ui.input("Значение", "-1,50");
  expect(document.activeElement).toBe(exact);
  expect(exact.value).toBe("-1,50");
  expect(ui.changes.at(-1)?.inputs.condition).toEqual({
    ...comparison,
    text: "{{order.amount > -1.5}}",
  });
  expect(ui.pending).toEqual([false, true, false]);
  ui.input("Значение", "3e");
  ui.unmount();
  expect(ui.pending).toEqual([false, true, false, true, false]);
});

test("Способ настройки и пример не блокируют сохранение, ручной черновик блокирует до возврата или применения", () => {
  const ui = editor(condition);
  ui.input("Число для примера", "-");
  fireEvent.change(ui.getByLabelText("Способ настройки"), { target: { value: "manual" } });
  expect(ui.getByRole("group").hasAttribute("data-threshold")).toBe(false);
  expect(ui.pending).toEqual([false]);
  ui.input("Выражение", "{{order.amount > 0 && order.ok}}");
  expect(ui.pending.at(-1)).toBe(true);
  ui.input("Выражение", comparison.text);
  expect(ui.pending.at(-1)).toBe(false);
  ui.input("Выражение", "{{order.amount > 8 && order.ok}}");
  expect(ui.changes).toHaveLength(0);
  fireEvent.click(ui.getByRole("button", { name: "Применить условие" }));
  expect(ui.pending).toEqual([false, true, false, true, false]);
  expect(ui.changes).toHaveLength(1);
});

test("Новое правило и имя выхода требуют применения, чистый switch не блокирует сохранение", () => {
  const ui = editor({ ...step("check", "switch"), config: { cases: ["a"] } }, { amount: 12 });
  expect(ui.pending).toEqual([false]);
  ui.input("Новый выход", "vip");
  expect(ui.pending.at(-1)).toBe(true);
  ui.input("Новый выход", "");
  fireEvent.change(ui.getByLabelText("Что сравнить"), { target: { value: '["order"]["amount"]' } });
  ui.input("Значение", "10");
  expect(ui.pending).toEqual([false, true, false, true]);
  expect(ui.changes).toHaveLength(0);
  fireEvent.click(ui.getByRole("button", { name: "Применить условие" }));
  expect(ui.pending.at(-1)).toBe(false);
  expect(ui.changes).toHaveLength(1);
});

test("Сотые сохраняются после перехода ползунка через целую сумму", () => {
  const ui = editor(condition, { amount: 500000 });
  ui.input("Значение", "500000,01");
  const slider = ui.getByRole("slider") as HTMLInputElement;
  for (const expected of ["500000", "499999.99"]) {
    expect(slider.step).toBe("0.01");
    ui.input("Порог сравнения", String(Number(slider.value) - Number(slider.step)));
    expect(slider.value).toBe(expected);
    expect(ui.changes.at(-1)?.inputs.condition).toEqual({
      ...comparison,
      text: `{{order.amount > ${expected}}}`,
    });
  }
  expect(ui.ports).toEqual(["no", "yes"]);
  expect(ui.pending).toEqual([false]);
});

test("Скрытая зависимость не включает ветку через ??, доступные поля по-прежнему работают", () => {
  const input = { ...comparison, text: '{{(order.address ?? "") == ""}}' };
  const trial = { address: "скрытый адрес", amount: 700000 };
  expect(resolveInputs({ condition: input }, { id: "i", fields: { order: trial } }).condition).toBe(
    false,
  );
  const ui = editor({ ...condition, inputs: { condition: input } }, trial);
  expect(ui.status.queryByRole("button")).toBeNull();
  expect(ui.ports).toEqual([null]);
  expect(ui.container.innerHTML).not.toContain("скрытый адрес");
  ui.input("Выражение", "{{(order.discount ?? 0) == 0 && order.amount > 1}}");
  expect(ui.status.getByText("Да")).toBeTruthy();
  ui.input("Выражение", '{{(order["address"] ?? "") == ""}}');
  expect(ui.status.queryByRole("button")).toBeNull();
  expect(ui.ports).toEqual([null, "yes", null]);
});

test("Маскированная строка и скрытый элемент массива не подменяются пустым значением", () => {
  const input = { ...comparison, text: '{{(order.buyer.name ?? "") == ""}}' };
  const ui = editor(
    { ...condition, inputs: { condition: input } },
    {
      buyer: { name: "Bearer user-value" },
      items: [{ kind: "recipient", ref: "secret_id" }, null],
    },
  );
  expect(ui.status.queryByRole("button")).toBeNull();
  ui.input("Выражение", '{{(order.items[0] ?? "пусто") == "пусто"}}');
  expect(ui.status.queryByRole("button")).toBeNull();
  ui.input("Выражение", '{{(order.items[1] ?? "пусто") == "пусто"}}');
  expect(ui.status.getByText("Да")).toBeTruthy();
  expect(ui.container.innerHTML).not.toMatch(/user-value|secret_id/);
});

test("В режиме first локальная сумма сохраняет приоритет заказа из пробы", () => {
  const ui = editor(
    {
      ...step("check", "switch"),
      config: { mode: "first", cases: ["priority", "large"] },
      inputs: {
        priority: { kind: "field", nodeId: "order", field: "priority", default: false },
        large: comparison,
      },
    },
    { priority: true },
    [edge("priority", "send"), edge("large", "record")],
  );
  fireEvent.change(ui.getByLabelText("Выход"), { target: { value: "large" } });
  ui.input("Число для примера", "720000");
  expect(ui.ports.at(-1)).toBe("priority");
  expect(ui.status.getByRole("button", { name: "Сообщить о заказе" })).toBeTruthy();
  ui.trial({ priority: false });
  expect(ui.ports.at(-1)).toBe("large");
  ui.input("Число для примера", "");
  expect(ui.ports.at(-1)).toBeNull();
  expect(ui.changes).toHaveLength(0);
  expect(ui.pending).toEqual([false]);
});

test("Вложенный пример сохраняет соседние поля и элементы массива, скрытые зависимости запрещают прогноз", () => {
  const ui = editor(
    {
      ...step("check", "switch"),
      config: { mode: "first", cases: ["first", "large"] },
      inputs: {
        first: {
          ...comparison,
          text: "{{(order.items[0].priority ?? false) && order.items[1].ready}}",
        },
        large: { ...comparison, text: "{{order.items[0].amount > 500000}}" },
      },
    },
    { items: [{ priority: true }, { ready: true }] },
  );
  fireEvent.change(ui.getByLabelText("Выход"), { target: { value: "large" } });
  ui.input("Число для примера", "720000");
  expect(ui.ports.at(-1)).toBe("first");
  ui.trial({ items: [{ priority: "Bearer hidden-value" }, { ready: true }] });
  expect(ui.ports.at(-1)).toBeNull();
  expect(ui.container.innerHTML).not.toContain("hidden-value");
  expect(ui.changes).toHaveLength(0);
});

test("Правка выражения блокирует операции с ветвями до явной отмены или применения", () => {
  const original = "{{order.amount > 10 && order.ready}}";
  const edited = "{{order.amount > 20 && order.ready}}";
  const ui = editor(
    {
      ...step("check", "switch"),
      config: { mode: "first", cases: ["a", "b", "c"] },
      inputs: {
        a: { kind: "literal", value: false },
        b: { ...comparison, text: original },
        c: { kind: "literal", value: true },
      },
    },
    { amount: 15, ready: true },
    [],
  );
  const port = ui.getByLabelText("Выход") as HTMLSelectElement;
  const choose = (value: string) => fireEvent.change(port, { target: { value } });
  const button = (name: string) => ui.getByRole("button", { name }) as HTMLButtonElement;
  choose("b");
  const actions = ["Выше", "Ниже", "Удалить выход", "Добавить"].map(button);
  expect(actions.every((action) => !action.disabled)).toBe(true);
  ui.input("Выражение", edited);
  expect(ui.ports.at(-1)).toBe("c");
  expect(port.disabled).toBe(true);
  expect(ui.getByText(/Примените или отмените/)).toBeTruthy();
  for (const action of actions) {
    expect(action.disabled).toBe(true);
    fireEvent.click(action);
  }
  choose("a");
  expect(port.value).toBe("b");
  expect(ui.getByDisplayValue(edited)).toBeTruthy();
  expect(ui.pending).toEqual([false, true]);
  ui.input("Выражение", "{{order.amount > }}");
  fireEvent.click(button("Применить условие"));
  expect(ui.getByRole("alert")).toBeTruthy();
  expect(ui.ports.at(-1)).toBeNull();
  expect(port.disabled).toBe(true);
  fireEvent.click(button("Отменить изменения"));
  expect(ui.queryByRole("alert")).toBeNull();
  expect(ui.getByDisplayValue(original)).toBeTruthy();
  expect(ui.ports.at(-1)).toBe("b");
  expect(ui.pending.at(-1)).toBe(false);
  expect(ui.changes).toHaveLength(0);
  expect(port.disabled).toBe(false);
  expect(actions.every((action) => !action.disabled)).toBe(true);
  ui.input("Выражение", edited);
  fireEvent.click(button("Применить условие"));
  expect(ui.pending).toEqual([false, true, false, true, false]);
  expect(port.disabled).toBe(false);
  choose("a");
  expect(port.value).toBe("a");
  choose("b");
  expect(ui.getByDisplayValue(edited)).toBeTruthy();
  expect(ui.changes).toHaveLength(1);
  expect(ui.ports.at(-1)).toBe("c");
});

test("Отмена одного входа сохраняет второй черновик и набранное имя нового выхода", () => {
  const ui = editor({
    ...step("check", "switch"),
    config: { cases: [{ port: "both", when: { and: ["a", "b"] } }] },
    inputs: { a: { kind: "literal", value: true }, b: { kind: "literal", value: true } },
  });
  const port = ui.getByLabelText("Выход") as HTMLSelectElement;
  ui.input("Новый выход", "later");
  for (const field of ui.getAllByLabelText("Выражение")) {
    fireEvent.input(field, { target: { value: "{{false}}" } });
  }
  const [first, second] = ui.getAllByRole("button", { name: "Отменить изменения" });
  if (!first || !second) throw Error("У каждого входа должна быть своя отмена");
  fireEvent.click(first);
  expect(port.disabled).toBe(true);
  expect(ui.getByDisplayValue("{{false}}")).toBeTruthy();
  expect(ui.ports.at(-1)).toBe("default");
  fireEvent.click(second);
  expect(port.disabled).toBe(false);
  expect(ui.ports.at(-1)).toBe("both");
  expect(ui.getByDisplayValue("later")).toBeTruthy();
  expect(ui.pending).toEqual([false, true]);
  ui.input("Новый выход", "");
  expect(ui.pending.at(-1)).toBe(false);
  expect(ui.changes).toHaveLength(0);
});
