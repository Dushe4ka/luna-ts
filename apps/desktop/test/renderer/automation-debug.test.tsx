/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type { AutomationDraft } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { act, fireEvent, render } from "@testing-library/react";
import { Bubble } from "../../src/renderer/src/components/Bubble.tsx";
import { MessageActionsContext } from "../../src/renderer/src/components/MessageActions.tsx";
import { useMessageActions } from "../../src/renderer/src/components/useMessageActions.ts";
import { SessionCache } from "../../src/renderer/src/state/session-cache.ts";
import {
  Assistant,
  DraftReviewPanel,
  renderAutomationTools,
} from "../../src/renderer/src/views/automation/Assistant.tsx";
import { trace } from "../../src/renderer/src/views/automation/Debugger.tsx";
import { AutomationEditor } from "../../src/renderer/src/views/automation/Editor.tsx";
import { RunDetails, statistics } from "../../src/renderer/src/views/automation/Runs.tsx";
import { Planner } from "../../src/renderer/src/views/Planner.tsx";
import { withDom } from "./setup.ts";

withDom();

const draft: AutomationDraft = {
  automationId: "a",
  draftId: "d",
  sessionId: "s",
  revision: 1,
  definitionRevision: 2,
  baseVersion: 2,
  title: "Договоры",
  updatedAt: 0,
  content: {
    schemaVersion: 1,
    settings: {},
    dependencies: [],
    permissions: [
      { kind: "read", resource: "docs" },
      { kind: "write", resource: "reports" },
    ],
    graph: {
      nodes: [
        { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
        { nodeId: "end", label: "Итог", type: "log", version: 1, config: {}, inputs: {} },
      ],
      edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: "end", port: "in" } }],
    },
  },
};
const run = {
  automationId: "a",
  runId: "r",
  version: 1,
  status: "failed",
  startedAt: 1,
  finishedAt: 10,
};
async function fixture() {
  const writes: string[] = [];
  const bodies: string[] = [];
  const current = { version: 1 };
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url, init) => {
      const p = new URL(url).pathname;
      const definition = {
        automationId: "a",
        sessionId: "s",
        title: "Договоры",
        revision: current.version,
        currentVersion: current.version,
        draftId: current.version > 2 ? null : "d",
        state: "active",
        createdAt: 0,
        updatedAt: 0,
      };
      if (init.method === "POST") writes.push(p);
      if (p.endsWith("/drafts")) {
        bodies.push(String(init.body));
        return Response.json(draft);
      }
      if (p.endsWith("/events")) return new Response(new ReadableStream());
      if (p.endsWith("/automations"))
        return Response.json({ seq: current.version, items: [definition] });
      if (p.endsWith("/catalog")) return Response.json({ items: [] });
      if (p.endsWith("/runs"))
        return Response.json({ runs: [run, { ...run, runId: "skip", status: "skipped" }] });
      if (p.endsWith("/a"))
        return Response.json({
          definition,
          draft: definition.draftId ? draft : null,
          published: draft.content,
        });
      throw Error("unexpected request");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  await store.select("a");
  current.version = 2;
  await store.sync();
  return { store, current, writes, client, bodies };
}
test("после смены версии открываем сбой и отклоняем правку без публикации", async () => {
  const { store, current, writes } = await fixture();
  const decisions: string[] = [];
  const ui = render(
    <>
      <RunDetails store={store} runId="r" />
      <DraftReviewPanel
        review={{ title: "Правка", changes: ["Добавить шаг"] }}
        onDecision={(d) => decisions.push(d)}
      />
    </>,
  );
  const view = { version: Number(ui.getByLabelText("Версия запуска").textContent) };
  fireEvent.click(ui.getByRole("button", { name: "Отклонить" }));
  const extraPublishes = writes.filter((p) => p.endsWith("/publish")).length;
  expect([view.version, current.version, extraPublishes]).toEqual([1, 2, 0]);
  expect(decisions).toEqual(["reject"]);
  ui.unmount();
  store.dispose();
});

