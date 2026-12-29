/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type AutomationDebugCommand, LunaClient } from "@luna/client";
import type { AutomationDraft, AutomationGraph, AutomationNode } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { act, fireEvent, render } from "@testing-library/react";
import { resolveInputs } from "../../../../packages/core/src/automation/expressions.ts";
import { Debugger } from "../../src/renderer/src/views/automation/Debugger.tsx";
import { AutomationEditor } from "../../src/renderer/src/views/automation/Editor.tsx";
import { Inspector } from "../../src/renderer/src/views/automation/Inspector.tsx";
import { rememberTrial } from "../../src/renderer/src/views/automation/trialData.ts";
import { withDom } from "./setup.ts";

withDom();

function step(nodeId: string, type = "transform"): AutomationNode {
  return { nodeId, type, label: nodeId, version: 1, config: {}, inputs: {} };
}

function edge(from: string, to: string, port = "out") {
  return { from: { nodeId: from, port }, to: { nodeId: to, port: "in" } };
}

function graphFor(node: AutomationNode): AutomationGraph {
  return {
    nodes: [{ ...step("start", "manual"), label: "Заказ" }, node],
    edges: [edge("start", node.nodeId)],
  };
}

function inspect(graph: AutomationGraph, node: AutomationNode) {
  const changes: AutomationNode[] = [];
  const noop = () => {};
  const view = render(
    <Inspector
      graph={graph}
      cards={[]}
      node={node}
      change={(next) => changes.push(next)}
      append={noop}
      connect={noop}
      remove={noop}
      disconnect={noop}
      insert={noop}
    />,
  );
  const button = (name: string | RegExp) => view.getByRole("button", { name });
  const control = (name: string) => view.getByLabelText(name) as HTMLTextAreaElement;
  return { ...view, button, control, changes };
}

const order = { amount: 720000, buyer: "Север", lines: [{ "цена за шт": 45 }] };
function populate(graph: AutomationGraph) {
  rememberTrial(graph, {
    id: "example",
    status: "ok",
    steps: graph.nodes.map((n) => ({
      stepId: n.nodeId,
      nodeId: n.nodeId,
      simulated: false,
      value: n.nodeId === "start" ? order : { [n.nodeId]: "result" },
    })),
  });
}

test("показывает только общие доступные выходы, учитывает error и collect", () => {
  const end = step("end");
  const graph = graphFor(end);
  graph.nodes.push(step("left"), step("right"), step("join"), step("failure"));
  graph.edges = [
    edge("start", "left"),
    edge("start", "right"),
    edge("left", "join"),
    edge("right", "join"),
    edge("join", "failure"),
    edge("failure", "end", "error"),
  ];
  populate(graph);
  const ui = inspect(graph, end);
  const fields = ui
    .getAllByRole("button", { name: /^Вставить / })
    .map((b) => b.getAttribute("aria-label"))
    .join(" ");
  expect(fields).toContain("Заказ");
  expect(fields).toContain("join");
  expect(fields).not.toMatch(/left|right|failure|end/);
  ui.unmount();
  const collect = step("batch", "collect");
  graph.nodes.push(collect);
  graph.edges = [edge("start", "batch"), edge("batch", "end")];
  populate(graph);
  const next = inspect(graph, end);
  expect(next.getAllByRole("button", { name: /^Вставить / })).toHaveLength(1);
  expect(next.button(/Вставить batch/)).toBeTruthy();
});

test("клик по полю сохраняет тип и default, поиск и просмотр понимают вложенные ключи", () => {
  const node = step("total", "calculate");
  node.inputs.value = { kind: "field", field: "other", nodeId: "start", default: 0 };
  const graph = graphFor(node);
  populate(graph);
  const ui = inspect(graph, node);
  const search = ui.control("Поиск полей");
  fireEvent.input(search, { target: { value: "720000" } });
  expect(ui.queryByRole("button", { name: /Вставить buyer/ })).toBeNull();
  fireEvent.click(ui.button(/Вставить Сумма · amount.*Заказ.*Число.*720000/));
  expect(ui.control("Поле").value).toBe("amount");
  expect(ui.container.querySelector("output")?.textContent).toContain("720000");
  fireEvent.click(ui.button("Применить вход"));
  expect(ui.changes[0]?.inputs.value).toEqual({
    kind: "field",
    field: "amount",
    nodeId: "start",
    default: 0,
  });
  fireEvent.input(search, { target: { value: "цена" } });
  fireEvent.click(ui.button(/Просмотреть lines.*цена/));
  expect(ui.container.querySelector("pre")?.textContent).toBe("45");
  fireEvent.click(ui.button(/Вставить lines.*цена/));
  fireEvent.click(ui.button("Применить вход"));
  const actual = ui.changes[1]?.inputs ?? {};
  expect(actual.value?.kind).toBe("expression");
  expect(resolveInputs(actual, { id: "s", fields: { start: order } })).toEqual({ value: 45 });
});

