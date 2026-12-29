/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type { AutomationDraft, AutomationSave } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { automationCatalog } from "../../../../packages/core/src/automation/catalog.ts";
import {
  AutomationEditor,
  applyEdit,
  resources,
} from "../../src/renderer/src/views/automation/Editor.tsx";
import { Inspector } from "../../src/renderer/src/views/automation/Inspector.tsx";
import { Planner } from "../../src/renderer/src/views/Planner.tsx";
import { withDom } from "./setup.ts";

withDom();

const draft: AutomationDraft = {
  automationId: "a",
  draftId: "d",
  sessionId: "s",
  title: "Отчёт",
  revision: 3,
  definitionRevision: 4,
  baseVersion: 1,
  updatedAt: 0,
  content: {
    schemaVersion: 1,
    settings: { zone: "UTC" },
    dependencies: [],
    permissions: [],
    graph: {
      nodes: [
        { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
        {
          nodeId: "end",
          type: "log",
          version: 1,
          config: { extra: { nested: [1, 2] } },
          inputs: { text: { kind: "literal", value: "ok" } },
        },
      ],
      edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "end", port: "in" } }],
    },
  },
};
function fixture(off = false, current = draft, lostReplies = 0) {
  const paths: string[] = [];
  const network = { offlineAfterWrite: false, failedReads: 0 };
  const publications: unknown[] = [];
  const created = { revision: 1, title: "Новый сценарий" };
  const writes: AutomationSave[] = [];
  const definition = {
    automationId: "a",
    sessionId: "s",
    title: draft.title,
    revision: 4,
    currentVersion: 1,
    draftId: "d",
    state: "active",
    createdAt: 0,
    updatedAt: 0,
  };
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === "/health") return Response.json({ ok: true, automationsV1: true });
      if (path.endsWith("/events")) return new Response(new ReadableStream());
      if (path.endsWith("/catalog"))
        return Response.json({
          items: [...automationCatalog().values()].map((c) => ({ ...c, trigger: !!c.trigger })),
        });
      if (path.endsWith("/automations") && off)
        return Response.json({ error: "not_found" }, { status: 404 });
      if (path.endsWith("/automations") && network.offlineAfterWrite && writes.length) {
        network.failedReads++;
        return new Response(null, { status: 503 });
      }
      if (path.endsWith("/automations")) return Response.json({ seq: 1, items: [definition] });
      if (path.endsWith("/runs")) return Response.json({ runs: [] });
      if (path.endsWith("/versions")) return Response.json({ versions: [] });
      if (path.endsWith("/assist")) {
        const { message } = JSON.parse(String(init.body));
        return Response.json(
          message === "Уточни"
            ? { reply: "Уточню.", question: { question: "Как назвать?", options: ["Сводка"] } }
            : {
                reply: "Изменю часовой пояс.",
                proposal: {
                  title: current.title,
                  changes: ["Изменить часовой пояс"],
                  content: { ...current.content, settings: { zone: "Europe/Moscow" } },
                },
              },
        );
      }
      if (path.endsWith("/validate"))
        return Response.json({
          valid: true,
          issues: [],
          steps: current.content.graph.nodes.map((n) => n.nodeId),
          requirements: ["read", "write", "network"],
        });
      if (path.endsWith("/publish")) {
        publications.push(JSON.parse(String(init.body)));
        return Response.json({
          automationId: "a",
          sessionId: "s",
          title: current.title,
          revision: 5,
          version: 2,
          grantId: "g",
          createdAt: 1,
        });
      }
      if (path.endsWith("/new")) {
        const saved = writes[0];
        return Response.json({
          definition: {
            ...definition,
            automationId: "new",
            draftId: "fresh",
            currentVersion: 0,
            revision: 1,
            state: "draft",
          },
          draft: {
            ...draft,
            ...created,
            content: saved?.content,
            automationId: "new",
            draftId: "fresh",
            baseVersion: 0,
            definitionRevision: 1,
          },
          published: null,
        });
      }
      if (path.endsWith("/drafts")) {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        if (writes.length <= lostReplies) throw new TypeError("Ответ потерян");
        return Response.json({
          ...draft,
          automationId: "new",
          draftId: "fresh",
          title: body.title,
          content: body.content,
          revision: 1,
          definitionRevision: 1,
          baseVersion: 0,
        });
      }
      if (path.endsWith("/drafts/d")) {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        if (writes.length <= lostReplies) throw new TypeError("Ответ потерян");
        return Response.json({ ...draft, content: body.content, revision: 4 });
      }
      return Response.json({ definition, draft: current, published: null });
    },
  });
  return {
    publications,
    network,
    created,
    client,
    store: new AutomationsStore({ client, sessionId: "s" }),
    paths,
    writes,
  };
}