test("97/100, частичные отдельно, без подстановки цены", () => {
  const runs = Array.from({ length: 100 }, (_, i) => ({
    ...run,
    runId: String(i),
    status: i < 97 ? "ok" : i === 97 ? "partial" : "failed",
  }));
  expect(statistics(runs)).toMatchObject({ ok: 97, total: 100, partial: 1, average: 9 });
  expect(statistics([]).average).toBeNull();
});

test("вкладки с клавиатуры, причины пропуска и общая отмена прав", async () => {
  const { store, writes } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  const tab = (name: string) => ui.getByRole("tab", { name });
  const click = (name: string) => fireEvent.click(ui.getByRole("button", { name }));
  await act(async () => {
    await store.sync();
  });
  fireEvent.keyDown(tab("Редактор"), { key: "ArrowRight" });
  expect(document.activeElement === tab("Запуски")).toBe(true);
  fireEvent.click(ui.getByRole("button", { name: /Пропущен/ }));
  expect(ui.getByText(/Причина пропуска не сохранена/)).toBeTruthy();
  fireEvent.click(tab("Редактор"));
  click("Библиотека и доступ");
  fireEvent.click(ui.getByLabelText("Выбрать все разрешения"));
  click("Убрать из черновика");
  click("Применить к черновику");
  expect(ui.queryByLabelText(/Чтение · docs/)).toBeNull();
  click("Отменить");
  expect(ui.getByLabelText(/Чтение · docs/)).toBeTruthy();
  expect(writes).toEqual([]);
  ui.unmount();
  store.dispose();
});

function Chat({ done, cache }: { done: boolean; cache: SessionCache }) {
  const question = {
    kind: "user",
    id: "u",
    turnId: "t",
    text: "файл private.csv 2026-01-01",
  } as const;
  const answer = { kind: "assistant", id: "reply", text: "private result", done: true } as const;
  const current = {
    id: "s",
    title: "Чат",
    status: "idle",
    updated: 0,
    workdir: "/fixture",
  } as const;
  const { actions } = useMessageActions(
    { current, rows: [current], branches: new Map(), jump: undefined, open: () => {} },
    cache,
    [question, { ...answer, done }],
    false,
  );
  return (
    <MessageActionsContext.Provider value={actions}>
      <Bubble item={question} onLink={() => {}} />
    </MessageActionsContext.Provider>
  );
}

test("из завершённого сообщения создаём только заготовку, Planner открывает общие панели", async () => {
  const { client, bodies, writes, store } = await fixture();
  const cache = new SessionCache(client);
  const ui = render(<Chat cache={cache} done={false} />);
  expect(ui.queryByLabelText("Создать автоматизацию")).toBeNull();
  ui.rerender(<Chat cache={cache} done />);
  fireEvent.click(await ui.findByLabelText("Создать автоматизацию"));
  expect(writes).toEqual([]);
  let id = "";
  const open = (event: Event) => {
    id = (event as CustomEvent<string>).detail;
  };
  window.addEventListener("luna-open-planner", open);
  try {
    await act(async () => {
      fireEvent.click(ui.getByRole("button", { name: "Создать черновик" }));
    });
    expect(id).toBe("automation:a");
    expect(bodies).toHaveLength(1);
    expect(bodies.join()).not.toMatch(/private|2026-01-01/);
    expect(JSON.parse(bodies[0] ?? "{}").content.graph.nodes[1].config.parameters).toEqual([
      "file",
      "date",
    ]);
    client.planner = async () => ({ tasks: [], history: [] });
    ui.rerender(
      <Planner
        client={client}
        sessionId="s"
        initialTaskId={id}
        onClose={() => {}}
        onOpenChat={() => {}}
        onAsk={() => {}}
      />,
    );
    fireEvent.click(await ui.findByRole("tab", { name: "Запуски" }));
    fireEvent.click(await ui.findByRole("button", { name: /Сбой/ }));
    expect(ui.getByLabelText("Версия запуска").textContent).toBe("1");
    fireEvent.click(ui.getByText(/Управление сценарием/));
    fireEvent.click(ui.getByRole("button", { name: "Запустить вручную" }));
    fireEvent.click(ui.getByRole("button", { name: "Отмена" }));
    expect(writes).toEqual(["/sessions/s/automations/drafts"]);
  } finally {
    window.removeEventListener("luna-open-planner", open);
    ui.unmount();
    store.dispose();
    cache.dispose();
  }
});