test("drop заменяет выделение внутри выражения без вложенных скобок и сохраняет refs", () => {
  const node = step("test", "if");
  const refs = [{ name: "old", nodeId: "start" }];
  node.inputs.condition = { kind: "expression", text: "{{old.amount > 0}}", refs };
  const graph = graphFor(node);
  populate(graph);
  const ui = inspect(graph, node);
  const area = ui.control("Выражение");
  area.setSelectionRange(15, 16);
  const source = ui.button(/Вставить lines.*цена/);
  const dataTransfer = new DataTransfer();
  fireEvent.dragStart(source, { dataTransfer });
  expect(dataTransfer.getData("text/plain")).toBe("");
  fireEvent.dragOver(area, { dataTransfer });
  fireEvent.drop(area, { dataTransfer });
  const text = area.value;
  expect(text).toBe('{{old.amount > ["start"]["lines"]["0"]["цена за шт"]}}');
  expect(document.activeElement).toBe(area);
  expect(area.selectionStart).toBe(area.value.length - 2);
  fireEvent.click(ui.button("Применить вход"));
  expect(ui.changes[0]?.inputs.condition).toEqual({ kind: "expression", text, refs });
  expect(resolveInputs(ui.changes[0]?.inputs ?? {}, { id: "s", fields: { start: order } })).toEqual(
    { condition: true },
  );
});

test("вставка в середину строковой константы не портит ручное выражение", () => {
  const node = step("test", "if");
  const text = '{{start.buyer == "Север"}}';
  node.inputs.condition = { kind: "expression", text };
  const graph = graphFor(node);
  populate(graph);
  const ui = inspect(graph, node);
  const area = ui.control("Выражение");
  const start = text.indexOf("Север");
  area.setSelectionRange(start, start + 5);
  fireEvent.click(ui.button(/Вставить buyer/));
  expect(ui.getByRole("alert").textContent).toContain("кавычками");
  expect(area.value).toBe(text);
  expect(ui.changes).toHaveLength(0);
  area.setSelectionRange(start - 1, start + 6);
  fireEvent.click(ui.button(/Вставить buyer/));
  expect(area.value).toBe('{{start.buyer == ["start"]["buyer"]}}');
  expect(ui.container.querySelector("output")?.textContent).toContain("Да");
});

test("список открывается частями, поиск видит и последнюю страницу", () => {
  const node = step("end");
  const graph = graphFor(node);
  rememberTrial(graph, {
    id: "page",
    status: "ok",
    steps: [
      {
        stepId: "1",
        nodeId: "start",
        simulated: false,
        value: Object.fromEntries(Array.from({ length: 42 }, (_, i) => [`field${i}`, i])),
      },
    ],
  });
  const ui = inspect(graph, node);
  expect(ui.container.querySelectorAll(".ae-pick")).toHaveLength(20);
  fireEvent.click(ui.button("Ещё поля"));
  expect(ui.container.querySelectorAll(".ae-pick")).toHaveLength(40);
  fireEvent.input(ui.control("Поиск полей"), { target: { value: "field41" } });
  expect(ui.container.querySelectorAll(".ae-pick")).toHaveLength(1);
  expect(ui.button(/Вставить field41/)).toBeTruthy();
});

