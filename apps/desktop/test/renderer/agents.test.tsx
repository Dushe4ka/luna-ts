/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { AgentRun } from "@luna/protocol";
import { type Item, SessionStore } from "@luna/react";
import { fireEvent, render, within } from "@testing-library/react";
import { AgentChatPanel } from "../../src/renderer/src/components/AgentChatPanel.tsx";
import { Agents } from "../../src/renderer/src/components/Agents.tsx";
import { Feed } from "../../src/renderer/src/components/Feed.tsx";
import { InfoPanel } from "../../src/renderer/src/components/InfoPanel.tsx";
import { withDom } from "./setup.ts";

withDom();

const parent: AgentRun = {
  id: "p",
  name: "Аналитик",
  callId: "call",
  sessionId: "s",
  parentId: null,
  childId: "child",
  dynamic: false,
  background: true,
  status: "running",
  createdAt: 1000,
  startedAt: 1200,
  endedAt: null,
  maxSteps: 12,
  steps: 3,
};
const child: AgentRun = {
  ...parent,
  id: "c",
  name: "Поиск",
  parentId: "p",
  dynamic: true,
  background: false,
  status: "error",
  endedAt: 2400,
  createdAt: 1300,
  startedAt: 1400,
};

const task = {
  kind: "tool",
  name: "task",
  id: "history-item",
  runId: "p",
  callId: "call",
  status: "ok",
  detail: "результат",
  preview: "",
} as const;

function fixture(items: readonly Item[] = [task], thinking = false) {
  const stops: string[] = [];
  const client = { state: async () => ({ model: "fake" }) } as unknown as LunaClient;
  function ui(
    runs: AgentRun[],
    stopping = new Set<string>(),
    readOnly = false,
    error: string | null = null,
  ) {
    return (
      <Agents.Provider
        value={{
          data: { runs, maxParallel: 4 },
          error,
          stopping,
          refresh: async () => {},
          stop: async (id) => {
            stops.push(id);
            return true;
          },
        }}
      >
        <InfoPanel
          drawer
          client={client}
          task={{ id: "s", workdir: "/project" }}
          status={null}
          readOnly={readOnly}
          onReveal={() => {}}
          onClose={() => {}}
        />
        <Feed
          items={items}
          approvals={[]}
          thinking={thinking}
          thought=""
          offline={false}
          readOnly={readOnly}
          pending={new Set()}
          onDecide={() => {}}
          onLink={() => {}}
        />
      </Agents.Provider>
    );
  }
  return { ui, stops };
}

test("узкая панель: клавиатура, дерево независимо от порядка, лимиты и завершение", async () => {
  const { ui, stops } = fixture();
  const view = render(ui([child, parent]));
  await view.findByText("fake");
  expect(document.activeElement).toBe(view.getByRole("button", { name: "Закрыть" }));
  fireEvent.keyDown(view.getByRole("tab", { name: "О задаче" }), { key: "ArrowRight" });
  expect(document.activeElement).toBe(view.getByRole("tab", { name: "Агенты", selected: true }));
  const panel = within(view.getByRole("tabpanel"));
  expect(panel.getByText("Работают 1 из 4 · в очереди 0")).toBeTruthy();
  expect(panel.getByText("Аналитик").closest("li")?.querySelector("ul")?.textContent).toContain(
    "Поиск",
  );
  expect(panel.queryByText(/Шаги \d+ из \d+/)).toBeNull();
  expect(panel.getByText("Ошибка")).toBeTruthy();
  expect(panel.getByText("Разовая сборка")).toBeTruthy();
  expect(panel.getByText(/· 1 с$/)).toBeTruthy();
  fireEvent.click(panel.getByRole("button", { name: /Остановить/ }));
  expect(stops).toEqual(["p"]);
  view.rerender(ui([child, { ...parent, status: "cancelled", endedAt: 3200 }]));
  expect(view.getAllByText("Отменён")).toHaveLength(2);
  expect(view.queryByRole("button", { name: /Остановить/ })).toBeNull();
});

test("task из истории связан по runId, состояние остановки общее с панелью", async () => {
  const store = new SessionStore({
    client: {
      history: async () => [
        {
          role: "tool",
          name: "task",
          call_id: "old-call",
          run_id: parent.id,
          ok: true,
          detail: "результат",
        },
      ],
    } as unknown as LunaClient,
    sessionId: "s",
    workdir: "/project",
  });
  await store.loadHistory();
  const { ui, stops } = fixture(store.getSnapshot().items);
  store.dispose();
  const view = render(ui([]));
  await view.findByText("fake");
  const chat = within(view.getByRole("log"));
  expect(chat.queryByText("Аналитик")).toBeNull();
  view.rerender(ui([child, parent]));
  expect(chat.getByText("Аналитик")).toBeTruthy();
  expect(chat.getByText("Работает")).toBeTruthy();
  expect(chat.queryByText(/Шаги \d+ из \d+/)).toBeNull();
  expect(chat.queryByText("Поиск")).toBeNull();
  fireEvent.click(chat.getByRole("button", { name: /Остановить/ }));
  expect(stops).toEqual(["p"]);
  fireEvent.click(view.getByRole("tab", { name: "Агенты" }));
  view.rerender(ui([parent], new Set(["p"])));
  expect(view.getAllByText("Останавливаем…")).toHaveLength(2);
  view.rerender(ui([parent], new Set(), true, "Ошибка обновления"));
  expect(view.getByRole("alert").textContent).toContain("Ошибка обновления");
  for (const button of view.getAllByRole("button", { name: /Остановить/ }))
    expect(button.hasAttribute("disabled")).toBe(true);
});