test("вставка между шагами, ветка с клавиатуры, конструктор сохраняет поля и связи", async () => {
  const { store, paths, writes } = fixture();
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  const click = (name: string) => fireEvent.click(v.getByRole("button", { name }));
  fireEvent.click(await v.findByRole("button", { name: "Вставить между start и end" }));
  const search = await v.findByRole("searchbox");
  const before = paths.length;
  fireEvent.input(search, { target: { value: "   " } });
  fireEvent.input(search, { target: { value: "условие" } });
  expect(v.queryByRole("button", { name: "Добавить Подождать" })).toBeNull();
  const connectionStartsOnSearch = paths.length - before;
  click("Добавить Если");
  expect(document.activeElement).toBe(v.getByRole("button", { name: "Настроить Если" }));
  const port = v.getByRole("button", { name: "Добавить в ветку Нет" });
  port.focus();
  fireEvent.keyDown(port, { key: "Enter" });
  click("Добавить Подождать");
  click("Конструктор");
  click("Схема");
  click("Сохранить черновик");
  await v.findByText("Черновик сохранён");
  const save = writes[0];
  if (!save) throw new Error("Нет записи");
  expect(save).toMatchObject({ expectedRevision: 4, expectedDraftRevision: 3, baseVersion: 1 });
  const { nodes, edges } = save.content.graph;
  const branch = nodes.find((n) => n.type === "if")?.nodeId;
  const wait = nodes.find((n) => n.type === "wait")?.nodeId;
  const lostEdges = [
    ["start", "out", branch],
    [branch, "yes", "end"],
    [branch, "no", wait],
  ].filter(
    ([a, p, b]) =>
      !edges.some((e) => e.from.nodeId === a && e.from.port === p && e.to.nodeId === b),
  ).length;
  const lostFields = Number(
    JSON.stringify(nodes.find((n) => n.nodeId === "end")) !==
      JSON.stringify(draft.content.graph.nodes[1]),
  );
  expect([lostEdges, lostFields, connectionStartsOnSearch]).toEqual([0, 0, 0]);
  v.unmount();
  store.dispose();
});

test("после сохранения правки Луны доступны статус и отмена, пока нет новых правок", async () => {
  const { store, writes } = fixture();
  await store.sync();
  await store.select("a");
  const ui = render(<AutomationEditor store={store} draftId="d" />);
  const click = (name: string) => fireEvent.click(ui.getByRole("button", { name }));
  click("С Луной");
  fireEvent.input(ui.getByLabelText("Сообщение Луне"), { target: { value: "Смени пояс" } });
  click("Отправить");
  await ui.findByText("Применить");
  click("Применить");
  click("Сохранить черновик");
  await ui.findByText("Черновик сохранён");
  expect(writes[0]?.content.settings.zone).toBe("Europe/Moscow");
  expect(ui.getByText("Применено к черновику")).toBeTruthy();
  const title = ui.getByLabelText("Название сценария");
  fireEvent.input(title, { target: { value: "Другое имя" } });
  expect(ui.queryByLabelText("Отменить изменения Луны")).toBeNull();
  expect(ui.getByText("Черновик изменён")).toBeTruthy();
  click("Отменить");
  click("Отменить изменения Луны");
  expect(ui.getByText("Изменения отменены")).toBeTruthy();
  click("Сохранить черновик");
  await ui.findByText("Черновик сохранён");
  expect(writes[1]?.content).toEqual(draft.content);
  ui.unmount();
  store.dispose();
});

test("новая ревизия без правок делает вопрос Луны устаревшим", async () => {
  const { store, paths } = fixture();
  await store.sync();
  await store.select("a");
  const ui = render(<AutomationEditor store={store} draftId="d" />);
  const click = (name: string) => fireEvent.click(ui.getByRole("button", { name }));
  click("С Луной");
  fireEvent.input(ui.getByLabelText("Сообщение Луне"), { target: { value: "Уточни" } });
  click("Отправить");
  const answer = await ui.findByLabelText("Свой ответ");
  fireEvent.input(answer, { target: { value: "Сводка" } });
  click("Сохранить черновик");
  await ui.findByText("Черновик сохранён");
  expect(ui.getByText(/Вопрос устарел/)).toBeTruthy();
  fireEvent.keyDown(answer, { key: "Enter" });
  expect(paths.filter((p) => p.endsWith("/assist"))).toHaveLength(1);
  ui.unmount();
  store.dispose();
});

test("неверный индекс вставки не меняет граф", () => {
  expect(
    applyEdit(draft, {
      kind: "insert",
      node: { type: "log", version: 1, inputs: {}, config: {}, nodeId: "new" },
      edge: 2,
    }),
  ).toBe(draft);
});

