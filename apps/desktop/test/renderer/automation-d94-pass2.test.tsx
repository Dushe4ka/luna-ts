/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type { AutomationCard, AutomationGraph, AutomationNode } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { fireEvent, render, within } from "@testing-library/react";
import { automationCatalog } from "../../../../packages/core/src/automation/catalog.ts";
import { resolveInputs } from "../../../../packages/core/src/automation/expressions.ts";
import { AutomationEditor } from "../../src/renderer/src/views/automation/Editor.tsx";
import { Inspector } from "../../src/renderer/src/views/automation/Inspector.tsx";
import { templates } from "../../src/renderer/src/views/automation/ScenarioTemplates.tsx";
import { rememberTrial } from "../../src/renderer/src/views/automation/trialData.ts";
import { withDom } from "./setup.ts";

withDom();

const cards: AutomationCard[] = [...automationCatalog().values()].map((c) => ({
  type: c.type,
  version: c.version,
  title: c.title,
  category: c.category,
  requires: [...c.requires],
  ports: [...c.ports],
  trigger: !!c.trigger,
}));
function step(type: string, config: AutomationNode["config"] = {}): AutomationNode {
  return { type, nodeId: type, version: 1, inputs: {}, config };
}
function edge(from: string, to: string, port = "out") {
  return { from: { nodeId: from, port }, to: { nodeId: to, port: "in" } };
}
function inspector(node: AutomationNode, graph: AutomationGraph, connect = (_port: string) => {}) {
  const noop = () => {};
  return (
    <Inspector
      node={node}
      graph={graph}
      cards={cards}
      connect={connect}
      append={noop}
      change={noop}
      remove={noop}
      disconnect={noop}
      insert={noop}
    />
  );
}

for (const node of [
  step("if"),
  step("switch", { cases: ["a", "b"] }),
  step("loop", { kind: "until" }),
]) {
  test(`В инспекторе доступно визуальное условие для ${node.type}`, () => {
    const ui = render(
      inspector(node, {
        nodes: [step("calculate"), node],
        edges: [edge("calculate", node.nodeId)],
      }),
    );
    expect(ui.queryByRole("button", { name: "Применить условие" })).toBeTruthy();
  });
}

test("После переименования ветки связь использует текущий выход", () => {
  const before = step("parallel", { branches: ["a", "b"] });
  const after = step("parallel", { branches: ["east", "west"] });
  const join = step("join");
  const used: string[] = [];
  const pane = (n: AutomationNode) =>
    inspector(n, { nodes: [n, join], edges: [] }, (p) => used.push(p));
  const ui = render(pane(before));
  ui.rerender(pane(after));
  fireEvent.click(ui.getByText("Связать с шагом"));
  fireEvent.click(ui.getByText("Соединить · join"));
  expect(used).toEqual(["east"]);
});

test("После полной пробы цикла в теле остаётся доступен текущий элемент", () => {
  const loop = step("loop", { kind: "each" });
  const body = step("template");
  const graph = {
    nodes: [step("manual"), loop, body, step("log")],
    edges: [edge("manual", "loop"), edge("loop", "template", "body"), edge("loop", "log", "done")],
  };
  rememberTrial(graph, {
    id: "trial",
    status: "ok",
    steps: [
      { stepId: "1", nodeId: "loop", simulated: false, value: { item: "Москва", index: 0 } },
      { stepId: "2", nodeId: "loop", simulated: false, value: { items: ["Москва"] } },
    ],
  });
  const ui = render(inspector(body, graph));
  expect(ui.queryByRole("button", { name: /Вставить Элемент · item / })).toBeTruthy();
});