test("повторный callId: привязка по runId, во время хода можно остановить новый", async () => {
  const { ui, stops } = fixture(
    [
      { ...task, runId: "first" },
      { kind: "user", id: "u", text: "Следующий ход" },
      { ...task, id: "live", status: "running" },
    ],
    true,
  );
  const previous: AgentRun = {
    ...parent,
    id: "first",
    name: "Обзор",
    createdAt: 100,
    startedAt: 200,
    endedAt: 500,
    status: "done",
  };
  const view = render(ui([parent]));
  await view.findByText("fake");
  const chat = within(view.getByRole("log", { busy: true }));
  const rows = chat.getAllByText("показать шаги").map((el) => el.closest(".feed__row"));
  expect(rows[0]?.textContent).not.toContain("Аналитик");
  expect(rows[1]?.textContent).toContain("Аналитик");
  view.rerender(ui([parent, previous]));
  expect(chat.getAllByText("Аналитик")).toHaveLength(1);
  expect(chat.getAllByText("Обзор")).toHaveLength(1);
  expect(rows[0]?.textContent).toContain("Обзор");
  expect(rows[1]?.textContent).toContain("Аналитик");
  const stop = chat.getByRole("button", { name: "Остановить агента Аналитик" });
  expect(stop.hasAttribute("disabled")).toBe(false);
  fireEvent.click(stop);
  expect(stops).toEqual(["p"]);
});

test("ошибка до запуска и неизвестный runId не дают управлять чужим запуском с тем же callId", async () => {
  const { runId: _, ...unstarted } = task;
  const { ui } = fixture([
    { ...unstarted, status: "failed" },
    { ...task, id: "other", runId: "unknown" },
  ]);
  const view = render(ui([parent]));
  await view.findByText("fake");
  const chat = within(view.getByRole("log"));
  expect(chat.queryByText("Аналитик")).toBeNull();
  expect(chat.queryByRole("button", { name: /Остановить/ })).toBeNull();
  expect(chat.getByText("показать шаги")).toBeTruthy();
});

test("чат агента различает ожидание, ошибку, отмену и успешное завершение", async () => {
  const client = {
    agentChat: async () => ({ messages: [], canSend: false }),
  } as unknown as LunaClient;
  const chat = (status: AgentRun["status"]) => (
    <AgentChatPanel
      id="panel"
      sessionId="s"
      client={client}
      run={{ ...parent, status }}
      readOnly={false}
      drawer={false}
      onClose={() => {}}
      openExternal={async () => "opened"}
      drafts={new Map()}
    />
  );
  const view = render(chat("queued"));
  await view.findByText("Агент готовится к работе…");
  expect(view.getByText("В очереди")).toBeTruthy();
  for (const status of ["error", "cancelled"] as const) {
    view.rerender(chat(status));
    expect(view.queryByText(/Работа завершена/)).toBeNull();
    expect(view.container.textContent).toContain("для чтения");
  }
  view.rerender(chat("done"));
  expect(view.getByText(/Работа завершена/)).toBeTruthy();
});

test("уточнения разделены по запускам, ошибка не стирает текст, завершение переводит чат в чтение", async () => {
  const drafts = new Map<string, string>();
  const calls: string[][] = [];
  const client = {
    agentChat: async (_: string, id: string) => ({
      messages: [{ role: "task", text: `Задание ${id}` }],
      canSend: true,
    }),
    sendAgentMessage: async (...args: string[]) => {
      calls.push(args);
      throw new Error("lost response");
    },
  } as unknown as LunaClient;
  function chat(run: AgentRun) {
    return (
      <AgentChatPanel
        key={run.id}
        id="panel"
        sessionId="s"
        client={client}
        run={run}
        readOnly={false}
        drawer={false}
        onClose={() => {}}
        openExternal={async () => "opened"}
        drafts={drafts}
      />
    );
  }
  const view = render(chat(parent));
  const field = async () => (await view.findByRole("textbox")) as HTMLTextAreaElement;
  const first = await field();
  first.focus();
  fireEvent.change(first, { target: { value: "Только аналитику" } });
  fireEvent.keyDown(first, { key: "Enter", shiftKey: true });
  expect(calls).toHaveLength(0);
  fireEvent.keyDown(first, { key: "Enter" });
  await view.findByRole("alert");
  expect(first.value).toBe("Только аналитику");
  expect(calls).toEqual([["s", "p", "Только аналитику"]]);
  view.rerender(chat({ ...parent, id: "other" }));
  expect((await field()).value).toBe("");
  await view.findByText("Задание other");
  view.rerender(chat(parent));
  expect((await field()).value).toBe("Только аналитику");
  view.rerender(chat({ ...parent, status: "done" }));
  const finished = await field();
  expect(finished.readOnly).toBe(true);
  fireEvent.keyDown(finished, { key: "Enter" });
  expect(calls).toHaveLength(1);
});
