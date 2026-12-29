/** @jsxImportSource react */
import { afterEach, expect, test } from "bun:test";
import { type AutomationDebugCommand, type AutomationTrial, LunaClient } from "@luna/client";
import type { AutomationDraft, AutomationGraph, AutomationNode } from "@luna/protocol";
import { AutomationsStore } from "@luna/react";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { Debugger } from "../../src/renderer/src/views/automation/Debugger.tsx";
import { Graph } from "../../src/renderer/src/views/automation/Graph.tsx";
import {
  rememberTrial,
  useTrialOutputs,
} from "../../src/renderer/src/views/automation/trialData.ts";
import { useTrialRoute } from "../../src/renderer/src/views/automation/trialRoute.ts";
import { ToolPane } from "../../src/renderer/src/views/automation/Workbench.tsx";
import { withDom } from "./setup.ts";

withDom();

function node(nodeId: string, type = "log", label = nodeId): AutomationNode {
  return { nodeId, type, label, version: 1, config: {}, inputs: {} };
}

function edge(from: string, to: string, port = "out") {
  return { from: { nodeId: from, port }, to: { nodeId: to, port: "in" } };
}

function branch(): AutomationGraph {
  return {
    nodes: [
      node("start", "manual", "Заявка"),
      node("test", "if", "Условие"),
      node("accept", "notify", "Уведомление"),
      node("skip", "log", "В журнал"),
    ],
    edges: [edge("start", "test"), edge("test", "accept", "yes"), edge("test", "skip", "no")],
  };
}

