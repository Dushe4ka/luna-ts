/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { LunaClient } from "@luna/client";
import type { AutomationDraft } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { Bubble } from "../../src/renderer/src/components/Bubble.tsx";
import { MessageActionsContext } from "../../src/renderer/src/components/MessageActions.tsx";
import { useMessageActions } from "../../src/renderer/src/components/useMessageActions.ts";
import { SessionCache } from "../../src/renderer/src/state/session-cache.ts";
import {
  Assistant,
  DraftReviewPanel,
  renderAutomationTools,
} from "../../src/renderer/src/views/automation/Assistant.tsx";
import { AutomationEditor } from "../../src/renderer/src/views/automation/Editor.tsx";
import { RunDetails } from "../../src/renderer/src/views/automation/Runs.tsx";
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
async function fixture(published = draft.content, state = "active", held: string[] = []) {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const writes: string[] = [];
  const bodies: string[] = [];
  const current = { version: 1 };
  const queries: URLSearchParams[] = [];
  let paused = false;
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
        state,
        createdAt: 0,
        updatedAt: 0,
      };
      if (init.method === "POST") writes.push(p);
      if (p === "/settings") {
        if (init.method === "PATCH") bodies.push(String(init.body));
        return Response.json({
          provider: "test",
          providers: [],
          model: null,
          offline: true,
          access: "ask",
          max_concurrent: null,
          max_concurrent_effective: 2,
          max_cost: null,
          personal_dir: null,
          automation_capacity: init.body
            ? JSON.parse(String(init.body)).automation_capacity
            : { mode: "balanced" },
        });
      }
      if (p.endsWith("/groups"))
        return Response.json({
          items: held.map((id) => ({
            id,
            nodeId: "end",
            version: 2,
            count: 9,
            failed: 1,
            skipped: 0,
            missingKey: false,
          })),
        });
      if (held.some((id) => p.endsWith(`/groups/${id}`))) {
        bodies.push(String(init.body));
        held = held.filter((id) => !p.endsWith(`/groups/${id}`));
        return Response.json({ ok: true });
      }
      if (p.endsWith("/stats"))
        return Response.json({
          ok: 97,
          runs: 100,
          partial: 1,
          objects: 100,
          unknown: 1,
          averageMs: 12,
          cost: 2,
          tokens: 500,
          previewCost: 0.3,
          errors: [["invalid_input", 2]],
          slow: [{ nodeId: "end", ms: 3 }],
        });
      const counts = { total: 100, succeeded: 97, failed: 2, skipped: 1 };
      if (p.endsWith("/runs/live/control")) {
        bodies.push(String(init.body));
        paused = true;
        return Response.json({ runId: "live", version: 1, status: "paused" });
      }
      if (p.endsWith("/runs/live"))
        return Response.json({
          ...run,
          ...counts,
          runId: "live",
          status: paused ? "paused" : "running",
          finishedAt: null,
          items: [],
          active: [],
        });
      if (p.endsWith("/runs/batch/control")) {
        bodies.push(String(init.body));
        return Response.json({ runId: "child", parentRunId: "batch", version: 2, status: "ready" });
      }
      if (p.endsWith("/runs/batch")) {
        const query = new URL(url).searchParams;
        queries.push(query);
        const items = [1, 2, 3, 4].map((seq) => ({
          seq,
          sessionId: "s",
          automationId: "a",
          version: 2,
          runId: "batch",
          at: 1,
          source: "start",
          nodeId: "end",
          stepId: `step${seq}`,
          attempt: 1,
          preview: false,
          status: seq === 4 ? "succeeded" : "failed",
          input: { price: seq },
          replay: {
            ref: `object${seq}`,
            version: "1",
            digest: "a".repeat(64),
            expiresAt: Date.now() + 100000,
          },
        }));
        return Response.json({
          ...run,
          ...counts,
          status: "partial",
          failed: 3,
          skipped: 0,
          version: 2,
          runId: "batch",
          active: [],
          ...(query.get("status") === "failed"
            ? { items: items.slice(0, 3) }
            : { items: items.slice(2), next: 3 }),
        });
      }
      if (p.endsWith("/history")) {
        const query = new URL(url).searchParams;
        queries.push(query);
        if (query.get("source") === "start") {
          return Response.json({
            items: [2, 3].map((version) => ({
              seq: version,
              sessionId: "s",
              automationId: "a",
              version,
              runId: "obs",
              at: 1,
              source: "start",
              nodeId: "start",
              stepId: `file${version}`,
              attempt: 1,
              preview: false,
              status: "succeeded",
              input: { text: "x" },
              replay: { ref: `file${version}`, version: "rev", expiresAt: Date.now() + 100000 },
            })),
          });
        }
        if (query.has("before"))
          return Response.json({
            items: [
              {
                ...run,
                ...counts,
                seq: 1,
                source: "start",
                runId: "live",
                status: "running",
                finishedAt: null,
              },
            ],
          });
        return Response.json({
          next: 1,
          items: [
            { ...run, ...counts, seq: 2, source: "start" },
            { ...run, ...counts, status: "skipped", runId: "skip", seq: 1, source: "start" },
          ],
        });
      }
      if (p.endsWith("/runs/r") || p.endsWith("/runs/skip")) {
        const skipped = p.endsWith("/skip");
        return Response.json({
          ...run,
          ...counts,
          ...(skipped ? { runId: "skip", status: "skipped" } : {}),
          active: [],
          items: skipped
            ? []
            : [
                {
                  sessionId: "s",
                  runId: "r",
                  automationId: "a",
                  version: 1,
                  seq: 1,
                  at: 1,
                  source: "start",
                  nodeId: "end",
                  stepId: "2",
                  status: "failed",
                  model: null,
                  branch: null,
                  preview: false,
                  error: "invalid_input",
                  attempt: 3,
                  input: { x: 42 },
                },
              ],
        });
      }
      if (p.endsWith("/debug")) {
        const cmd = JSON.parse(String(init.body));
        bodies.push(String(init.body));
        const end = cmd.id && cmd.action === "step";
        return Response.json({
          id: "test",
          status: cmd.action === "exit" ? "cancelled" : end ? "ok" : "paused",
          ...(!end ? { next: "end" } : {}),
          steps: [{ stepId: "1", nodeId: "start", value: {}, simulated: false }],
        });
      }
      if (p.endsWith("/drafts")) {
        bodies.push(String(init.body));
        return Response.json(draft);
      }
      if (p.endsWith("/events"))
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              streams.push(c);
            },
          }),
        );
      if (p.endsWith("/automations"))
        return Response.json({ seq: current.version, items: [definition] });
      if (p.endsWith("/catalog")) return Response.json({ items: [] });
      if (p.endsWith("/runs"))
        return Response.json({
          runs: [
            run,
            { ...run, runId: "skip", status: "skipped" },
            ...(current.version === 3
              ? [{ ...run, version: 3, runId: "obs", status: "running", finishedAt: null }]
              : []),
          ],
        });
      if (p.endsWith("/a"))
        return Response.json({
          definition,
          draft: definition.draftId ? draft : null,
          published,
        });
      throw Error("unexpected request");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  await store.select("a");
  current.version = 2;
  await store.sync();
  return { store, current, writes, client, bodies, streams, queries };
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
  const view = { version: Number((await ui.findByLabelText("Версия запуска")).textContent) };
  fireEvent.click(ui.getByRole("button", { name: "Отклонить" }));
  const extraPublishes = writes.filter((p) => p.endsWith("/publish")).length;
  expect([view.version, current.version, extraPublishes]).toEqual([1, 2, 0]);
  expect(decisions).toEqual(["reject"]);
  ui.unmount();
  store.dispose();
});