for (const off of [true, false])
  test(`Planner проверяет список, 404 скрывает редактор · ${off}`, async () => {
    const { client, paths, writes } = fixture(off);
    client.planner = async () => ({ tasks: [], history: [] });
    const v = render(
      <Planner
        client={client}
        sessionId="s"
        onClose={() => {}}
        onAsk={() => {}}
        onOpenChat={() => {}}
      />,
    );
    await act(async () => {});
    expect(paths).toContain("/sessions/s/automations");
    const open = v.queryByRole("button", { name: "Новый сценарий" });
    if (off) {
      expect(open).toBeNull();
      expect(paths.some((p) => p.endsWith("/catalog"))).toBe(false);
      return;
    }
    if (!open) throw new Error("Нет редактора");
    fireEvent.click(open);
    fireEvent.click(await v.findByText("Добавить первый блок"));
    const search = await v.findByRole("searchbox");
    fireEvent.input(search, { target: { value: "   " } });
    for (const name of ["Каждые", "Через", "По расписанию"])
      expect(v.getByRole("button", { name: `Добавить ${name}` }).hasAttribute("disabled")).toBe(
        false,
      );
    fireEvent.click(v.getByRole("button", { name: "Избранное · Через" }));
    fireEvent.change(v.getByLabelText("Категория"), { target: { value: "stars" } });
    expect(v.queryByRole("button", { name: "Добавить Каждые" })).toBeNull();
    fireEvent.click(v.getByRole("button", { name: "Добавить Через" }));
    expect((v.getByLabelText("Время в секундах") as HTMLInputElement).value).toBe("60");
    fireEvent.click(v.getByText("Отменить"));
    expect(v.getByText("Добавить первый блок")).toBeTruthy();
    fireEvent.click(v.getByText("Повторить"));
    const seconds = v.getByLabelText("Время в секундах");
    fireEvent.input(seconds, { target: { value: "-1" } });
    fireEvent.click(v.getByText("Сохранить черновик"));
    expect(writes).toHaveLength(0);
    expect(v.getByText(/Проверьте время запуска/)).toBeTruthy();
    fireEvent.input(seconds, { target: { value: "120" } });
    fireEvent.click(v.getByText("Сохранить черновик"));
    await v.findByText("Черновик сохранён");
    expect(writes[0]).toMatchObject({
      expectedRevision: 0,
      expectedDraftRevision: 0,
      baseVersion: 0,
    });
    expect(writes[0]?.content.graph.nodes[0]?.config.seconds).toBe(120);
    fireEvent.click(v.getByText("Добавить источник"));
    fireEvent.change(v.getByLabelText("Категория"), { target: { value: "recent" } });
    expect(v.getByRole("button", { name: "Добавить Через" })).toBeTruthy();
    expect(v.queryByRole("button", { name: "Добавить Каждые" })).toBeNull();
  });

test("связи не дублируются, цикл отклоняется, вставка сохраняет оба порта", () => {
  const edge = { from: { nodeId: "start", port: "out" }, to: { nodeId: "end", port: "in" } };
  expect(applyEdit(draft, { kind: "connect", edge })).toBe(draft);
  expect(applyEdit(draft, { kind: "connect", edge: { from: edge.to, to: edge.from } })).toBe(draft);
  const copy = structuredClone(draft);
  copy.content.graph.edges = [
    { from: { nodeId: "start", port: "special" }, to: { nodeId: "end", port: "custom" } },
  ];
  const next = applyEdit(copy, {
    kind: "insert",
    edge: 0,
    node: { type: "log", version: 1, nodeId: "middle", config: {}, inputs: {} },
  });
  expect(next.content.graph.edges.map((e) => [e.from.port, e.to.port])).toEqual([
    ["special", "in"],
    ["out", "custom"],
  ]);
  expect(copy.content.graph.nodes).toHaveLength(2);
});

test("положение сохраняется вне схемы, вложенный граф и привязки проходят через конструктор", async () => {
  const current = structuredClone(draft);
  const end = current.content.graph.nodes.at(-1);
  if (!end) throw new Error("Нет шага");
  end.config.body = JSON.parse(JSON.stringify(draft.content.graph));
  const { store, writes } = fixture(false, current);
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  const button = (name: string) => v.getByRole("button", { name });
  const last = await v.findByRole("button", { name: "Настроить Записать в журнал" });
  const x = Number.parseInt(last.parentElement?.style.left ?? "", 10);
  fireEvent.keyDown(last, { key: "ArrowRight" });
  expect(last.parentElement?.style.left).toBe(`${x + 16}px`);
  expect(localStorage.getItem('luna.layout.["s","a"]')).toContain(`"x":${x + 16}`);
  fireEvent.click(last);
  fireEvent.change(v.getByLabelText("Подстановка"), { target: { value: "field" } });
  fireEvent.input(v.getByLabelText("Поле"), { target: { value: "amount" } });
  fireEvent.click(button("Применить вход"));
  fireEvent.click(button("Открыть вложенные блоки"));
  fireEvent.click(button("Настроить Записать в журнал"));
  fireEvent.change(v.getByLabelText("Подстановка"), { target: { value: "expression" } });
  fireEvent.input(v.getByLabelText("Выражение"), { target: { value: "{{start.amount > 5}}" } });
  fireEvent.click(button("Применить вход"));
  fireEvent.click(button("К родительскому блоку"));
  fireEvent.click(button("Конструктор"));
  fireEvent.click(button("Сохранить черновик"));
  await v.findByText("Черновик сохранён");
  expect(writes[0]?.content.graph.nodes.at(-1)).toMatchObject({
    inputs: { text: { kind: "field", nodeId: "start", field: "amount" } },
    config: {
      body: {
        nodes: [
          draft.content.graph.nodes[0],
          { inputs: { text: { kind: "expression", text: "{{start.amount > 5}}" } } },
        ],
      },
    },
  });
  expect(JSON.stringify(writes)).not.toContain("positions");
  v.unmount();
  store.dispose();
});