function trial(...ids: string[]): AutomationTrial {
  return {
    id: "trial",
    status: "ok",
    steps: ids.map((nodeId, i) => ({
      nodeId,
      stepId: String(i),
      simulated: nodeId === "accept",
      value: { amount: 73000, token: "secret-key", chat_id: "hidden-chat" },
    })),
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function replace(key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(window, key);
  Object.defineProperty(window, key, { configurable: true, writable: true, value });
  cleanups.push(() => {
    if (original) Object.defineProperty(window, key, original);
    else Reflect.deleteProperty(window, key);
  });
}

// Двигаем только таймеры маршрута, без ожидания реальных двух секунд.
function clock() {
  let id = 0;
  let elapsed = 0;
  const pending = new Map<number, { callback: () => void; delay: number }>();
  replace("setTimeout", (callback: () => void, delay: number) => {
    pending.set(++id, { callback, delay });
    return id;
  });
  replace("clearTimeout", (key: number) => pending.delete(key));
  function tick() {
    const entry = pending.entries().next().value;
    if (!entry) throw Error("Нет таймера пробы");
    pending.delete(entry[0]);
    elapsed += entry[1].delay;
    act(() => entry[1].callback());
  }
  return { tick, pending, time: () => elapsed };
}

test("Подсвечивает только выполненную ветку. Пауза, продолжение и закрепление не дублируют шаги", () => {
  const graph = branch();
  const time = clock();
  const { result } = renderHook(() => useTrialRoute(graph));
  const paused = { ...trial("start", "test"), status: "paused", next: "accept" };
  act(() => {
    rememberTrial(graph, paused);
  });
  expect(result.current.node("start")).toBe("active");
  expect(result.current.edge(0)).toBeUndefined();
  time.tick();
  expect(result.current.node("start")).toBe("done");
  expect(result.current.edge(0)).toBe("active");
  expect(result.current.node("test")).toBe("active");
  time.tick();
  expect(result.current.edge(0)).toBe("done");
  expect(result.current.node("accept")).toBeUndefined();
  expect(result.current.edge(1)).toBeUndefined();
  expect(time.pending.size).toBe(0);
  const finished = trial("start", "test", "accept");
  act(() => {
    rememberTrial(graph, finished);
  });
  expect(result.current.edge(0)).toBe("done");
  expect(result.current.edge(1)).toBe("active");
  expect(result.current.edge(2)).toBeUndefined();
  expect(result.current.edge(undefined)).toBeUndefined();
  expect(result.current.node("skip")).toBeUndefined();
  time.tick();
  act(() => {
    rememberTrial(graph, structuredClone(finished));
  });
  expect(result.current.node("accept")).toBe("done");
  expect(time.pending.size).toBe(0);
});

test("И схема, и список отмечают одинаковые шаги и только занятые выходы нужной ветки", () => {
  const graph = branch();
  const noop = () => {};
  const props = {
    graph,
    cards: [],
    selected: "",
    positions: {},
    select: noop,
    remove: noop,
    insert: noop,
    move: noop,
    append: noop,
  };
  const { container, rerender } = render(<Graph {...props} builder={false} />);
  const time = clock();
  act(() => {
    rememberTrial(graph, trial("start", "test", "skip"));
  });
  time.tick();
  expect(
    container
      .querySelector('.ae-wires g[data-route="active"] .ae-route-line')
      ?.getAttribute("pathLength"),
  ).toBe("1");
  expect(container.querySelectorAll(".ae-route-dot")).toHaveLength(1);
  time.tick();
  expect(container.querySelector('.ae-link[data-route="active"] b')?.textContent).toBe("Нет");
  time.tick();
  expect(container.querySelectorAll('.ae-wires g[data-route="done"] .ae-route-tip')).toHaveLength(
    2,
  );
  expect(container.querySelectorAll('.ae-cell[data-route="done"]')).toHaveLength(3);
  expect(container.querySelectorAll(".ae-route-dot")).toHaveLength(0);
  rerender(<Graph {...props} builder />);
  expect(container.querySelectorAll('.ae-step[data-route="done"]')).toHaveLength(3);
  expect(container.querySelectorAll('.ae-link[data-route="done"]')).toHaveLength(2);
  expect(container.querySelector('.ae-link[data-free="true"][data-route]')).toBeNull();
});

test("Правка с прежними рёбрами прерывает маршрут, сохраняя примеры других узлов для инспектора", () => {
  const graph = branch();
  const changed = {
    ...graph,
    nodes: graph.nodes.map((n) => (n.nodeId === "test" ? { ...n, label: "Другое" } : n)),
  };
  const time = clock();
  const ui = renderHook((g) => ({ route: useTrialRoute(g), outputs: useTrialOutputs(g) }), {
    initialProps: graph,
  });
  act(() => {
    rememberTrial(graph, trial("start", "test", "accept"));
  });
  expect(time.pending.size).toBe(1);
  ui.rerender(changed);
  expect(time.pending.size).toBe(0);
  expect(ui.result.current.route.node("start")).toBeUndefined();
  expect(ui.result.current.route.edge(0)).toBeUndefined();
  expect(ui.result.current.outputs?.size).toBe(3);
  ui.rerender(graph);
  expect(time.pending.size).toBe(0);
  act(() => {
    rememberTrial(graph, { ...trial("start"), id: "new" });
  });
  expect(ui.result.current.route.node("accept")).toBeUndefined();
  expect(time.pending.size).toBe(1);
  ui.unmount();
  expect(time.pending.size).toBe(0);
});

test("Системное уменьшение движения и настройка Luna показывают итог без таймеров", () => {
  const graph = branch();
  const time = clock();
  const media = Object.assign(new EventTarget(), { matches: true });
  replace("matchMedia", () => media);
  const { result } = renderHook(() => useTrialRoute(graph));
  act(() => {
    rememberTrial(graph, trial("start", "test", "skip"));
  });
  expect(result.current.edge(2)).toBe("done");
  expect(time.pending.size).toBe(0);
  document.documentElement.dataset.motion = "reduce";
  cleanups.push(() => {
    delete document.documentElement.dataset.motion;
  });
  media.matches = false;
  act(() => {
    media.dispatchEvent(new Event("change"));
  });
  act(() => {
    rememberTrial(graph, trial("accept"));
  });
  expect(result.current.node("accept")).toBe("done");
  expect(result.current.edge(1)).toBeUndefined();
  expect(time.pending.size).toBe(0);
});

test("Параллельные ветви, неоднозначные входы, скрытые шаги и выход ошибки не создают ложных связей", () => {
  const graph: AutomationGraph = {
    nodes: [
      node("fork", "parallel"),
      node("a"),
      node("b"),
      node("c"),
      node("both", "join"),
      node("end"),
    ],
    edges: [
      edge("fork", "a", "left"),
      edge("fork", "b", "right"),
      edge("a", "c"),
      edge("b", "both"),
      edge("c", "both"),
      edge("both", "end", "error"),
    ],
  };
  rememberTrial(graph, trial("fork", "a", "b", "c", "both", "inside", "end"));
  const { result } = renderHook(() => useTrialRoute(graph));
  expect(graph.edges.map((_, i) => result.current.edge(i))).toEqual([
    "done",
    "done",
    "done",
    undefined,
    undefined,
    undefined,
  ]);
  expect(result.current.node("inside")).toBeUndefined();
  act(() => {
    rememberTrial(graph, null, { error: "b" });
  });
  expect(result.current.node("b")).toBe("error");
  expect(result.current.edge(1)).toBeUndefined();
  expect(result.current.node("a")).toBeUndefined();
  act(() => {
    rememberTrial(graph, null);
  });
  expect(result.current.node("b")).toBeUndefined();
});

test("Ожидание объединения, два выхода к одному шагу и возврат цикла не рисуют переход", () => {
  const graph: AutomationGraph = {
    nodes: [node("join", "join"), node("loop", "loop"), node("cond", "if"), node("next")],
    edges: [
      edge("loop", "cond", "body"),
      edge("cond", "next", "yes"),
      edge("cond", "next", "no"),
      edge("loop", "join", "done"),
    ],
  };
  const run = trial("loop", "cond", "next", "loop", "join");
  const last = run.steps.at(-1);
  if (last) last.value = null;
  rememberTrial(graph, run);
  const { result } = renderHook(() => useTrialRoute(graph));
  expect(result.current.node("join")).toBeUndefined();
  expect(result.current.node("loop")).toBe("done");
  expect(graph.edges.map((_, i) => result.current.edge(i))).toEqual([
    "done",
    undefined,
    undefined,
    undefined,
  ]);
});

test("10 000 шагов не оставляют таймеров и укладываются в 2,4 секунды", () => {
  const ids = Array.from({ length: 256 }, (_, i) => String(i));
  const graph = {
    nodes: ids.map((id) => node(id)),
    edges: ids.slice(1).map((id, i) => edge(String(i), id)),
  };
  const time = clock();
  const { result } = renderHook(() => useTrialRoute(graph));
  act(() => {
    rememberTrial(graph, trial(...Array.from({ length: 10000 }, (_, i) => String(i % 256))));
  });
  for (let i = 0; time.pending.size && i < 12; i++) {
    expect(time.pending.size).toBe(1);
    time.tick();
  }
  expect(time.time()).toBeLessThanOrEqual(2400);
  expect(time.pending.size).toBe(0);
  expect(result.current.node("255")).toBe("done");
  expect(result.current.edge(254)).toBe("done");
});

async function debuggerView(reply: (cmd: AutomationDebugCommand) => Response, dirty = false) {
  const graph = branch();
  const draft: AutomationDraft = {
    automationId: "a",
    sessionId: "s",
    draftId: "d",
    revision: 3,
    definitionRevision: 2,
    baseVersion: 2,
    title: "Проверка",
    updatedAt: 0,
    content: { schemaVersion: 1, settings: {}, dependencies: [], permissions: [], graph },
  };
  const definition = {
    automationId: "a",
    sessionId: "s",
    draftId: "d",
    revision: 2,
    currentVersion: 2,
    state: "active",
    title: draft.title,
    createdAt: 0,
    updatedAt: 0,
  };
  const calls: AutomationDebugCommand[] = [];
  const client = new LunaClient({
    baseUrl: "http://fake.test",
    token: "fake",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/events")) return new Response(new ReadableStream());
      if (path.endsWith("/automations")) return Response.json({ seq: 2, items: [definition] });
      if (path.endsWith("/a"))
        return Response.json({ definition, draft, published: draft.content });
      if (path.endsWith("/runs")) return Response.json({ runs: [] });
      if (path.endsWith("/debug")) {
        const cmd: AutomationDebugCommand = JSON.parse(String(init.body));
        calls.push(cmd);
        if (cmd.action === "exit") return Response.json({ ...trial(), status: "cancelled" });
        return reply(cmd);
      }
      throw Error("Неожиданный запрос");
    },
  });
  const store = new AutomationsStore({ client, sessionId: "s" });
  cleanups.push(() => store.dispose());
  await store.select("a");
  const route = renderHook(() => useTrialRoute(graph));
  const panel = (dirty: boolean) => (
    <ToolPane name="Проба" close={() => {}}>
      <Debugger
        store={store}
        draft={draft}
        dirty={dirty}
        selectedId="accept"
        path={[]}
        apply={() => false}
        until
      />
    </ToolPane>
  );
  const ui = render(panel(dirty));
  return { ui, calls, route: route.result, saved: () => ui.rerender(panel(false)) };
}

test("Меню фокусирует объяснение до сохранения, затем кнопку без автозапуска. until останавливается перед целью", async () => {
  const { ui, calls, route, saved } = await debuggerView(
    (cmd) =>
      Response.json(
        cmd.action === "until"
          ? { ...trial("start", "test"), status: "paused", next: "accept" }
          : trial("start", "test", "accept"),
      ),
    true,
  );
  expect(
    document.activeElement === ui.getByText(/Сохраните черновик.*Проверить до шага/),
  ).toBeTrue();
  expect(calls).toHaveLength(0);
  saved();
  const button = ui.getByRole("button", { name: "Проверить до шага" });
  expect(document.activeElement === button).toBeTrue();
  expect(calls).toHaveLength(0);
  fireEvent.click(button);
  await ui.findByText(/Пауза перед шагом accept/);
  expect(calls).toEqual([
    {
      action: "until",
      version: 2,
      draftRevision: 3,
      source: "start",
      target: "accept",
      input: { id: "example", fields: {} },
      breakpoints: [],
    },
  ]);
  expect(route.current.node("accept")).toBeUndefined();
  fireEvent.click(ui.getByRole("button", { name: "Продолжить" }));
  await ui.findByText(/Проба завершена/);
  expect(ui.getByText(/Ветка «Да»/)).toBeTruthy();
  expect(ui.getByText(/accept · Имитация/)).toBeTruthy();
  expect(ui.queryByText(/Ветка «Нет»/)).toBeNull();
  expect(ui.container.querySelector("pre")).toBeNull();
  fireEvent.click(ui.getByText("Уведомление"));
  await ui.findByText(/"amount": 73000/);
  expect(ui.container.innerHTML).not.toMatch(/secret-key|hidden-chat|chat_id/);
  fireEvent.click(ui.getByRole("button", { name: "Закрыть пробу" }));
  await ui.findByText("Пройти схему");
  expect(route.current.node("accept")).toBeUndefined();
  expect(route.current.edge(0)).toBeUndefined();
});

test("Если до цели не дошли, видна фактическая ветка. Отдельная версия не подсвечивает черновик", async () => {
  const { ui, route } = await debuggerView(() => Response.json(trial("start", "test", "skip")));
  fireEvent.click(ui.getByRole("button", { name: "Проверить до шага" }));
  await ui.findByText(/Шаг «Уведомление» не встретился/);
  expect(ui.getByText(/Ветка «Нет»/)).toBeTruthy();
  expect(route.current.node("accept")).toBeUndefined();
  expect(route.current.node("start")).toBeDefined();
  fireEvent.change(ui.getByLabelText("Версия для пробы"), { target: { value: "live" } });
  expect(route.current.node("start")).toBeUndefined();
  fireEvent.click(ui.getByRole("button", { name: "Пройти схему" }));
  await ui.findByText(/Проба завершена/);
  expect(route.current.node("start")).toBeUndefined();
  expect(route.current.edge(0)).toBeUndefined();
});

test("При отказе сервера отмечает только указанный им узел, без пути к нему", async () => {
  const { ui, route } = await debuggerView(() =>
    Response.json({ error: "invalid_request", nodeId: "test" }, { status: 422 }),
  );
  fireEvent.click(ui.getByRole("button", { name: "Проверить до шага" }));
  await ui.findByText(/Шаг «Условие»/);
  expect(route.current.node("test")).toBe("error");
  expect(route.current.node("accept")).toBeUndefined();
  expect(route.current.edge(0)).toBeUndefined();
});