test("строгая сводка ждёт отдельного подтверждения и исчезает после решения", async () => {
  const content = structuredClone(draft.content);
  if (content.graph.nodes[1]) content.graph.nodes[1].type = "collect";
  const { store, bodies } = await fixture(content, "active", ["g"]);
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("tab", { name: "Запуски" }));
  fireEvent.click(await ui.findByRole("button", { name: "Продолжить с 9 из 10" }));
  expect(bodies).toEqual([]);
  expect(ui.getByRole("alertdialog").textContent).toContain("Итог · группа g");
  await act(async () => {
    fireEvent.click(await ui.findByRole("button", { name: "Продолжить с неполными данными" }));
  });
  expect(bodies.map((b) => JSON.parse(b))).toEqual([
    { action: "partial", version: 2, confirmed: true },
  ]);
  expect(ui.queryByRole("button", { name: "Продолжить с 9 из 10" })).toBeNull();
  ui.unmount();
  store.dispose();
});
test("две сводки одного блока различимы в списке и при отмене второй группы", async () => {
  const content = structuredClone(draft.content);
  if (content.graph.nodes[1]) content.graph.nodes[1].type = "collect";
  const first = "11223344-ace1-4000-8000-00000000aaaa";
  const second = "11223344-ace1-4000-8000-00000000bbbb";
  const { store, bodies, writes } = await fixture(content, "active", [first, second]);
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("tab", { name: "Запуски" }));
  const list = await ui.findByRole("region", { name: "Сводки, ожидающие решения" });
  const firstLabel = "Итог · группа 11223344…aaaa";
  const secondLabel = "Итог · группа 11223344…bbbb";
  expect(list.textContent).toContain(firstLabel);
  expect(list.textContent).toContain(secondLabel);
  expect(list.textContent).not.toContain(first);
  expect(list.textContent).not.toContain(second);
  const row = within(list).getByRole("group", { name: secondLabel });
  fireEvent.click(within(row).getByRole("button", { name: "Отменить сводку" }));
  const dialog = ui.getByRole("alertdialog");
  expect(dialog.textContent).toContain(secondLabel);
  expect(dialog.textContent).not.toContain(firstLabel);
  expect(dialog.textContent).not.toContain(second);
  expect(
    document.activeElement === within(dialog).getByRole("button", { name: "Назад" }),
  ).toBeTrue();
  expect(writes).toEqual([]);
  await act(async () => {
    fireEvent.click(within(dialog).getByRole("button", { name: "Отменить сводку" }));
  });
  expect(writes).toEqual([`/sessions/s/automations/a/groups/${second}`]);
  expect(bodies.map((b) => JSON.parse(b))).toEqual([
    { action: "cancel", version: 2, confirmed: true },
  ]);
  expect(ui.getAllByRole("button", { name: "Отменить сводку" })).toHaveLength(1);
  ui.unmount();
  store.dispose();
});