test("новая редакция с сервера не затирает локальные правки", async () => {
  const current = structuredClone(draft);
  const { store } = fixture(false, current);
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  await v.findByRole("button", { name: "Настроить Вручную" });
  const title = v.getByLabelText("Название сценария") as HTMLInputElement;
  fireEvent.input(title, { target: { value: "Моя версия" } });
  current.revision++;
  current.title = "Из диалога";
  await act(async () => store.sync());
  expect(title.value).toBe("Моя версия");
  fireEvent.click(v.getByText("Загрузить версию сервера"));
  expect(title.value).toBe("Из диалога");
  v.unmount();
  store.dispose();
});

test("публикация показывает все ресурсы до согласия и закрепляет проверенную ревизию", async () => {
  const current = structuredClone(draft);
  current.content.permissions = [{ kind: "tool", resource: "sales.export" }];
  const configs: Record<string, Record<string, string>> = {
    read: { path: "input/a.txt" },
    write: { path: "out/b.txt" },
    csv: { path: "out/c.csv" },
    move: { path: "in/file", to: "archive/file" },
    file: { folder: "docs" },
    table: { folder: "tables" },
    web: { url: "https://example.test/report" },
    rss: { url: "https://example.test/feed" },
    notify: { target: "chat", text: "Отчёт" },
  };
  for (const [type, config] of Object.entries(configs))
    current.content.graph.nodes.push({ type, nodeId: type, version: 1, inputs: {}, config });
  const { store, publications } = fixture(false, current);
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  const review = await v.findByText("Проверить и опубликовать");
  fireEvent.click(review);
  const dialog = await v.findByRole("alertdialog");
  for (const value of [
    "sales.export",
    "input/a.txt",
    "out/b.txt",
    "out/c.csv",
    "in/file",
    "archive/file",
    "docs",
    "tables",
    "https://example.test/report",
    "https://example.test/feed",
    "чат",
  ])
    expect(dialog.textContent).toContain(value);
  fireEvent.click(v.getByText("Отмена"));
  expect(publications).toHaveLength(0);
  fireEvent.click(review);
  fireEvent.click(await v.findByText("Опубликовать"));
  await act(async () => {});
  expect(publications).toHaveLength(1);
  expect(publications[0]).toMatchObject({
    confirmed: true,
    expectedRevision: 4,
    expectedDraftRevision: 3,
    baseVersion: 1,
    automationId: "a",
  });
  v.unmount();
  store.dispose();
});

test("цикл, параллельные ветки, условие и уведомление используют поля исполнителя", async () => {
  const { store, writes } = fixture();
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  const click = (name: string) => fireEvent.click(v.getByRole("button", { name }));
  fireEvent.click(await v.findByRole("button", { name: "Настроить Вручную" }));
  await v.findByRole("button", { name: "Добавить в ветку Далее" });
  for (const [port, block] of [
    ["Далее", "Цикл"],
    ["Тело цикла", "Параллельно"],
    ["a", "Если"],
    ["Да", "Уведомить"],
  ]) {
    click(`Добавить в ветку ${port}`);
    click(`Добавить ${block}`);
    if (block === "Цикл")
      fireEvent.input(v.getByLabelText("Число повторов"), { target: { value: "3" } });
    if (block === "Если") {
      fireEvent.input(v.getByLabelText("Выражение"), { target: { value: "{{true}}" } });
      click("Применить вход");
    }
  }
  fireEvent.input(v.getByLabelText("Сообщение в чат"), { target: { value: "Итог" } });
  click("Сохранить черновик");
  await v.findByText("Черновик сохранён");
  const node = (type: string) => writes[0]?.content.graph.nodes.find((n) => n.type === type);
  expect(node("loop")?.config).toMatchObject({ kind: "repeat", count: 3 });
  expect(node("parallel")?.config.branches).toEqual(["a", "b"]);
  expect(node("if")?.inputs.condition).toMatchObject({ kind: "expression", text: "{{true}}" });
  expect(node("notify")?.config).toMatchObject({ text: "Итог", target: "chat" });
  v.unmount();
  store.dispose();
});

