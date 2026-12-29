/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type {
  AutomationCard,
  AutomationGraph,
  AutomationNode,
  AutomationSave,
} from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { fireEvent, render, within } from "@testing-library/react";
import { automationCatalog } from "../../../../packages/core/src/automation/catalog.ts";
import { AutomationEditor } from "../../src/renderer/src/views/automation/Editor.tsx";
import { stepsOf } from "../../src/renderer/src/views/automation/flow.ts";
import { templates } from "../../src/renderer/src/views/automation/ScenarioTemplates.tsx";
import { withDom } from "./setup.ts";

withDom();

const cards: AutomationCard[] = [...automationCatalog().values()].map((c) => ({
  type: c.type,
  title: c.title,
  version: c.version,
  category: c.category,
  trigger: !!c.trigger,
  ports: [...c.ports],
  requires: [...c.requires],
}));

async function editor(extra: AutomationCard[] = []) {
  const requests: string[] = [];
  const writes: AutomationSave[] = [];
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path.endsWith("/events")) return new Response(new ReadableStream());
      if (path.endsWith("/automations")) return Response.json({ items: [], seq: 1 });
      if (path.endsWith("/catalog")) return Response.json({ items: [...cards, ...extra] });
      if (path.endsWith("/drafts")) writes.push(JSON.parse(String(init.body)));
      // Ответ потерян, редактор должен сохранить граф и не пытаться публиковать его.
      return new Response(null, { status: 503 });
    },
  });
  const store = new AutomationsStore({ client, sessionId: "temporary" });
  await store.sync();
  const ui = render(<AutomationEditor store={store} draftId={null} />);
  const button = (name: string) => ui.getByRole("button", { name });
  const click = (name: string) => fireEvent.click(button(name));
  await ui.findByRole("button", { name: "Вручную" });
  return {
    ui,
    button,
    click,
    requests,
    writes,
    dispose: () => {
      ui.unmount();
      store.dispose();
    },
  };
}