test("перетаскивание в сообщение сохраняет текст, не записывает пример в схему и не принимает чужой drop", () => {
  const node = step("message", "notify");
  node.config = { target: "chat", text: "Счёт ___ руб." };
  const graph = graphFor(node);
  populate(graph);
  const ui = inspect(graph, node);
  const area = ui.control("Сообщение в чат");
  area.setSelectionRange(5, 8);
  const dataTransfer = new DataTransfer();
  fireEvent.drop(area, { dataTransfer });
  expect(ui.changes).toHaveLength(0);
  fireEvent.dragStart(ui.button(/Вставить Сумма/), { dataTransfer });
  fireEvent.drop(area, { dataTransfer });
  expect(ui.changes).toHaveLength(1);
  const saved = ui.changes[0];
  expect(saved?.config).toEqual(node.config);
  expect(JSON.stringify(saved)).not.toContain("720000");
  expect(resolveInputs(saved?.inputs ?? {}, { id: "s", fields: { start: order } })).toEqual({
    text: "Счёт 720000 руб.",
  });
});

test("подстановка суммы в пустое сообщение перед первой пробой возвращает строку", () => {
  const node = step("message", "notify");
  node.config = { target: "chat", text: "" };
  const graph = graphFor(node);
  graph.nodes[0] = { ...step("start", "read"), config: { extract: "amount" } };
  const ui = inspect(graph, node);
  const area = ui.control("Сообщение в чат");
  fireEvent.focusIn(area);
  fireEvent.click(ui.button(/Вставить Сумма.*Без примера/));
  const inputs = ui.changes[0]?.inputs ?? {};
  expect(inputs.text?.kind).toBe("expression");
  expect(resolveInputs(inputs, { id: "s", fields: { start: order } })).toEqual({ text: "720000" });
});