test("совпавшие сокращения групп различаются и при продолжении сводки", async () => {
  const content = structuredClone(draft.content);
  if (content.graph.nodes[1]) content.graph.nodes[1].type = "collect";
  const { store, writes } = await fixture(content, "active", [
    "11223344-ace1-4000-8000-00000000aaaa",
    "11223344-ace2-4000-8000-00000000aaaa",
  ]);
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("tab", { name: "Запуски" }));
  const label = "Итог · группа 11223344…aaaa №2";
  const row = await ui.findByRole("group", { name: label });
  fireEvent.click(within(row).getByRole("button", { name: "Продолжить с 9 из 10" }));
  const dialog = ui.getByRole("alertdialog");
  expect(dialog.textContent).toContain(label);
  fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(writes).toEqual([]);
  ui.unmount();
  store.dispose();
});

test("97/100, частичные отдельно, без подстановки цены", async () => {
  const { store } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("tab", { name: "Статистика" }));
  await ui.findByText(/Успешно 97\/100 · Частично 1/);
  expect(ui.getByText(/Стоимость неизвестна/)).toBeTruthy();
  expect(ui.getByText(/Расход на пробы отдельно/)).toBeTruthy();
  ui.unmount();
  store.dispose();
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
  fireEvent.click(await ui.findByRole("button", { name: /Пропущен/ }));
  await ui.findByText(/Причина пропуска не сохранена/);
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
    expect((await ui.findByLabelText("Версия запуска")).textContent).toBe("1");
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
  await ui.findByText(/Пауза перед шагом end/);
  click("Шаг");
  await ui.findByText(/Проба завершена/);
  expect(writes).toEqual(["/sessions/s/automations/a/debug", "/sessions/s/automations/a/debug"]);
  ui.unmount();
  store.dispose();
});

