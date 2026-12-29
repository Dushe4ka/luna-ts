/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { AutomationCard, AutomationGraph, AutomationNode } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import {
  arrange,
  diagram,
  fitCamera,
  snapPoint,
  stepsOf,
} from "../../src/renderer/src/views/automation/flow.ts";
import { Graph, type Layout, type Point } from "../../src/renderer/src/views/automation/Graph.tsx";
import { rememberTrial } from "../../src/renderer/src/views/automation/trialData.ts";
import { withDom } from "./setup.ts";

withDom();

function node(nodeId: string, type = "log"): AutomationNode {
  return { nodeId, type, version: 1, inputs: {}, config: {}, label: nodeId };
}
function link(from: string, to: string, port = "out") {
  return { from: { nodeId: from, port }, to: { nodeId: to, port: "in" } };
}
function card(type: string, ...ports: string[]): AutomationCard {
  return {
    type,
    version: 1,
    title: type,
    category: "Логика",
    trigger: type === "manual",
    requires: [],
    ports,
  };
}
const cards = [
  card("manual", "out"),
  card("if", "yes", "no"),
  card("log", "out"),
  card("switch", "default"),
];
function branch(): AutomationGraph {
  return {
    nodes: [node("a", "manual"), node("b", "if"), node("c"), node("d")],
    edges: [link("a", "b"), link("b", "d", "no"), link("b", "c", "yes")],
  };
}
type Props = ComponentProps<typeof Graph>;
function props(options: Partial<Props> = {}): Props {
  return {
    graph: branch(),
    cards,
    positions: {},
    builder: false,
    selected: "",
    remove: mock(),
    move: mock(),
    insert: mock(),
    append: mock(),
    select: mock(),
    ...options,
  };
}
function editor(actions: Props) {
  return (
    <>
      <div className="ae">
        <button type="button">Заголовок</button>
        <input aria-label="Имя" />
        <div className="ae-stage">
          <Graph {...actions} />
        </div>
      </div>
      <button type="button">Вне редактора</button>
    </>
  );
}

function surface(container: HTMLElement) {
  const canvas = container.querySelector<HTMLElement>(".ae-canvas");
  const board = container.querySelector<HTMLElement>(".ae-board");
  if (!canvas || !board) throw new Error("Холст не найден");
  function view() {
    const match = board?.style.transform.match(/translate\((.+)px,\s*(.+)px\) scale\((.+)\)/);
    if (!match) throw new Error("Нет координат камеры");
    return { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) };
  }
  return { canvas, view };
}

test("Режим «Справа» резервирует полосу при закрытой панели, выбор порта не двигает камеру и узлы", () => {
  const actions = props({ docked: true });
  const ui = render(editor(actions));
  const { view, canvas } = surface(ui.container);
  const before = view();
  const positions = () =>
    Array.from(canvas.querySelectorAll<HTMLElement>(".ae-cell"), (n) => [
      n.style.left,
      n.style.top,
    ]);
  const initial = positions();
  ui.rerender(editor({ ...actions, selected: "b", previewPort: "yes" }));
  expect(view()).toEqual(before);
  expect(positions()).toEqual(initial);
  expect(canvas.querySelectorAll(".ae-wires g.ae-lit")).toHaveLength(2);
  expect(canvas.querySelector('.ae-link.ae-lit[aria-label$="· Да"]')).toBeTruthy();
  expect(canvas.querySelector('.ae-link.ae-lit[aria-label$="· Нет"]')).toBeNull();
  ui.rerender(editor({ ...actions, selected: "b", previewPort: null, activeEdge: 1 }));
  expect(canvas.querySelectorAll(".ae-wires g.ae-lit")).toHaveLength(4);
  expect(
    canvas.querySelector('.ae-link[aria-expanded="true"]')?.getAttribute("aria-label"),
  ).toContain("Нет");
  fireEvent.click(ui.getByLabelText("Вставить между b и d · Нет"));
  expect(actions.insert).toHaveBeenCalledWith(1);
  ui.rerender(editor(actions));
  expect(view()).toEqual(before);
  ui.rerender(editor({ ...actions, docked: false }));
  expect(view().scale).toBeGreaterThan(before.scale);
});