test("Enter из поиска вставляет единственный результат в текст, фокус и каретка возвращаются к вводу", () => {
  const node = step("note", "log");
  const graph = graphFor(node);
  populate(graph);
  const ui = inspect(graph, node);
  const area = ui.control("Значение");
  fireEvent.input(area, { target: { value: "Итог {{код}} для …." } });
  const position = area.value.indexOf("…");
  area.setSelectionRange(position, position + 1);
  const search = ui.control("Поиск полей");
  search.focus();
  fireEvent.input(search, { target: { value: "Север" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(document.activeElement).toBe(area);
  expect(area.selectionStart).toBe(area.value.length - 1);
  fireEvent.click(ui.button("Применить вход"));
  expect(resolveInputs(ui.changes[0]?.inputs ?? {}, { id: "s", fields: { start: order } })).toEqual(
    { text: "Итог {{код}} для Север." },
  );
});

test("проба оставляет последний item и index для вставки, поля done и исходные шаги", () => {
  const loop = { ...step("cycle", "loop"), config: { kind: "each" } };
  const body = step("body", "template");
  const done = step("done", "log");
  const graph = {
    nodes: [loop, body, done],
    edges: [edge("cycle", "body", "body"), edge("cycle", "done", "done")],
  };
  const items = [
    { city: "Москва", old: true },
    { city: "Омск", password: "скрытый пример" },
  ];
  const trial = rememberTrial(graph, {
    id: "loop",
    status: "ok",
    steps: [
      ...items.map((item, index) => ({
        nodeId: "cycle",
        stepId: String(index),
        simulated: false,
        value: { item, index },
      })),
      { nodeId: "cycle", stepId: "2", simulated: false, value: { items } },
    ],
  });
  expect(trial?.steps.at(-1)?.value).toEqual({
    items: [{ city: "Москва", old: true }, { city: "Омск" }],
  });
  const ui = inspect(graph, body);
  expect(ui.container.innerHTML).not.toMatch(/password|скрытый пример|item\.old/);
  expect(ui.button(/Вставить Номер элемента · index .*Число · 1/)).toBeTruthy();
  fireEvent.click(ui.button(/Вставить item\.city .*Омск/));
  expect(ui.container.querySelector("output")?.textContent).toContain("Омск");
  fireEvent.click(ui.button("Применить вход"));
  expect(
    resolveInputs(ui.changes[0]?.inputs ?? {}, {
      id: "new",
      fields: { cycle: { index: 0, item: { city: "Тула" } } },
    }),
  ).toEqual({ text: "Тула" });
  ui.unmount();
  const after = inspect(graph, done);
  expect(after.button(/Вставить Элементы списка · items /)).toBeTruthy();
  act(() => {
    rememberTrial(graph, {
      id: "empty",
      status: "ok",
      steps: [{ nodeId: "cycle", stepId: "0", simulated: false, value: { items: [] } }],
    });
  });
  expect(after.queryByRole("button", { name: /Вставить Элемент · item / })).toBeNull();
  expect(after.container.innerHTML).not.toContain("Омск");
});

test("поздний null объединения не затирает победителя, обычный null остаётся значением", () => {
  const join = { ...step("join", "join"), config: { mode: "first" } };
  const result = step("result");
  const graph = graphFor(result);
  graph.nodes.unshift(join);
  graph.edges.unshift(edge("join", "start"));
  const value = { values: [{ branch: { text: "Ответ", token: "скрыто" } }], failed: [] };
  const trial = rememberTrial(graph, {
    id: "join",
    status: "ok",
    steps: [
      { nodeId: "join", stepId: "0", simulated: false, value },
      { nodeId: "join", stepId: "1", simulated: false, value: null },
      { nodeId: "start", stepId: "2", simulated: false, value: { old: true } },
      { nodeId: "start", stepId: "3", simulated: false, value: null },
    ],
  });
  expect(trial?.steps[1]?.value).toBeNull();
  const ui = inspect(graph, result);
  expect(ui.container.innerHTML).not.toMatch(/token|скрыто|Вставить old/);
  expect(ui.button(/Вставить Результат из шага «Заказ» · Пусто/)).toBeTruthy();
  fireEvent.click(ui.button(/Вставить values.*branch\.text .*Ответ/));
  expect(ui.container.querySelector("output")?.textContent).toContain("Ответ");
});

test("одинаковые ID в независимых схемах не открывают пробу друг друга", () => {
  const node = step("last");
  const graph = graphFor(node);
  populate(graph);
  const first = inspect(graph, node);
  expect(first.button(/Вставить buyer/)).toBeTruthy();
  first.unmount();
  const other = structuredClone(graph);
  const ui = inspect(other, other.nodes[1] ?? node);
  expect(ui.queryByLabelText("Поиск полей")).toBeNull();
  expect(ui.container.textContent).not.toContain("Север");
});

async function session(failPin = false) {
  const draft: AutomationDraft = {
    automationId: "a",
    sessionId: "s",
    draftId: "d",
    revision: 1,
    baseVersion: 2,
    definitionRevision: 2,
    title: "Заказы",
    updatedAt: 0,
    content: {
      schemaVersion: 1,
      graph: graphFor(step("Итог", "calculate")),
      settings: {},
      permissions: [],
      dependencies: [],
    },
  };
  const definition = {
    automationId: "a",
    sessionId: "s",
    draftId: "d",
    currentVersion: 2,
    revision: 2,
    state: "active",
    title: "Заказы",
    createdAt: 0,
    updatedAt: 0,
  };
  const requests: AutomationDebugCommand[] = [];
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/events")) return new Response(new ReadableStream());
      if (path.endsWith("/automations")) return Response.json({ seq: 2, items: [definition] });
      if (path.endsWith("/runs")) return Response.json({ runs: [] });
      if (path.endsWith("/catalog")) return Response.json({ items: [] });
      if (path.endsWith("/a"))
        return Response.json({ definition, draft, published: draft.content });
      if (path.endsWith("/debug")) {
        const command = JSON.parse(String(init.body));
        requests.push(command);
        if (failPin && command.action === "pin")
          return Response.json({ error: "changed" }, { status: 409 });
        const value =
          command.draftRevision === undefined
            ? { liveOnly: 73 }
            : {
                ...order,
                password: "hidden1",
                metadata: { api_key: "hidden2", visible: false },
                auth: "Bearer hidden3",
                chat_id: "hidden4",
                other: "[redacted]",
                owner: { kind: "recipient", ref: "hidden5" },
                headers: { cookie: "hidden6" },
              };
        return Response.json({
          id: "test",
          status: command.action === "exit" ? "cancelled" : "ok",
          steps: [{ nodeId: "start", stepId: "1", value, simulated: false }],
        });
      }
      throw Error("unexpected");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  await store.select("a");
  await store.sync();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={(tools) => <Debugger {...tools} />} />,
  );
  const button = (name: string | RegExp) => ui.getByRole("button", { name });
  fireEvent.click(await ui.findByRole("button", { name: "Настроить Итог" }));
  return {
    ...ui,
    button,
    requests,
    close: () => {
      ui.unmount();
      store.dispose();
    },
  };
}

test("серверная проба, безопасное повторное использование входа и общая отмена", async () => {
  const ui = await session();
  try {
    const example = ui.getByLabelText("Поля примера в JSON без секретов");
    fireEvent.input(example, { target: { value: '{"password":"test"}' } });
    expect(ui.button("Пройти схему").hasAttribute("disabled")).toBe(true);
    fireEvent.input(example, { target: { value: JSON.stringify(order) } });
    fireEvent.click(ui.button("Пройти схему"));
    await ui.findByText(/Проба завершена/);
    const summary = ui.getByText(/start · Выполнено на примере/);
    expect(summary.parentElement?.querySelector("pre")).toBeNull();
    fireEvent.click(summary);
    await ui.findByText(/"buyer": "Север"/);
    fireEvent.click(ui.button(/Просмотреть metadata из/));
    expect(ui.container.innerHTML).not.toMatch(
      /password|api_key|hidden[1-6]|redacted|chat_id|headers/,
    );
    expect(ui.container.querySelector(".ae-field-info")?.textContent).toContain("visible");
    fireEvent.click(ui.button("Сохранить вход пробы"));
    await ui.findByText(/Результат шага закреплён/);
    fireEvent.click(ui.button("Закрыть пробу"));
    const choice = await ui.findByLabelText("Вход пробы");
    fireEvent.change(choice, { target: { value: "pin:start" } });
    fireEvent.click(ui.button("Пройти схему"));
    await ui.findByText(/Проба завершена/);
    expect(ui.requests[1]).toMatchObject({
      action: "pin",
      id: "test",
      target: "start",
      draftRevision: 1,
    });
    expect(ui.requests[3]).toMatchObject({ action: "run", sample: "start", source: "start" });
    expect(ui.requests[3]?.input).toBeUndefined();
    fireEvent.click(ui.button(/Вставить Сумма/));
    fireEvent.click(ui.button("Применить вход"));
    expect((ui.getByLabelText("Поле") as HTMLTextAreaElement).value).toBe("amount");
    fireEvent.click(ui.button("Отменить"));
    expect(ui.queryByLabelText("Поле")).toBeNull();
    fireEvent.click(ui.button("Повторить"));
    expect((ui.getByLabelText("Поле") as HTMLTextAreaElement).value).toBe("amount");
    expect(ui.container.querySelector("output")?.textContent).toContain("720000");
    await act(async () => {});
  } finally {
    ui.close();
  }
});

test("проба опубликованной версии не попадает в список полей черновика", async () => {
  const ui = await session();
  try {
    fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "live" } });
    fireEvent.click(ui.button("Пройти схему"));
    await ui.findByText(/Проба завершена/);
    expect(ui.queryByRole("button", { name: /Вставить liveOnly/ })).toBeNull();
    fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "draft" } });
    expect(ui.container.innerHTML).not.toContain("liveOnly");
  } finally {
    ui.close();
  }
});