test("проба не отправляет невалидный пример и несохранённые изменения", async () => {
  const { store, writes } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("button", { name: "Проба" }));
  fireEvent.input(ui.getByLabelText("Поля примера в JSON без секретов"), {
    target: { value: "[]" },
  });
  expect(ui.getByRole("button", { name: "Шаг" }).hasAttribute("disabled")).toBe(true);
  fireEvent.input(ui.getByLabelText("Название сценария"), { target: { value: "Правка" } });
  expect(ui.queryByRole("button", { name: "Шаг" })).toBeNull();
  expect(writes).toEqual([]);
  ui.unmount();
  store.dispose();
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

test("журнал использует серверную статистику, подробности и безопасную пробу", async () => {
  const { store, bodies } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("tab", { name: "Статистика" }));
  await ui.findByText(/Объектов · 100/);
  fireEvent.click(ui.getByRole("tab", { name: "Запуски" }));
  fireEvent.click(await ui.findByRole("button", { name: /Сбой/ }));
  await ui.findByText(/invalid_input/);
  fireEvent.click(ui.getByRole("tab", { name: "Редактор" }));
  fireEvent.click(ui.getByRole("button", { name: "Проба" }));
  fireEvent.click(ui.getByRole("button", { name: "Шаг" }));
  await ui.findByText(/Пауза перед шагом end/);
  expect(JSON.parse(bodies[0] ?? "{}")).toMatchObject({
    action: "step",
    version: 2,
    draftRevision: 1,
  });
  ui.unmount();
  store.dispose();
});

test("лимит сервера 1/3/6 и свой до 32, без изменения черновика", async () => {
  const { store, bodies } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("button", { name: "Библиотека и доступ" }));
  const mode = (await ui.findByLabelText("Нагрузка сервера")) as HTMLSelectElement;
  expect(mode.value).toBe("balanced");
  expect([...mode.options].map((o) => o.value)).toEqual([
    "eco",
    "balanced",
    "performance",
    "custom",
  ]);
  fireEvent.change(mode, { target: { value: "custom" } });
  const limit = ui.getByLabelText("Лимит тяжёлых задач");
  fireEvent.input(limit, { target: { value: "33" } });
  const save = ui.getByRole("button", { name: "Сохранить лимит" });
  expect(save.hasAttribute("disabled")).toBe(true);
  fireEvent.input(limit, { target: { value: "4" } });
  fireEvent.click(save);
  await ui.findByText("Лимит сервера сохранён");
  expect(bodies.map((b) => JSON.parse(b))).toEqual([
    { automation_capacity: { mode: "custom", limit: 4 } },
  ]);
  expect(ui.getByRole("button", { name: "Отменить" }).hasAttribute("disabled")).toBe(true);
  ui.unmount();
  store.dispose();
});

test("Planner сохраняет ввод и стек отмены через EOF до повторного подтверждения доступа", async () => {
  const { client, streams, store, writes } = await fixture();
  client.planner = async () => ({ tasks: [], history: [] });
  const ui = render(
    <Planner
      client={client}
      sessionId="s"
      onClose={() => {}}
      onOpenChat={() => {}}
      onAsk={() => {}}
    />,
  );
  fireEvent.click(await ui.findByRole("button", { name: /Договоры · Черновик/ }));
  const title = await ui.findByLabelText("Название сценария");
  title.focus();
  fireEvent.input(title, { target: { value: "Мой локальный ввод" } });
  expect(streams.length).toBe(1);
  await act(async () => {
    streams[0]?.close();
  });
  expect(document.activeElement === title).toBe(true);
  const save = ui.getByRole("button", { name: "Сохранить черновик" });
  expect(save.hasAttribute("disabled")).toBe(true);
  expect(ui.queryByRole("button", { name: "Восстановить связь" })).toBeNull();
  await waitFor(() => expect(streams.length).toBe(2), { timeout: 3000 });
  expect(save.hasAttribute("disabled")).toBe(false);
  const restored = (await ui.findByLabelText("Название сценария")) as HTMLInputElement;
  expect(restored === title).toBe(true);
  expect(restored.value).toBe("Мой локальный ввод");
  fireEvent.click(ui.getByRole("button", { name: "Отменить" }));
  expect(restored.value).toBe("Договоры");
  expect(writes).toEqual([]);
  ui.unmount();
  store.dispose();
});