test("дополнительная панель получает выделение, правка идёт в общую отмену, публикации нет", async () => {
  const { store, publications } = fixture();
  await store.sync();
  await store.select("a");
  const v = render(
    <AutomationEditor
      store={store}
      draftId="d"
      renderTools={({ selectedId, apply }) =>
        selectedId && (
          <button type="button" onClick={() => apply({ kind: "remove", id: selectedId })}>
            Убрать {selectedId}
          </button>
        )
      }
    />,
  );
  fireEvent.click(await v.findByRole("button", { name: "Настроить Записать в журнал" }));
  fireEvent.click(v.getByText("Убрать end"));
  expect(v.queryByRole("button", { name: "Настроить Записать в журнал" })).toBeNull();
  fireEvent.click(v.getByRole("button", { name: "Отменить" }));
  expect(v.getByRole("button", { name: "Настроить Записать в журнал" })).toBeTruthy();
  expect(publications).toHaveLength(0);
  v.unmount();
  store.dispose();
});

test("динамический путь нельзя подтвердить под видом статического", async () => {
  const current = structuredClone(draft);
  current.content.graph.nodes.push({
    nodeId: "write",
    type: "write",
    version: 1,
    config: { path: "old.txt" },
    inputs: { path: { kind: "field", nodeId: "start", field: "path" } },
  });
  const { store, publications } = fixture(false, current);
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  fireEvent.click(await v.findByText("Проверить и опубликовать"));
  const dialog = await v.findByRole("alertdialog");
  expect(dialog.textContent).toContain("ресурс не определён");
  expect(dialog.textContent).not.toContain("old.txt");
  expect(v.getByText("Опубликовать").hasAttribute("disabled")).toBe(true);
  expect(publications).toHaveLength(0);
  v.unmount();
  store.dispose();
});

for (const draftId of [null, "d"]) {
  test(`потеря ответа при ${draftId ? "обновлении" : "создании"} сохраняет requestId для повтора`, async () => {
    // Ответ обновления тоже имеет ревизию 4. После успеха меняется только ключ.
    const { store, writes } = fixture(false, { ...draft, revision: 4 }, 1);
    await store.sync();
    if (draftId) await store.select("a");
    const ui = render(<AutomationEditor store={store} draftId={draftId} />);
    try {
      if (!draftId) {
        fireEvent.click(await ui.findByText("Добавить первый блок"));
        fireEvent.click(await ui.findByRole("button", { name: "Добавить Через" }));
      }
      const save = () => fireEvent.click(ui.getByRole("button", { name: "Сохранить черновик" }));
      save();
      await ui.findByText(/Черновик не сохранён/);
      fireEvent.click(ui.getByRole("button", { name: "Конструктор" }));
      save();
      await ui.findByText("Черновик сохранён");
      expect(writes).toHaveLength(2);
      expect(writes[0]?.requestId).toBeTruthy();
      expect(writes[1]).toEqual(writes[0]);
      if (draftId) {
        save();
        await ui.findByText("Черновик сохранён");
        expect(writes).toHaveLength(3);
        const [, retry, next] = writes;
        if (!retry || !next) throw new Error("Нет повторной записи");
        expect(next.requestId).not.toBe(retry.requestId);
        expect(next).toEqual({ ...retry, requestId: next.requestId });
      }
    } finally {
      ui.unmount();
      store.dispose();
    }
  });
}

test("правка после потери ответа заменяет ключ, возврат к прошлому телу не оживляет его", async () => {
  const { store, writes } = fixture(false, draft, 2);
  await store.sync();
  await store.select("a");
  const ui = render(<AutomationEditor store={store} draftId="d" />);
  try {
    const save = () => fireEvent.click(ui.getByRole("button", { name: "Сохранить черновик" }));
    save();
    await ui.findByText(/Черновик не сохранён/);
    fireEvent.input(ui.getByLabelText("Название сценария"), { target: { value: "Правка" } });
    save();
    await ui.findByText(/Черновик не сохранён/);
    fireEvent.click(ui.getByRole("button", { name: "Отменить" }));
    save();
    await ui.findByText("Черновик сохранён");
    expect(writes.map((body) => body.title)).toEqual([draft.title, "Правка", draft.title]);
    expect(new Set(writes.map((body) => body.requestId)).size).toBe(3);
  } finally {
    ui.unmount();
    store.dispose();
  }
});