for (const fail of [false, true]) {
  test(`сохранение своего входа проверяет только источник и освобождает пробу · ошибка ${fail}`, async () => {
    const ui = await session(fail);
    try {
      fireEvent.input(ui.getByLabelText("Поля примера в JSON без секретов"), {
        target: { value: JSON.stringify(order) },
      });
      fireEvent.click(ui.button("Сохранить вход пробы"));
      await ui.findByText(fail ? /Сервер не подтвердил/ : /Вход сохранён и выбран/);
      expect(ui.requests).toEqual([
        {
          action: "block",
          version: 2,
          draftRevision: 1,
          target: "start",
          source: "start",
          input: { id: "example", fields: order },
        },
        { action: "pin", version: 2, draftRevision: 1, id: "test", target: "start" },
        { action: "exit", version: 2, draftRevision: 1, id: "test" },
      ]);
      expect((ui.getByLabelText("Вход пробы") as HTMLSelectElement).value).toBe(
        fail ? "" : "pin:start",
      );
      expect(localStorage.getItem('luna.layout.["s","a"]') ?? "").not.toContain("720000");
      if (fail) expect(ui.queryByRole("button", { name: /Вставить Сумма/ })).toBeNull();
      else expect(ui.button(/Вставить Сумма/)).toBeTruthy();
    } finally {
      ui.close();
    }
  });
}