test("фильтры и курсор на сервере, команда после подтверждения относится к версии запуска", async () => {
  const { store, bodies, queries } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("tab", { name: "Запуски" }));
  const click = (name: string) => fireEvent.click(ui.getByRole("button", { name }));
  fireEvent.input(ui.getByLabelText("ID блока"), { target: { value: "end" } });
  click("Найти");
  await ui.findByRole("button", { name: "Старее" });
  click("Старее");
  fireEvent.click(await ui.findByRole("button", { name: /Выполняется/ }));
  expect(queries.at(-1)?.get("nodeId")).toBe("end");
  expect(queries.at(-1)?.get("before")).toBe("1");
  fireEvent.click(await ui.findByRole("button", { name: "Пауза" }));
  expect(bodies).toEqual([]);
  await act(async () => {
    fireEvent.click(ui.getAllByRole("button", { name: "Пауза" }).at(-1) as HTMLButtonElement);
  });
  await ui.findByRole("button", { name: "Возобновить запуск" });
  expect(bodies.map((b) => JSON.parse(b))).toEqual([{ version: 1, action: "pause" }]);
  ui.unmount();
  store.dispose();
});

test("серверное закрепление, продолжение и освобождение пробы при закрытии", async () => {
  const { store, bodies } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  const click = (name: string) => fireEvent.click(ui.getByRole("button", { name }));
  click("Настроить manual");
  click("Проба");
  fireEvent.change(ui.getByLabelText("Точка остановки"), { target: { value: "end" } });
  click("Пройти схему");
  await ui.findByText(/Пауза перед шагом end/);
  click("Закрепить выход выбранного шага");
  await ui.findByText(/Результат шага закреплён/);
  click("Снять закрепление");
  await ui.findByText("Закрепление снято");
  click("Продолжить");
  await act(async () => {});
  click("Проба");
  const commands = bodies.map((b) => JSON.parse(b));
  expect(commands.map((c) => c.action)).toEqual(["run", "pin", "unpin", "resume", "exit"]);
  expect(commands[0].breakpoints).toEqual(["end"]);
  expect(commands[1]).toMatchObject({ id: "test", target: "start", draftRevision: 1 });
  expect(commands.slice(1).every((c) => c.id === "test" && !c.input)).toBe(true);
  ui.unmount();
  store.dispose();
});

test("предустановки нагрузки сервера не отправляют лимит другого режима", async () => {
  const { store, bodies } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("button", { name: "Библиотека и доступ" }));
  const mode = await ui.findByLabelText("Нагрузка сервера");
  for (const value of ["eco", "performance", "balanced"]) {
    fireEvent.change(mode, { target: { value } });
    fireEvent.click(ui.getByRole("button", { name: "Сохранить лимит" }));
    await ui.findByText("Лимит сервера сохранён");
    expect(JSON.parse(bodies.at(-1) ?? "{}")).toEqual({ automation_capacity: { mode: value } });
  }
  ui.unmount();
  store.dispose();
});

test("97/100 — выбор неуспешных объектов вне страницы и единый подтверждённый повтор", async () => {
  const { store, bodies, queries } = await fixture();
  const ui = render(<RunDetails store={store} runId="batch" version={2} />);
  fireEvent.click(await ui.findByRole("button", { name: "Выбрать объекты для повтора" }));
  await ui.findByLabelText(/object1/);
  expect(queries.at(-1)?.get("status")).toBe("failed");
  expect(ui.queryByLabelText(/object4/)).toBeNull();
  fireEvent.click(ui.getByText("Выбрать все · 3"));
  fireEvent.click(ui.getByLabelText(/object2/));
  expect(ui.getByText("Повторить 2")).toBeTruthy();
  fireEvent.click(ui.getByLabelText(/object2/));
  fireEvent.click(ui.getByText("Повторить 3"));
  expect(bodies).toHaveLength(0);
  fireEvent.click(ui.getByText("Подтвердить повтор"));
  await ui.findByText(/Новый запуск · child/);
  expect(bodies.map((b) => JSON.parse(b))).toEqual([
    {
      version: 2,
      action: "retry",
      items: [1, 2, 3].map((seq) => ({ id: `object${seq}`, fields: { price: seq }, version: 1 })),
    },
  ]);
  ui.unmount();
  store.dispose();
});

