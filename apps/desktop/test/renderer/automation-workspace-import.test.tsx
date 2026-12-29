/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type { AutomationSave, AutomationVersion } from "@luna/protocol";
import { fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import {
  AutomationWorkspace,
  useAutomationWorkspace,
} from "../../src/renderer/src/views/AutomationWorkspace.tsx";
import { withDom } from "./setup.ts";

withDom();

const published: AutomationVersion = {
  schemaVersion: 1,
  settings: { zone: "UTC", history: "full" },
  dependencies: [],
  permissions: [{ kind: "read", resource: "source" }],
  graph: {
    nodes: [
      { nodeId: "timer", version: 1, type: "interval", config: { seconds: 600 }, inputs: {} },
      {
        nodeId: "result",
        version: 1,
        type: "notify",
        config: { text: "Готово", target: "chat" },
        inputs: {},
      },
    ],
    edges: [{ from: { nodeId: "timer", port: "out" }, to: { nodeId: "result", port: "in" } }],
  },
};
const draftContent = { ...published, settings: { ...published.settings, maxConcurrent: 2 } };

function View({ area, client, refresh }: { area: string; client: LunaClient; refresh: string[] }) {
  const choice = { key: area, projects: [], create: false, select: () => {} };
  const workspace = useAutomationWorkspace(client, choice);
  return (
    <AutomationWorkspace
      choice={choice}
      workspace={workspace}
      restore={undefined}
      search={useRef(null)}
      query=""
      onQuery={() => {}}
      items={[]}
      error={null}
      onRetry={() => refresh.push(area)}
      onOpen={() => {}}
      onClose={() => {}}
    />
  );
}

async function fixture(key: string, mode: "ok" | "retry" | "changed" = "ok") {
  const writes: AutomationSave[] = [];
  const paths: string[] = [];
  const refresh: string[] = [];
  const definition = {
    sessionId: "chat",
    automationId: "old",
    title: "Сводка",
    state: "active",
    revision: 3,
    currentVersion: 2,
    draftId: "draft",
    createdAt: 1,
    updatedAt: 3,
  };
  const draft = {
    sessionId: "chat",
    automationId: "old",
    title: "Новая сводка",
    draftId: "draft",
    baseVersion: 2,
    revision: 1,
    definitionRevision: 3,
    updatedAt: 3,
    content: draftContent,
  };
  const client = new LunaClient({
    baseUrl: "http://local",
    token: "fake",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      paths.push(`${init?.method} ${path}`);
      if (path === "/automation-scopes") {
        const { kind, workdir } = JSON.parse(String(init?.body));
        return Response.json({
          kind,
          workdir: workdir ?? "/personal",
          sessionId: kind,
          legacy: [{ sessionId: "chat", title: "Заказы" }],
        });
      }
      if (path === "/sessions/chat/automations")
        return Response.json({
          seq: 1,
          items: [
            definition,
            { ...definition, automationId: "archive", state: "archived", title: "Архив" },
          ],
        });
      if (path === "/sessions/chat/automations/old")
        return Response.json({
          definition: mode === "changed" ? { ...definition, currentVersion: 3 } : definition,
          draft,
          published,
        });
      if (path.endsWith("/drafts")) {
        const body = JSON.parse(String(init?.body));
        writes.push(body);
        if (mode === "retry" && writes.length === 1)
          return Response.json({ error: "failed" }, { status: 500 });
        return Response.json({
          ...draft,
          sessionId: path.split("/")[2],
          automationId: "copy",
          draftId: "new",
          baseVersion: 0,
          definitionRevision: 1,
          title: body.title,
          content: body.content,
        });
      }
      throw Error(path);
    },
  });
  const ui = render(<View client={client} refresh={refresh} area={key} />);
  fireEvent.click(await ui.findByText("Импорт из чата"));
  expect(paths).toEqual(["POST /automation-scopes"]);
  fireEvent.change(ui.getByLabelText(/Из какого чата/), { target: { value: "chat" } });
  const select = await ui.findByLabelText(/Сценарий и версия/);
  expect(ui.queryByText(/Архив/)).toBeNull();
  const submit = () => fireEvent.click(ui.getByText("Импортировать как черновик"));
  return {
    ui,
    paths,
    writes,
    refresh,
    submit,
    select,
    changeArea: () => ui.rerender(<View client={client} refresh={refresh} area="personal" />),
  };
}

test("Импортирует только выбранный черновик в проект, оригинал и расписание не меняет", async () => {
  const { ui, paths, writes, refresh, submit, select } = await fixture("/project");
  expect(ui.getByText(/отключите старое расписание/)).toBeTruthy();
  expect(ui.getByText(/заново подтвердите разрешения/)).toBeTruthy();
  fireEvent.change(select, { target: { value: "0" } });
  expect(writes).toHaveLength(0);
  submit();
  await ui.findByText(/Черновик «Новая сводка» создан/);
  expect(paths).toEqual([
    "POST /automation-scopes",
    "GET /sessions/chat/automations",
    "GET /sessions/chat/automations/old",
    "POST /sessions/project/automations/drafts",
  ]);
  expect(writes).toEqual([
    {
      requestId: expect.any(String),
      expectedRevision: 0,
      expectedDraftRevision: 0,
      baseVersion: 0,
      title: "Новая сводка",
      content: { ...draftContent, permissions: [] },
    },
  ]);
  expect(ui.getByText(/выберите чат в шагах уведомления/)).toBeTruthy();
  expect(refresh).toEqual(["/project"]);
});

test("Публикация из чата копируется в Личное как черновик, повтор запроса не меняет requestId", async () => {
  const { ui, paths, writes, submit, select } = await fixture("personal", "retry");
  fireEvent.change(select, { target: { value: "1" } });
  submit();
  await ui.findByRole("alert");
  submit();
  await ui.findByText(/Черновик «Сводка» создан/);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0]?.content).toEqual({ ...published, permissions: [] });
  expect(paths.at(-1)).toBe("POST /sessions/personal/automations/drafts");
});

test("Сменившуюся версию не подменяет, при смене области сбрасывает выбор", async () => {
  const { ui, writes, submit, select, changeArea } = await fixture("/project", "changed");
  fireEvent.change(select, { target: { value: "1" } });
  submit();
  await ui.findByText(/Сценарий изменился/);
  expect(writes).toHaveLength(0);
  changeArea();
  await ui.findByText(/области «Личное»/);
  expect(ui.queryByLabelText(/Сценарий и версия/)).toBeNull();
});