test("помощник не переносит согласие на изменившийся черновик, проба останавливается до шага", async () => {
  const { store, writes } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  const click = (name: string) => fireEvent.click(ui.getByRole("button", { name }));
  click("Настроить Итог");
  click("Помощник");
  fireEvent.input(ui.getByLabelText("Новое название шага"), { target: { value: "Результат" } });
  click("Предложить переименование");
  fireEvent.input(ui.getByLabelText("Название шага"), { target: { value: "Другой итог" } });
  expect(ui.getByRole("button", { name: "Применить к черновику" }).hasAttribute("disabled")).toBe(
    true,
  );
  click("Отклонить");
  click("Отменить");
  click("Предложить переименование");
  click("Применить к черновику");
  expect(ui.getByRole("button", { name: "Настроить Результат" })).toBeTruthy();
  click("Отменить");
  click("Проба");
  click("До шага");
  expect(ui.getByText(/Пауза перед шагом end/)).toBeTruthy();
  click("Шаг");
  expect(ui.getByText(/Имитация завершена/)).toBeTruthy();
  expect(writes).toEqual([]);
  ui.unmount();
  store.dispose();
});

test("проба пропускает другие ветки и останавливается при цикле", () => {
  const graph = structuredClone(draft.content.graph);
  const edge = graph.edges[0];
  if (!edge) throw Error("нет связи");
  edge.from.port = "yes";
  expect(trace(graph, "no")?.at(-1)).toEqual({ id: "end", skipped: true });
  graph.edges.push({ from: edge.to, to: edge.from });
  expect(trace(graph, "yes")).toBeNull();
});

test("публикация в другом клиенте сохраняет ввод и блокирует устаревшее решение", async () => {
  const { store, current, writes } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  const title = ui.getByLabelText("Название сценария") as HTMLInputElement;
  fireEvent.input(title, { target: { value: "Мой отчёт" } });
  current.version = 3;
  await act(async () => {
    await store.sync();
  });
  expect(ui.getByLabelText("Название сценария") === title).toBe(true);
  expect(title.value).toBe("Мой отчёт");
  expect(ui.getByRole("button", { name: "Сохранить черновик" }).hasAttribute("disabled")).toBe(
    true,
  );
  fireEvent.click(ui.getByRole("button", { name: "Загрузить версию сервера" }));
  expect(title.value).toBe("Договоры");
  fireEvent.click(ui.getByRole("button", { name: "Отменить" }));
  expect(title.value).toBe("Мой отчёт");
  expect(writes).toEqual([]);
  ui.unmount();
  store.dispose();
});

test("бюджет запуска сохраняет остальные ограничения и не передаёт неподдерживаемую память", async () => {
  const { store } = await fixture();
  const candidate = structuredClone(draft);
  const node = candidate.content.graph.nodes[1];
  if (!node) throw Error("нет шага");
  node.type = "ai";
  node.config = { prompt: "Резюме", limits: { day: { tokens: 99 }, run: { usd: 1 } } };
  const edits: unknown[] = [];
  const ui = render(
    <Assistant
      store={store}
      draft={candidate}
      selectedId="end"
      path={[]}
      apply={(edit) => {
        edits.push(edit);
        return true;
      }}
    />,
  );
  fireEvent.input(ui.getByLabelText("Токены на запуск"), { target: { value: "100" } });
  fireEvent.click(ui.getByRole("button", { name: "Сравнить настройки" }));
  fireEvent.click(ui.getByRole("button", { name: "Применить к черновику" }));
  expect(edits).toEqual([
    {
      kind: "change",
      node: {
        ...node,
        config: { prompt: "Резюме", limits: { day: { tokens: 99 }, run: { usd: 1, tokens: 100 } } },
      },
    },
  ]);
  ui.unmount();
  store.dispose();
});