function liveContent() {
  const content = structuredClone(draft.content);
  const [start, end] = content.graph.nodes;
  if (!start || !end) throw Error();
  start.type = "file";
  start.config = { pattern: "*.txt" };
  end.type = "model";
  end.config = { model: "demo", prompt: "Проверь" };
  return content;
}
test("чтение в пробе только для выбранного наблюдения опубликованной версии", async () => {
  const { store, bodies, current } = await fixture(liveContent());
  current.version = 3;
  await store.sync();
  const ui = render(
    <AutomationEditor store={store} draftId={null} renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByText("Проба"));
  fireEvent.change(ui.getByLabelText("Вход пробы"), { target: { value: "read" } });
  await ui.findByRole("option", { name: /file3/ });
  expect(ui.queryByRole("option", { name: /file2/ })).toBeNull();
  expect(ui.getByText("Шаг").hasAttribute("disabled")).toBeTrue();
  fireEvent.change(ui.getByLabelText("Объект источника"), { target: { value: "file3" } });
  fireEvent.click(ui.getByText("Шаг"));
  await ui.findByText(/Пауза перед шагом end/);
  expect(JSON.parse(bodies[0] ?? "{}")).toEqual({
    action: "step",
    source: "start",
    version: 3,
    read: { ref: "file3", version: "rev" },
    breakpoints: [],
  });
  ui.unmount();
  store.dispose();
});

test("согласие на расход модели относится к выбранным полям и одной команде", async () => {
  const { store, bodies, current } = await fixture(liveContent());
  current.version = 3;
  await store.sync();
  const ui = render(
    <AutomationEditor store={store} draftId={null} renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByText("Проба"));
  fireEvent.input(ui.getByLabelText("Поля примера в JSON без секретов"), {
    target: { value: '{"text":"ok","other":"skip"}' },
  });
  fireEvent.change(ui.getByLabelText("Вызов модели"), { target: { value: "end" } });
  fireEvent.click(ui.getByLabelText("text"));
  expect(ui.getByText("Пройти схему").hasAttribute("disabled")).toBeTrue();
  const agree = () => fireEvent.click(ui.getByLabelText(/Разрешаю передать/));
  agree();
  fireEvent.click(ui.getByLabelText("other"));
  expect(ui.getByText("Пройти схему").hasAttribute("disabled")).toBeTrue();
  fireEvent.click(ui.getByLabelText("other"));
  agree();
  fireEvent.click(ui.getByText("Пройти схему"));
  await ui.findByText(/Пауза перед шагом end/);
  expect(JSON.parse(bodies[0] ?? "{}").model).toEqual({
    nodeId: "end",
    name: "demo",
    consent: true,
    fields: ["text"],
  });
  expect(ui.getByText("Продолжить").hasAttribute("disabled")).toBeTrue();
  fireEvent.change(ui.getByLabelText("Вызов модели"), { target: { value: "" } });
  fireEvent.click(ui.getByText("Продолжить"));
  await act(async () => {});
  expect(JSON.parse(bodies[1] ?? "{}").model).toBeUndefined();
  ui.unmount();
  store.dispose();
});

test("по архивному запуску остаётся только просмотр", async () => {
  const { store, bodies } = await fixture(draft.content, "archived");
  const ui = render(<RunDetails store={store} runId="batch" version={2} />);
  await ui.findByLabelText("Версия запуска");
  expect(ui.queryByText("Выбрать объекты для повтора")).toBeNull();
  expect(ui.queryByText("Повторить неудачный шаг")).toBeNull();
  expect(bodies).toEqual([]);
  ui.unmount();
  store.dispose();
});