test("обрыв после первого сохранения не скрывает тот же черновик и не повторяет запись", async () => {
  const { store, network, writes } = fixture();
  await store.sync();
  const ui = render(<AutomationEditor store={store} draftId={null} />);
  fireEvent.click(await ui.findByText("Добавить первый блок"));
  fireEvent.click(await ui.findByRole("button", { name: "Добавить Через" }));
  const title = ui.getByLabelText("Название сценария") as HTMLInputElement;
  fireEvent.input(title, { target: { value: "Локальный сценарий" } });
  network.offlineAfterWrite = true;
  fireEvent.click(ui.getByText("Сохранить черновик"));
  await waitFor(() => expect(store.getSnapshot().selectedId).toBe("new"));
  expect(title.isConnected).toBe(true);
  expect(network.failedReads).toBe(1);
  expect(title.closest("fieldset")?.disabled).toBe(false);
  expect(store.getSnapshot().connectionLost).toBe(true);
  network.offlineAfterWrite = false;
  await act(async () => store.sync());
  expect(title.isConnected).toBe(true);
  expect(title.value).toBe("Локальный сценарий");
  expect(writes).toHaveLength(1);
});

test("первое сохранение выбирает карточку, сохраняет отмену и замечает чужую правку", async () => {
  const { store, created, writes } = fixture();
  await store.sync();
  const ui = render(<AutomationEditor store={store} draftId={null} />);
  fireEvent.click(await ui.findByText("Добавить первый блок"));
  fireEvent.click(await ui.findByRole("button", { name: "Добавить Через" }));
  const title = ui.getByLabelText("Название сценария") as HTMLInputElement;
  fireEvent.input(title, { target: { value: "Мой заголовок" } });
  fireEvent.click(ui.getByText("Сохранить черновик"));
  await ui.findByText("Черновик сохранён");
  expect(store.getSnapshot().selectedId).toBe("new");
  expect(store.getSnapshot().details?.draft?.draftId).toBe("fresh");
  expect(ui.getByLabelText("Название сценария")).toBe(title);
  fireEvent.click(ui.getByText("Отменить"));
  expect(title.value).toBe("Новый сценарий");
  fireEvent.click(ui.getByText("Повторить"));
  fireEvent.input(title, { target: { value: "Локальная правка" } });
  created.title = "Из другого окна";
  created.revision++;
  await act(async () => store.sync());
  expect(title.value).toBe("Локальная правка");
  expect(ui.getByText("Сохранить черновик").hasAttribute("disabled")).toBe(true);
  expect(writes).toHaveLength(1);
  fireEvent.click(ui.getByText("Загрузить версию сервера"));
  expect(title.value).toBe(created.title);
  fireEvent.click(ui.getByText("Отменить"));
  expect(title.value).toBe("Локальная правка");
  ui.unmount();
  store.dispose();
});

test("чтение из наблюдаемой папки не требует пути и показывает маску при публикации", () => {
  const copy = structuredClone(draft);
  const { graph } = copy.content;
  const file = graph.nodes[0],
    read = graph.nodes[1];
  if (!file || !read) throw Error();
  file.type = "file";
  file.config = { folder: "inbox", pattern: "*.txt" };
  read.type = "read";
  read.inputs = {};
  read.config = { path: "old.txt" };
  const noop = () => {};
  const ui = render(
    <Inspector
      node={read}
      graph={graph}
      cards={[]}
      change={(value) => Object.assign(read, value)}
      append={noop}
      connect={noop}
      remove={noop}
      disconnect={noop}
      insert={noop}
    />,
  );
  fireEvent.change(ui.getByLabelText("Откуда взять файл"), { target: { value: file.nodeId } });
  expect(read.config).toEqual({ sourceId: file.nodeId });
  const review = resources(copy);
  expect(review.complete).toBe(true);
  expect(review.lines.join(" ")).toContain("inbox/*.txt");
  expect(review.lines.join(" ")).not.toContain("old.txt");
  expect(review.lines.join(" ")).not.toContain("включая подпапки");
  file.config.recursive = true;
  expect(resources(copy).lines.join(" ")).toContain("включая подпапки");
  ui.unmount();
});