test("Новый источник MCP позволяет явно запросить действия без добавления заглушки", async () => {
  const source = {
    type: "action.office",
    title: "Офис",
    version: 1,
    category: "MCP",
    trigger: false,
    requires: ["tool", "connection"],
    ports: ["out"],
    unavailable: "Получить действия",
  };
  const calls: string[] = [];
  const method = {
    ...source,
    unavailable: undefined,
    title: "Офис · Календарь",
    type: "action.calendar",
  };
  const count = () => calls.filter((path) => path.endsWith("/catalog/refresh")).length;
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith("/events")) return new Response(new ReadableStream());
      if (path.endsWith("/automations")) return Response.json({ items: [], seq: 1 });
      if (path.endsWith("/catalog/refresh")) return Response.json({ items: [method] });
      if (path.endsWith("/catalog"))
        return Response.json({ items: [...cards, count() ? method : source] });
      return new Response(null, { status: 404 });
    },
  });
  const store = new AutomationsStore({ client, sessionId: "temporary" });
  try {
    await store.sync();
    const ui = render(<AutomationEditor store={store} draftId={null} />);
    fireEvent.click(await ui.findByRole("button", { name: "Вручную" }));
    fireEvent.click(ui.getByRole("button", { name: "Добавить шаг после «Вручную»" }));
    fireEvent.input(ui.getByRole("searchbox", { name: "Поиск блоков" }), {
      target: { value: "Офис" },
    });
    expect(calls.some((path) => path.endsWith("/catalog/refresh"))).toBe(false);
    expect(ui.getByRole("button", { name: "Добавить Офис" }).hasAttribute("disabled")).toBe(true);
    const prompt = () => fireEvent.click(ui.getByRole("button", { name: "Получить действия" }));
    prompt();
    fireEvent.click(within(ui.getByRole("alertdialog")).getByRole("button", { name: "Отмена" }));
    expect(count()).toBe(0);
    prompt();
    fireEvent.click(
      within(ui.getByRole("alertdialog")).getByRole("button", { name: "Получить действия" }),
    );
    expect(
      (await ui.findByRole("button", { name: "Добавить Офис · Календарь" })).hasAttribute(
        "disabled",
      ),
    ).toBe(false);
    expect(count()).toBe(1);
  } finally {
    store.dispose();
  }
});

test("Шаблон заявок сохраняет имя и запрос под ключом email", () => {
  const target = templates.find((t) => t.title === "Заявки с сайта")?.content.graph.nodes.at(-1);
  if (!target) throw Error("Нет шаблона заявок");
  const fields = { step1: { email: "a@example.test", name: "Мария", message: "Прайс" } };
  const row = resolveInputs(target.inputs, { id: "form", fields });
  expect(row.key).toBe(fields.step1.email);
  expect(JSON.stringify(row.value)).toContain(fields.step1.message);
  expect(JSON.stringify(row.value)).toContain(fields.step1.name);
});

for (const mode of ["first", "all"]) {
  test(`Результат объединения ${mode} остаётся в выборе полей после полной пробы`, () => {
    const join = step("join", { mode });
    const log = step("log", { text: "ok" });
    const graph = {
      nodes: [
        step("manual"),
        step("parallel", { branches: ["a", "b"] }),
        step("template"),
        step("calculate"),
        join,
        log,
      ],
      edges: [
        edge("manual", "parallel"),
        edge("parallel", "template", "a"),
        edge("parallel", "calculate", "b"),
        edge("template", "join"),
        edge("calculate", "join"),
        edge("join", "log"),
      ],
    };
    const result = { values: [{ template: { text: "A" } }], failed: [] };
    const arrivals = mode === "first" ? [result, null] : [null, result];
    rememberTrial(graph, {
      id: "parallel",
      status: "ok",
      steps: arrivals.map((value, i) => ({
        nodeId: "join",
        stepId: String(i),
        simulated: false,
        value,
      })),
    });
    const ui = render(inspector(log, graph));
    expect(ui.queryByRole("button", { name: /Вставить values из шага/ })).toBeTruthy();
  });
}

for (const type of ["ai", "model"]) {
  test(`В конце старой схемы с ${type}@1 можно добавить следующий шаг`, () => {
    const target = step(type, { prompt: "Тест" });
    const ui = render(
      inspector(target, {
        nodes: [step("manual"), target],
        edges: [edge("manual", type)],
      }),
    );
    expect(ui.queryAllByRole("button", { name: /^Добавить в ветку / }).length).toBeGreaterThan(0);
    expect(target.type).toBe(type);
  });
}