test("совпавший ID журнала и модели не переносит цель пробы между версиями", async () => {
  const { store, bodies } = await fixture(liveContent());
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("button", { name: "Настроить Итог" }));
  fireEvent.click(ui.getByText("Проба"));
  const version = ui.getByLabelText("Версия для пробы");
  const button = (name: string) => ui.getByRole("button", { name });
  expect(button("Один блок").hasAttribute("disabled")).toBeFalse();
  fireEvent.change(version, { target: { value: "live" } });
  for (const action of ["Один блок", "До шага"]) {
    expect(button(action).hasAttribute("disabled")).toBeTrue();
    fireEvent.click(button(action));
  }
  expect(bodies).toEqual([]);
  const target = ui.getByLabelText("Блок опубликованной версии") as HTMLSelectElement;
  expect(target.value).toBe("");
  expect(within(target).getByRole("option", { name: /Итог.*model.*end/ })).toBeTruthy();
  fireEvent.change(target, { target: { value: "end" } });
  fireEvent.click(button("Один блок"));
  await ui.findByText(/Пауза перед шагом/);
  expect(bodies).toHaveLength(1);
  const cmd = JSON.parse(bodies[0] ?? "{}");
  expect(cmd).toMatchObject({ version: 2, action: "block", target: "end" });
  expect(cmd.draftRevision).toBeUndefined();
  expect(cmd.model).toBeUndefined();
  fireEvent.change(version, { target: { value: "draft" } });
  expect(button("Один блок").hasAttribute("disabled")).toBeFalse();
  fireEvent.change(version, { target: { value: "live" } });
  expect(button("Один блок").hasAttribute("disabled")).toBeTrue();
  ui.unmount();
  store.dispose();
});

test("закрепление пробы требует выбора блока именно в опубликованной версии", async () => {
  const { store, bodies } = await fixture();
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("button", { name: "Настроить manual" }));
  fireEvent.click(ui.getByText("Проба"));
  fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "live" } });
  fireEvent.click(ui.getByText("Шаг"));
  await ui.findByText(/Пауза перед шагом/);
  const pin = ui.getByText("Закрепить выход выбранного шага");
  expect(pin.hasAttribute("disabled")).toBeTrue();
  expect(ui.getByText("Снять закрепление").hasAttribute("disabled")).toBeTrue();
  fireEvent.change(ui.getByLabelText("Блок опубликованной версии"), { target: { value: "start" } });
  fireEvent.click(pin);
  await ui.findByText(/Результат шага закреплён/);
  expect(JSON.parse(bodies[1] ?? "{}")).toEqual({
    version: 2,
    action: "pin",
    id: "test",
    target: "start",
  });
  ui.unmount();
  store.dispose();
});

test("при выборе опубликованной версии недоступна цель, которая есть лишь в черновике", async () => {
  const content = liveContent();
  if (!content.graph.nodes[1] || !content.graph.edges[0]) throw Error();
  content.graph.nodes[1].nodeId = "new";
  content.graph.edges[0].to.nodeId = "new";
  const { store, bodies } = await fixture(content);
  const ui = render(
    <AutomationEditor store={store} draftId="d" renderTools={renderAutomationTools} />,
  );
  fireEvent.click(ui.getByRole("button", { name: "Настроить Итог" }));
  fireEvent.click(ui.getByText("Проба"));
  expect(ui.queryByLabelText("Вызов модели")).toBeNull();
  fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "live" } });
  expect(ui.getByText("Один блок").hasAttribute("disabled")).toBeTrue();
  fireEvent.click(ui.getByText("Шаг"));
  await ui.findByText(/Пауза перед шагом/);
  const cmd = JSON.parse(bodies[0] ?? "{}");
  expect(cmd.version).toBe(2);
  expect(cmd.draftRevision).toBeUndefined();
  expect(cmd.model).toBeUndefined();
  ui.unmount();
  store.dispose();
});