test("Панорама и масштаб под указателем посылают всплывающий ae-viewport без повторной отрисовки блоков", () => {
  const vacant = mock(() => false);
  const ui = render(editor(props({ vacant })));
  const { view, canvas } = surface(ui.container);
  const rendered = vacant.mock.calls.length;
  const seen: EventTarget[] = [];
  ui.container.addEventListener("ae-viewport", (e) => {
    if (e.target) seen.push(e.target);
  });
  const start = view();
  fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: 20, clientY: 40 });
  fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 300, clientY: 100 });
  expect(view()).toEqual(start);
  fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 70, clientY: 10 });
  fireEvent.pointerUp(canvas, { pointerId: 1 });
  expect(view()).toEqual({ ...start, x: start.x + 50, y: start.y - 30 });
  fireEvent.wheel(canvas, { deltaX: 12, deltaY: -15 });
  const before = view();
  expect(before.x).toBeCloseTo(start.x + 38);
  expect(before.y).toBeCloseTo(start.y - 15);
  // WheelEvent в happy-dom наследует UIEvent без полей MouseEvent.
  const wheel = new WheelEvent("wheel", { deltaY: -20, bubbles: true, cancelable: true });
  fireEvent(canvas, Object.assign(wheel, { ctrlKey: true, clientX: 122, clientY: 175 }));
  const after = view();
  expect(after.scale).toBeGreaterThan(before.scale);
  expect((122 - after.x) / after.scale).toBeCloseTo((122 - before.x) / before.scale);
  expect((175 - after.y) / after.scale).toBeCloseTo((175 - before.y) / before.scale);
  expect(seen).toEqual([canvas, canvas, canvas]);
  expect(vacant.mock.calls.length).toBe(rendered);
});

test("Клавиши масштаба ограничены редактором и не перехватывают ввод, диалоги и меню", () => {
  const ui = render(editor(props()));
  const { canvas, view } = surface(ui.container);
  const start = view();
  const header = ui.getByText("Заголовок");
  for (const target of [ui.getByText("Вне редактора"), ui.getByLabelText("Имя"), document.body]) {
    target.focus();
    expect(fireEvent.keyDown(target, { key: "+" })).toBe(true);
  }
  for (const role of ["dialog", "menu", "textbox", "combobox"]) {
    const el = document.createElement("div");
    el.setAttribute("role", role);
    canvas.append(el);
    expect(fireEvent.keyDown(el, { key: "+" })).toBe(true);
    el.remove();
  }
  for (const keys of [
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    { isComposing: true },
  ]) {
    fireEvent.keyDown(canvas, { key: "+", ...keys });
  }
  expect(view()).toEqual(start);
  expect(fireEvent.keyDown(header, { key: "0" })).toBe(false);
  expect(view().scale).toBe(1);
  fireEvent.keyDown(canvas, { key: "+" });
  expect(view().scale).toBeCloseTo(1.12);
  fireEvent.keyDown(canvas, { key: "-" });
  expect(view().scale).toBeCloseTo(1);
  fireEvent.keyDown(canvas, { key: "1" });
  expect(view()).toEqual(start);
  fireEvent.click(ui.getByLabelText("Увеличить"));
  expect(view().scale).toBeGreaterThan(start.scale);
  fireEvent.click(ui.getByLabelText("Уменьшить"));
  expect(view().scale).toBeCloseTo(start.scale);
  fireEvent.click(ui.getByLabelText("Масштаб 100%"));
  expect(view().scale).toBe(1);
  fireEvent.click(ui.getByLabelText("Вместить схему"));
  expect(view()).toEqual(start);
});

function AlignExample({ actions, reset }: { actions: Props; reset: () => void }) {
  const [positions, set] = useState<Layout>({ a: { x: -1200, y: -800 } });
  return editor({
    ...actions,
    positions,
    align: () => {
      reset();
      set({});
    },
  });
}

test("Выровнять вмещает уже сброшенные координаты по кнопке и Shift+1", () => {
  const reset = mock();
  const ui = render(<AlignExample actions={props()} reset={reset} />);
  const { view, canvas } = surface(ui.container);
  const before = view();
  const align = ui.getByRole("button", { name: "Выровнять" });
  expect(align.getAttribute("aria-keyshortcuts")).toBe("Shift+1");
  fireEvent.click(align);
  const aligned = view();
  expect(aligned.scale).toBeGreaterThan(before.scale);
  fireEvent.wheel(canvas, { deltaX: 120 });
  fireEvent.keyDown(canvas, { key: "!", code: "Digit1", shiftKey: true });
  expect(reset).toHaveBeenCalledTimes(2);
  expect(view()).toEqual(aligned);
});