test("пустой сценарий, единая панель и возврат к кнопке после Escape", async () => {
  const { ui, button, click, dispose } = await editor();
  try {
    expect(ui.queryByRole("complementary")).toBeNull();
    const first = button("Выбрать событие");
    first.focus();
    fireEvent.click(first);
    const search = ui.getByRole("searchbox", { name: "Поиск блоков" });
    expect(document.activeElement).toBe(search);
    expect(ui.queryByRole("button", { name: "Добавить Если" })).toBeNull();
    fireEvent.input(search, { target: { value: "таймер" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(document.activeElement).toBe(search);
    fireEvent.keyDown(search, { key: "Escape" });
    expect(document.activeElement).toBe(first);
    click("Вручную");
    expect(ui.getByRole("complementary").getAttribute("aria-label")).toBe("Выбранный шаг");
    click("Проверить");
    expect(ui.getByRole("complementary").getAttribute("aria-label")).toBe("Проверка на примере");
    click("С Луной");
    expect(ui.getByRole("complementary").getAttribute("aria-label")).toBe("С Луной");
    click("Добавить источник");
    expect(ui.getByRole("complementary").getAttribute("aria-label")).toBe("Каталог блоков");
    click("Закрыть");
    expect(ui.queryByRole("complementary")).toBeNull();
  } finally {
    dispose();
  }
});

test("шаблон заполняет только черновик, замена отменяется, публикаций нет", async () => {
  const { ui, click, requests, dispose } = await editor();
  try {
    const example = templates[0];
    if (!example) throw Error("Нет шаблонов");
    const choose = () => {
      click("Выбрать из шаблонов");
      fireEvent.click(within(ui.getByRole("complementary")).getByText(example.title));
    };
    choose();
    const title = ui.getByLabelText("Название сценария") as HTMLInputElement;
    expect(title.value).toBe(example.title);
    expect(ui.queryByRole("complementary")).toBeNull();
    click("Отменить");
    expect(title.value).toBe("Новый сценарий");
    click("Вручную");
    fireEvent.click(ui.getByText("Шаблоны"));
    fireEvent.click(within(ui.getByRole("complementary")).getByText(example.title));
    expect(ui.getByRole("alertdialog")).toBeTruthy();
    click("Отмена");
    expect(ui.getByRole("button", { name: "Настроить Вручную" })).toBeTruthy();
    expect(requests.some((path) => /drafts|publish|debug/.test(path))).toBeFalse();
  } finally {
    dispose();
  }
});

test("поиск в каталоге находит плагины и MCP без вызова инструментов", async () => {
  const dynamic = { version: 1, trigger: false, ports: ["out"], requires: ["tool", "connection"] };
  const { ui, click, button, requests, dispose } = await editor([
    { ...dynamic, type: "action.a", title: "Офис · Итог", category: "Мои плагины" },
    {
      ...dynamic,
      type: "action.b",
      title: "База · Продажи",
      category: "MCP",
      unavailable: "Получить действия",
    },
    { ...dynamic, type: "model", title: "Запрос к модели", category: "Luna и ИИ" },
  ]);
  try {
    click("Вручную");
    click("Добавить шаг после «Вручную»");
    const count = requests.length;
    const search = (value: string) =>
      fireEvent.input(ui.getByRole("searchbox", { name: "Поиск блоков" }), { target: { value } });
    search("продажи");
    expect(button("Добавить База · Продажи").hasAttribute("disabled")).toBeTrue();
    search("плагины");
    expect(ui.queryByRole("button", { name: "Добавить База · Продажи" })).toBeNull();
    expect(button("Добавить Офис · Итог")).toBeTruthy();
    search("модели");
    expect(ui.getAllByRole("button", { name: "Добавить Запрос к модели" })).toHaveLength(1);
    expect(requests.length).toBe(count);
  } finally {
    dispose();
  }
});

test("согласование без формы · все четыре выхода добавляют шаги в свои ветки", async () => {
  const { ui, click, writes, dispose } = await editor();
  try {
    click("Вручную");
    click("Добавить шаг после «Вручную»");
    click("Добавить Согласование");
    const labels = ["Согласовано", "Отклонено", "Срок истёк", "Ошибка"];
    for (const [i, label] of labels.entries()) {
      click(i % 2 ? "Шаги" : "Схема");
      click(`Добавить шаг после «Согласование» · ${label}`);
      expect(ui.getByRole("complementary").textContent).toContain(label);
      click("Добавить Записать в журнал");
    }
    click("Сохранить черновик");
    await ui.findByText(/Черновик не сохранён/);
    const graph = writes[0]?.content.graph;
    const approval = graph?.nodes.find((n) => n.type === "approval");
    expect(approval).toBeDefined();
    expect(
      graph?.edges.filter((e) => e.from.nodeId === approval?.nodeId).map((e) => e.from.port),
    ).toEqual(["approved", "rejected", "timeout", "error"]);
  } finally {
    dispose();
  }
});

test("обход схемы не дублирует объединение, учитывает порядок портов и другие источники", () => {
  const node = (nodeId: string, type: string): AutomationNode => ({
    nodeId,
    type,
    version: 1,
    config: {},
    inputs: {},
  });
  const link = (a: string, b: string, port = "out") => ({
    from: { nodeId: a, port },
    to: { nodeId: b, port: "in" },
  });
  const graph: AutomationGraph = {
    nodes: [
      node("join", "join"),
      node("start", "manual"),
      node("test", "if"),
      node("b", "log"),
      node("a", "log"),
      node("second", "file"),
    ],
    edges: [
      link("start", "test"),
      link("test", "b", "no"),
      link("test", "a", "yes"),
      link("b", "join"),
      link("a", "join"),
    ],
  };
  const steps = stepsOf(graph, cards);
  expect(steps.map((s) => s.node.nodeId)).toEqual(["start", "test", "a", "b", "join", "second"]);
  expect(steps[4]?.indent).toBe(0);
});