test("ПКМ удаляет одно из двух событий, сохраняя общую ветку, отмена возвращает связь", async () => {
  const copy = structuredClone(draft);
  copy.content.graph.nodes.push({
    nodeId: "signal",
    type: "signal",
    version: 1,
    config: {},
    inputs: {},
  });
  copy.content.graph.edges.push({
    from: { nodeId: "signal", port: "out" },
    to: { nodeId: "end", port: "in" },
  });
  const { store, publications, writes } = fixture(false, copy);
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  try {
    const start = await v.findByRole("button", { name: "Настроить Вручную" });
    const end = v.getByRole("button", { name: "Настроить Записать в журнал" });
    fireEvent.click(end);
    expect(fireEvent.contextMenu(start, { clientX: 800, clientY: 600 })).toBe(false);
    expect(v.getByRole("menu", { name: "Действия с блоком «Вручную»" })).toBeTruthy();
    const configure = v.getByRole("menuitem", { name: "Настроить" });
    expect(document.activeElement).toBe(configure);
    fireEvent.keyDown(configure, { key: "ArrowUp" });
    const remove = v.getByRole("menuitem", { name: "Удалить шаг" });
    expect(document.activeElement).toBe(remove);
    fireEvent.click(remove);
    expect(v.queryByRole("menu")).toBeNull();
    expect(start.isConnected).toBe(false);
    expect(end.isConnected).toBe(true);
    expect(v.getByRole("button", { name: "Настроить Сигнал программы" })).toBeTruthy();
    expect(v.getByRole("button", { name: "Вставить между signal и end" })).toBeTruthy();
    expect(v.queryByRole("button", { name: "Вставить между start и end" })).toBeNull();
    const restore = v.getByRole("button", { name: "Вернуть" });
    expect(document.activeElement).toBe(restore);
    fireEvent.click(restore);
    expect(document.activeElement).toBe(v.getByRole("button", { name: "Настроить Вручную" }));
    expect(v.getByRole("button", { name: "Вставить между start и end" })).toBeTruthy();
    fireEvent.click(v.getByRole("button", { name: "Повторить" }));
    expect(v.queryByRole("button", { name: "Настроить Вручную" })).toBeNull();
    fireEvent.click(v.getByRole("button", { name: "Отменить" }));
    expect(v.getByRole("button", { name: "Настроить Вручную" })).toBeTruthy();
    expect(publications).toHaveLength(0);
    expect(writes).toHaveLength(0);
  } finally {
    v.unmount();
    store.dispose();
  }
});