test("Перенос даёт направляющие, Alt отменяет привязку, отпускание до кадра сохраняет последнее движение", async () => {
  const actions = props({ positions: { a: { x: 50, y: 50 }, b: { x: 250, y: 100 } } });
  const ui = render(editor(actions));
  const { canvas } = surface(ui.container);
  fireEvent.keyDown(canvas, { key: "0" });
  const node = ui.getByLabelText("Настроить a");
  const start = { button: 0, pointerId: 4, clientX: 10, clientY: 20 };
  const end = { ...start, clientX: 211, clientY: 73 };
  fireEvent.pointerDown(node, start);
  fireEvent.pointerMove(node, end);
  await act(async () => {
    await new Promise(requestAnimationFrame);
  });
  expect(canvas.querySelectorAll(".ae-guide")).toHaveLength(2);
  expect(node.parentElement?.style.left).toBe("250px");
  expect(actions.move).not.toHaveBeenCalled();
  fireEvent.pointerCancel(node, end);
  expect(canvas.querySelector(".ae-guide")).toBeNull();
  expect(actions.move).not.toHaveBeenCalled();
  fireEvent.pointerDown(node, start);
  fireEvent.pointerMove(node, end);
  fireEvent.pointerMove(node, { ...end, altKey: true });
  fireEvent.pointerUp(node, { ...end, altKey: true });
  fireEvent.click(node, { detail: 1 });
  expect(actions.select).not.toHaveBeenCalled();
  expect(actions.move).toHaveBeenCalledTimes(1);
  expect(actions.move).toHaveBeenCalledWith(
    "a",
    expect.objectContaining({ x: 251, y: 103, offset: expect.any(Object) }),
  );
  fireEvent.keyDown(node, { key: "ArrowRight" });
  expect(actions.move).toHaveBeenCalledWith(
    "a",
    expect.objectContaining({ x: 66, y: 50, offset: expect.any(Object) }),
  );
});

test("Привязка выбирает ближайшую ось в пределах шести экранных пикселей", () => {
  const cells = new Map<string, Point>([
    ["a", { x: 30, y: 99 }],
    ["b", { x: 38, y: 80 }],
    ["c", { x: 34, y: 72 }],
  ]);
  expect(snapPoint(cells, "a", { x: 30, y: 99 }, 0.5, false).p).toEqual({ x: 34, y: 99 });
  expect(snapPoint(cells, "a", { x: 30, y: 99 }, 1.9, false).guides).toEqual({});
  expect(snapPoint(cells, "a", { x: 33, y: 71 }, 0.5, true).guides).toEqual({});
});

test("Объединение, цикл, петля и свободные выходы switch сохраняют индексы и точки вставки", () => {
  const graph = branch();
  graph.nodes.push({ ...node("join", "switch"), config: { cases: [{ port: "custom" }, "other"] } });
  graph.edges.push(
    link("c", "join"),
    link("d", "join"),
    link("join", "b", "custom"),
    link("join", "join", "default"),
  );
  const actions = props({ graph });
  const ui = render(editor(actions));
  const { canvas } = surface(ui.container);
  expect(canvas.querySelectorAll(".ae-node[data-node-id]")).toHaveLength(5);
  expect(canvas.querySelectorAll(".ae-wires .ae-route-tip")).toHaveLength(graph.edges.length);
  const curves = Array.from(canvas.querySelectorAll(".ae-wires .ae-route-line"), (path) =>
    path.getAttribute("d"),
  );
  expect(curves.every((path) => path?.includes("C") && !path.includes("NaN"))).toBe(true);
  expect(curves.filter((path) => path?.includes("H"))).toHaveLength(2);
  const back = "Вставить между join и b · custom";
  fireEvent.click(ui.getByLabelText(back));
  expect(actions.insert).toHaveBeenCalledWith(5);
  fireEvent.click(ui.getByLabelText("Добавить шаг после «join» · other"));
  expect(actions.append).toHaveBeenCalledWith("join", "other");
  ui.rerender(editor({ ...actions, builder: true }));
  expect(ui.getByLabelText(back)).toBeTruthy();
  expect(ui.getByLabelText("Вставить между join и join · Иначе")).toBeTruthy();
  expect(ui.getAllByLabelText(/^Вставить между /)).toHaveLength(7);
});

