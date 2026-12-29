/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type { AutomationDraft } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { fireEvent, render } from "@testing-library/react";
import type { EditorTools } from "../../src/renderer/src/views/automation/Editor.tsx";
import { Library } from "../../src/renderer/src/views/automation/Library.tsx";
import { withDom } from "./setup.ts";

withDom();
const ref = (version: number) => ({
  blockId: "report",
  version,
  digest: String(version).repeat(64),
});
const draft: AutomationDraft = {
  automationId: "a0",
  draftId: "d",
  sessionId: "s",
  revision: 1,
  definitionRevision: 1,
  baseVersion: 1,
  title: "Локальные правки",
  updatedAt: 0,
  content: {
    schemaVersion: 1,
    permissions: [],
    settings: {},
    dependencies: [ref(1)],
    graph: {
      nodes: [
        { nodeId: "start", type: "manual", version: 1, inputs: {}, config: {} },
        {
          nodeId: "end",
          type: "log",
          label: "Итог",
          version: 1,
          config: {},
          inputs: { data: { kind: "field", nodeId: "start", field: "text" } },
        },
      ],
      edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "end", port: "in" } }],
    },
  },
};
const ids = Array.from({ length: 15 }, (_, i) => `a${i}`);
async function fixture(
  selectedId: string | null = null,
  {
    failPublish,
    ...tools
  }: Pick<EditorTools, "saveSelection" | "cards"> & {
    failPublish?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const writes: unknown[] = [];
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url, init) => {
      const endpoint = new URL(url).pathname.split("/").at(-1);
      if (endpoint === "automations")
        return Response.json({
          seq: 1,
          items: ids.map((automationId, i) => ({
            automationId,
            sessionId: "s",
            title: `Отчёт ${i}`,
            revision: 1,
            currentVersion: 1,
            draftId: null,
            state: "active",
            createdAt: 0,
            updatedAt: 0,
          })),
        });
      if (endpoint && ids.includes(endpoint)) {
        const existing = endpoint === "a2";
        return Response.json({
          definition: {
            automationId: endpoint,
            sessionId: "s",
            title: `Отчёт ${endpoint.slice(1)}`,
            revision: 7,
            currentVersion: 1,
            draftId: existing ? "d" : null,
            state: "active",
            createdAt: 0,
            updatedAt: 0,
          },
          draft: existing ? { ...draft, automationId: endpoint, revision: 4 } : null,
          published: draft.content,
        });
      }
      if (endpoint === "settings") return Response.json({}, { status: 404 });
      calls.push(String(endpoint));
      const body = JSON.parse(String(init.body ?? "{}"));
      if (endpoint === "library")
        return Response.json({
          items: [1, 2].map((version) => ({
            ref: ref(version),
            draft: {
              name: "Сводка",
              description: `Текст ${version}`,
              icon: "",
              category: "Личные",
              favorite: false,
              scope: "project",
              source: { kind: "description" },
              inputs: [],
              outputs: [],
              dependencies: [],
            },
          })),
        });
      if (endpoint === "compare") return Response.json(["description"]);
      if (endpoint === "usages") return Response.json({ items: body.ref.version === 1 ? ids : [] });
      writes.push(body);
      if (endpoint === "upgrade" && writes.length === 1) return Response.json({}, { status: 409 });
      if (endpoint === "upgrade")
        return Response.json({
          items: body.automationIds.map((automationId: string) => ({ ...draft, automationId })),
        });
      if (endpoint === "publish")
        return failPublish ? new Response(null, { status: 409 }) : Response.json(ref(1));
      throw Error("unexpected");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  await store.sync();
  const ui = render(
    <Library
      {...tools}
      refreshCatalog={() => {
        calls.push("refresh");
      }}
      store={store}
      draft={draft}
      dirty
      selectedId={selectedId}
      path={[]}
      apply={() => {
        throw Error("local edit");
      }}
    />,
  );
  return { ui, calls, writes };
}
test("15 схем, выбор двух с отменой, открытый черновик защищён", async () => {
  const { ui, calls, writes } = await fixture();
  expect(calls).toEqual([]);
  fireEvent.click(ui.getByText("Загрузить версии"));
  fireEvent.click(await ui.findByText("Сравнить и показать схемы"));
  await ui.findByText(/Текст 1 → Текст 2/);
  expect((ui.getByLabelText(/Отчёт 0/) as HTMLInputElement).disabled).toBe(true);
  for (const i of [2, 5]) fireEvent.click(ui.getByLabelText(new RegExp(`Отчёт ${i}`)));
  fireEvent.click(ui.getByText("Проверить выбор · 2"));
  fireEvent.click(await ui.findByText("Отмена"));
  expect(writes).toEqual([]);
  fireEvent.click(ui.getByText("Проверить выбор · 2"));
  fireEvent.click(await ui.findByText("Обновить черновики · 2"));
  await ui.findByRole("alert");
  fireEvent.click(ui.getByText("Обновить черновики · 2"));
  await ui.findByText(/Обновлено черновиков/);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
  expect(writes[1]).toEqual({
    ref: ref(2),
    automationIds: ["a2", "a5"],
    confirmed: true,
    requestId: expect.any(String),
    revisions: [
      { automationId: "a2", expectedRevision: 7, expectedDraftId: "d", expectedDraftRevision: 4 },
      { automationId: "a5", expectedRevision: 7, expectedDraftId: null, expectedDraftRevision: 0 },
    ],
  });
});
test("выделенное событие без каталога нельзя сохранить как личный блок", async () => {
  const { ui, writes } = await fixture("start");
  fireEvent.click(ui.getByText("Создать личный блок"));
  expect(ui.queryByLabelText(/Из выделения/)).toBeNull();
  expect(writes).toEqual([]);
});
test("триггер из каталога не попадает в форму даже при сохранении выделения", async () => {
  const { ui, writes } = await fixture("end", {
    saveSelection: true,
    cards: [
      {
        type: "log",
        version: 1,
        trigger: true,
        title: "Событие",
        category: "MCP",
        ports: ["out"],
        requires: [],
      },
    ],
  });
  expect(ui.queryByLabelText(/Из выделения/)).toBeNull();
  expect((ui.getByLabelText("Название блока") as HTMLInputElement).value).toBe("");
  expect(ui.getByText("Сохранить блок в проекте").hasAttribute("disabled")).toBeTrue();
  expect(writes).toEqual([]);
});
test("ошибка публикации оставляет выделение и не обновляет каталог", async () => {
  const { ui, calls } = await fixture("end", { saveSelection: true, failPublish: true });
  fireEvent.click(ui.getByText("Сохранить блок в проекте"));
  await ui.findByText(/Не удалось сохранить шаг/);
  expect(calls).toEqual(["publish"]);
  expect((ui.getByLabelText(/Из выделения/) as HTMLInputElement).checked).toBeTrue();
});
test("создание по описанию сохраняет только личный блок", async () => {
  const { ui, writes, calls } = await fixture();
  fireEvent.click(ui.getByText("Создать личный блок"));
  fireEvent.input(ui.getByLabelText("Название блока"), { target: { value: " Сводка " } });
  fireEvent.input(ui.getByLabelText("Описание блока"), { target: { value: "Собрать итоги" } });
  fireEvent.click(ui.getByText("Сохранить блок в проекте"));
  await ui.findByText(/Блок сохранён/);
  expect(calls).toEqual(["publish", "refresh"]);
  expect(writes).toEqual([
    {
      confirmed: true,
      draft: expect.objectContaining({
        name: "Сводка",
        description: "Собрать итоги",
        scope: "project",
        source: { kind: "description" },
      }),
    },
  ]);
});
test("выделение сохраняет входы и не меняет локальную схему", async () => {
  const before = structuredClone(draft);
  const { ui, writes, calls } = await fixture("end");
  fireEvent.click(ui.getByText("Создать личный блок"));
  fireEvent.click(ui.getByLabelText(/Из выделения/));
  fireEvent.input(ui.getByLabelText("Название блока"), { target: { value: "Результат" } });
  fireEvent.click(ui.getByText("Сохранить блок в проекте"));
  await ui.findByText(/Блок сохранён/);
  expect(calls).toEqual(["publish", "refresh"]);
  expect(draft).toEqual(before);
  expect(writes[0]).toMatchObject({
    draft: {
      source: {
        kind: "graph",
        graph: { nodes: [{ nodeId: "end", inputs: { data: { kind: "auto" } } }], edges: [] },
      },
      inputs: [
        { name: "in", nodeId: "end", port: "in" },
        { name: "data", nodeId: "end", port: "data" },
      ],
      dependencies: [],
    },
  });
});
test("смена версии сбрасывает подтверждение", async () => {
  const { ui, writes } = await fixture();
  fireEvent.click(ui.getByText("Загрузить версии"));
  fireEvent.click(await ui.findByText("Сравнить и показать схемы"));
  fireEvent.click(await ui.findByLabelText(/Отчёт 3/));
  fireEvent.click(ui.getByText("Проверить выбор · 1"));
  await ui.findByText("Обновить черновики · 1");
  fireEvent.change(ui.getByLabelText(/Исходная версия/), { target: { value: "1" } });
  expect(ui.queryByText("Обновить черновики · 1")).toBeNull();
  expect(writes).toEqual([]);
});