test("клавиши действуют на блок с фокусом, последнее событие можно вернуть с пустого холста", async () => {
  const { store } = fixture();
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  try {
    const start = await v.findByRole("button", { name: "Настроить Вручную" });
    const end = v.getByRole("button", { name: "Настроить Записать в журнал" });
    fireEvent.click(start, { detail: 1 });
    expect(document.activeElement).toBe(start);
    fireEvent.keyDown(start, { key: "F10", shiftKey: true });
    fireEvent.keyDown(v.getByRole("menuitem", { name: "Настроить" }), { key: "Escape" });
    expect(v.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(start);
    expect(v.getByRole("complementary", { name: "Выбранный шаг" })).toBeTruthy();
    fireEvent.keyDown(start, { key: "F2" });
    const name = v.getByLabelText("Название шага");
    expect(document.activeElement).toBe(name);
    fireEvent.keyDown(name, { key: "Delete" });
    fireEvent.keyDown(name, { key: "Backspace" });
    expect(start.isConnected).toBe(true);
    fireEvent.click(end, { detail: 1 });
    expect(document.activeElement).toBe(end);
    fireEvent.keyDown(end, { key: "Delete" });
    expect(end.isConnected).toBe(false);
    fireEvent.click(start, { detail: 1 });
    expect(document.activeElement).toBe(start);
    fireEvent.keyDown(start, { key: "Backspace" });
    expect(v.getByRole("button", { name: "Выбрать событие" })).toBeTruthy();
    fireEvent.keyDown(v.getByRole("button", { name: "Вернуть" }), { key: "z", metaKey: true });
    expect(document.activeElement).toBe(v.getByRole("button", { name: "Настроить Вручную" }));
    expect(v.queryByRole("button", { name: "Настроить Записать в журнал" })).toBeNull();
  } finally {
    v.unmount();
    store.dispose();
  }
});

test("настройки по умолчанию у блока, смена режима не пересоздаёт форму и не пишет в сценарий", async () => {
  localStorage.removeItem("luna.automation.inspector");
  const { store, writes, publications } = fixture();
  await store.sync();
  await store.select("a");
  const open = () => render(<AutomationEditor store={store} draftId="d" />);
  const v = open();
  try {
    const click = (name: string) => fireEvent.click(v.getByRole("button", { name }));
    const step = await v.findByRole("button", { name: "Настроить Вручную" });
    fireEvent.click(step, { detail: 1 });
    expect(v.getByRole("button", { name: "Настройки у блока" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    const input = v.getByLabelText("Название шага");
    expect(input.closest(".ae-compact")).toBeTruthy();
    fireEvent.input(input, { target: { value: "Запустить обработку" } });
    click("Все настройки справа");
    expect(input.isConnected).toBe(true);
    expect(input.closest(".ae-compact")).toBeNull();
    expect((input as HTMLInputElement).value).toBe("Запустить обработку");
    click("Отменить");
    expect((input as HTMLInputElement).value).toBe("");
    click("Закрыть настройки шага");
    v.unmount();
    const next = open();
    fireEvent.click(await next.findByRole("button", { name: "Настроить Вручную" }));
    expect(
      next.getByRole("button", { name: "Настройки справа" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(next.queryByRole("button", { name: "Все настройки справа" })).toBeNull();
    fireEvent.click(next.getByRole("button", { name: "Настройки у блока" }));
    expect(next.getByLabelText("Название шага").closest(".ae-compact")).toBeTruthy();
    expect(writes).toHaveLength(0);
    expect(publications).toHaveLength(0);
    next.unmount();
  } finally {
    v.unmount();
    store.dispose();
    localStorage.removeItem("luna.automation.inspector");
  }
});

test("смена события после удаления сохраняет целевую ветку и идентификатор, отмена возвращает исходный шаг", async () => {
  const { store, writes } = fixture();
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  try {
    const step = await v.findByRole("button", { name: "Настроить Вручную" });
    fireEvent.keyDown(step, { key: "Delete" });
    const choose = await v.findByRole("button", { name: "Выбрать событие" });
    fireEvent.click(v.getByRole("button", { name: "Сохранить черновик" }));
    expect(v.getByText(/Выберите событие или верните/)).toBeTruthy();
    expect(writes).toHaveLength(0);
    fireEvent.click(choose);
    const input = await v.findByRole("searchbox");
    fireEvent.input(input, { target: { value: "Сигнал программы" } });
    fireEvent.click(v.getByRole("button", { name: "Добавить Сигнал программы" }));
    expect(v.getByRole("button", { name: "Настроить Сигнал программы" }).dataset.nodeId).toBe(
      "start",
    );
    expect(document.activeElement).toBe(
      v.getByRole("button", { name: "Настроить Сигнал программы" }),
    );
    const click = (name: string) => fireEvent.click(v.getByRole("button", { name }));
    click("Отменить");
    expect(v.queryByLabelText("Название шага")).toBeNull();
    expect(v.getByRole("button", { name: "Выбрать событие" })).toBeTruthy();
    click("Отменить");
    expect(v.getByRole("button", { name: "Настроить Вручную" })).toBeTruthy();
    click("Повторить");
    click("Повторить");
    click("Сохранить черновик");
    await v.findByText("Черновик сохранён");
    expect(writes[0]?.content.graph.edges).toEqual(draft.content.graph.edges);
    expect(writes[0]?.content.graph.nodes.map((n) => n.type)).toEqual(["signal", "log"]);
    expect(writes[0]?.content.graph.nodes[1]).toEqual(draft.content.graph.nodes[1]);
  } finally {
    v.unmount();
    store.dispose();
  }
});

test("удаление паузы восстанавливает исходную связь и порт, развилки автоматически не объединяются", () => {
  const wait = { nodeId: "pause", type: "wait", version: 1, inputs: {}, config: { seconds: 15 } };
  const copy = structuredClone(draft);
  const first = copy.content.graph.edges[0];
  if (!first) throw new Error("Нет связи");
  first.from.port = "yes";
  const next = applyEdit(copy, { kind: "insert", edge: 0, node: wait });
  expect(applyEdit(next, { kind: "remove", id: "pause" })).toEqual(copy);
  const split = applyEdit(next, {
    kind: "connect",
    edge: { from: { nodeId: "pause", port: "error" }, to: first.to },
  });
  expect(applyEdit(split, { kind: "remove", id: "pause" }).content.graph.edges).toEqual([]);
});

test("удаление события и паузы по очереди сохраняет связь при замене события", async () => {
  const current = applyEdit(draft, {
    kind: "insert",
    edge: 0,
    node: { nodeId: "wait", version: 1, type: "wait", inputs: {}, config: { seconds: 10 } },
  });
  const { store, writes } = fixture(false, current);
  await store.sync();
  await store.select("a");
  const v = render(<AutomationEditor store={store} draftId="d" />);
  const button = (name: string) => v.getByRole("button", { name });
  try {
    const start = await v.findByRole("button", { name: "Настроить Вручную" });
    fireEvent.keyDown(start, { key: "Delete" });
    fireEvent.keyDown(button("Настроить Подождать"), { key: "Delete" });
    fireEvent.click(button("Выбрать событие"));
    fireEvent.input(await v.findByRole("searchbox"), { target: { value: "Сигнал программы" } });
    fireEvent.click(button("Добавить Сигнал программы"));
    fireEvent.click(button("Сохранить черновик"));
    await v.findByText("Черновик сохранён");
    expect(writes[0]?.content.graph.edges).toEqual(draft.content.graph.edges);
  } finally {
    v.unmount();
    store.dispose();
  }
});

test("внешняя доставка из вложенного блока видна до публикации, удалённый чат блокирует публикацию", () => {
  const external = { revision: "a".repeat(64), recipients: ["chat_11_work"] };
  const target = new Map([["chat_11_work", "Отчёты"]]);
  const candidate = { ...draft, sessionId: "auto_project" };
  const result = resources(candidate, target, external);
  expect(result.lines).toContain("Уведомление в Telegram · Отчёты");
  expect(result.complete).toBeTrue();
  expect(resources(candidate, new Map(), external).complete).toBeFalse();
});