test("«Выбрать событие» оставляет линию к следующему шагу без команд вставки в обоих режимах", () => {
  const actions = props({ vacant: (id) => id === "a", replace: mock() });
  const ui = render(editor(actions));
  expect(ui.container.querySelectorAll(".ae-wires .ae-route-tip")).toHaveLength(3);
  for (const builder of [false, true]) {
    ui.rerender(editor({ ...actions, builder }));
    expect(ui.queryByLabelText("Вставить между a и b")).toBeNull();
    expect(ui.getByLabelText("Вставить между b и c · Да")).toBeTruthy();
    const empty = ui.getByLabelText("Выбрать событие");
    fireEvent.keyDown(empty, { key: "ArrowRight" });
    fireEvent.click(empty);
  }
  expect(actions.replace).toHaveBeenCalledTimes(2);
  expect(actions.move).not.toHaveBeenCalled();
});

test("Проба отмечает маршрут в блоках, SVG и кнопках только на пройденных рёбрах", () => {
  const graph = branch();
  rememberTrial(graph, {
    id: "trial",
    status: "ok",
    steps: ["a", "b", "c"].map((nodeId) => ({
      nodeId,
      stepId: nodeId,
      simulated: false,
      value: true,
    })),
  });
  const ui = render(editor(props({ graph, selected: "b", previewPort: "no" })));
  expect(ui.container.querySelectorAll('.ae-cell[data-route="done"]')).toHaveLength(3);
  expect(
    ui.container.querySelectorAll('.ae-wires g[data-route="done"] .ae-route-line + .ae-route-tip'),
  ).toHaveLength(2);
  expect(ui.container.querySelectorAll('.ae-link[data-route="done"]')).toHaveLength(2);
  expect(ui.getByLabelText("Вставить между b и c · Да").dataset.route).toBe("done");
  expect(ui.getByLabelText("Вставить между b и d · Нет").dataset.route).toBeUndefined();
});

test("Вместить учитывает удалённые координаты и все кнопки даже в большой схеме", () => {
  const steps = stepsOf(branch(), cards);
  const cells = arrange(steps, 184, { a: { x: -950, y: 1500 }, d: { x: 5800, y: -1700 } });
  const { bounds, wires } = diagram(steps, 184, cells);
  const box = { width: 700, height: 540 };
  const view = fitCamera(box, bounds);
  expect(view.scale).toBeLessThan(0.36);
  for (const p of [...cells.values(), ...wires]) {
    expect(view.x + view.scale * p.x).toBeGreaterThan(0);
    expect(view.x + view.scale * p.x).toBeLessThan(box.width);
    expect(view.y + view.scale * p.y).toBeGreaterThan(70);
    expect(view.y + view.scale * p.y).toBeLessThan(box.height - 70);
  }
});

test("Подпись сравнения суммы использует разбор правила, валюту источника и не раскрывает другие поля", () => {
  const source = { ...node("a", "read"), config: { extract: "amount" } };
  function condition(text: string, input: AutomationNode = source) {
    return editor(
      props({
        graph: {
          nodes: [
            input,
            { ...node("b", "if"), inputs: { condition: { kind: "expression", text } } },
          ],
          edges: [link("a", "b")],
        },
      }),
    );
  }
  const ui = render(condition("{{a.amount > 500000}}"));
  const caption = () =>
    ui.container
      .querySelector('.ae-node[data-node-id="b"] small')
      ?.textContent?.replaceAll("\u00a0", " ");
  expect(caption()).toBe("Сумма > 500 000 ₽");
  ui.rerender(condition("{{a.amount >= 800000}}", node("a", "form")));
  expect(caption()).toBe("Сумма ≥ 800 000");
  for (const text of [
    '{{a.amount == "секрет"}}',
    "{{a.password == 123456}}",
    "{{a.hidden.amount > 500}}",
  ]) {
    ui.rerender(condition(text));
    expect(caption()).toBe("Выбор ветки");
    expect(ui.container.innerHTML).not.toContain("секрет");
    expect(ui.container.innerHTML).not.toContain("123456");
  }
});

test("Конечное согласование раскрывается через один плюс, Escape возвращает фокус, подключённые ветки не сворачиваются", () => {
  const graph = { nodes: [node("a", "approval"), node("b")], edges: [] };
  const actions = props({ graph });
  const ui = render(editor(actions));
  const toggle = () => ui.getByLabelText("Показать выходы шага «a»");
  const approved = "Добавить шаг после «a» · Согласовано";
  expect(ui.queryByLabelText(approved)).toBeNull();
  expect(ui.container.querySelectorAll(".ae-wires g")).toHaveLength(2);
  fireEvent.click(toggle());
  expect(document.activeElement).toBe(ui.getByLabelText(approved));
  expect(ui.getAllByLabelText(/^Добавить шаг после «a»/)).toHaveLength(4);
  fireEvent.keyDown(ui.getByLabelText(approved), { key: "Escape" });
  expect(document.activeElement).toBe(toggle());
  fireEvent.click(toggle());
  fireEvent.click(ui.getByLabelText("Добавить шаг после «a» · Срок истёк"));
  expect(actions.append).toHaveBeenCalledWith("a", "timeout");
  ui.rerender(editor({ ...actions, selected: "a" }));
  expect(ui.getAllByLabelText(/^Добавить шаг после «a»/)).toHaveLength(4);
  ui.rerender(editor({ ...actions, graph: { ...graph, edges: [link("a", "b", "approved")] } }));
  expect(ui.getByLabelText("Вставить между a и b · Согласовано")).toBeTruthy();
  expect(ui.getAllByLabelText(/^Добавить шаг после «a»/)).toHaveLength(3);
});

for (const gesture of ["сдвиг", "масштаб", "масштаб и сдвиг"]) {
  test(`«У блока» → «Проба» → «У блока» сохраняет ручной обзор и колонки · ${gesture}`, () => {
    const actions = props({ selected: "c", docked: false });
    const ui = render(editor(actions));
    const { canvas, view } = surface(ui.container);
    const cell = ui.getByLabelText("Настроить c").parentElement;
    if (gesture.includes("масштаб")) fireEvent.click(ui.getByLabelText("Увеличить"));
    if (gesture.includes("сдвиг")) {
      fireEvent.pointerDown(canvas, { button: 0, pointerId: 7, clientX: 20, clientY: 40 });
      fireEvent.pointerMove(canvas, { pointerId: 7, clientX: 185, clientY: 82 });
      fireEvent.pointerUp(canvas, { pointerId: 7 });
    }
    const manual = view();
    const column = cell?.style.left;
    for (const docked of [true, false]) {
      ui.rerender(editor({ ...actions, docked }));
      expect(view()).toEqual(manual);
      expect(cell?.style.left).toBe(column);
    }
    ui.rerender(editor({ ...actions, docked: true }));
    fireEvent.keyDown(canvas, { key: "1" });
    expect(view()).not.toEqual(manual);
    expect(cell?.style.left).not.toBe(column);
  });
}

test("После «Вместить» ниже 36% клавиша минус и прокрутка вниз не увеличивают схему", () => {
  const ui = render(editor(props({ positions: { d: { x: 6000, y: 3200 } } })));
  const { canvas, view } = surface(ui.container);
  fireEvent.click(ui.getByLabelText("Вместить схему"));
  const fitted = view();
  expect(fitted.scale).toBeLessThan(0.36);
  expect(ui.getByLabelText("Уменьшить").matches(":disabled")).toBe(true);
  fireEvent.keyDown(canvas, { key: "-" });
  expect(view()).toEqual(fitted);
  const wheel = new WheelEvent("wheel", { deltaY: 24, bubbles: true, cancelable: true });
  fireEvent(canvas, Object.assign(wheel, { metaKey: true, clientX: 32, clientY: 100 }));
  expect(view()).toEqual(fitted);
  fireEvent.keyDown(canvas, { key: "+" });
  expect(view().scale).toBeGreaterThan(fitted.scale);
});

test("Ручное смещение сохраняется относительно своей колонки при смене ширины и вставке", () => {
  const steps = stepsOf(branch(), cards);
  const positions = { b: { x: 341, y: 140, offset: { x: 16, y: -8 } } };
  for (const gap of [271, 184, 226]) {
    const base = arrange(steps, gap, {}).get("b");
    const moved = arrange(steps, gap, positions).get("b");
    if (!base) throw new Error("Нет условия");
    expect(moved).toEqual({ x: base.x + 16, y: base.y - 8 });
  }
  const shifted = steps.map((s) => ({ ...s, column: s.column + 1 }));
  expect(arrange(shifted, 184, positions).get("b")?.x).toBe(54 + 184 * 2 + 16);
});
