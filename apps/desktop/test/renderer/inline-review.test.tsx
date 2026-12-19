/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { CanvasAction, CanvasDoc } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { CanvasBody, type Props } from "../../src/renderer/src/canvas/CanvasBody.tsx";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { withDom } from "./setup.ts";

withDom();

const doc: CanvasDoc = {
  id: "report",
  title: "Отчёт",
  format: "text",
  version: 1,
  content: "А Б В",
  changes: [
    { id: "a", start: 0, end: 1, text: "Альфа" },
    { id: "b", start: 2, end: 3, text: "Бета" },
    { id: "c", start: 4, end: 5, text: "Гамма" },
  ],
};

const props = {
  doc,
  value: doc.content,
  view: "document",
  busy: false,
  onLink() {},
  onAsk() {},
  onChange() {},
} as const;

function setup() {
  const onReview = mock<Props["onReview"]>(() => {});
  const ui = render(<CanvasBody {...props} onReview={onReview} />);
  const region = (number: number) => ui.getByRole("region", { name: `Правка ${number}` });
  return { ui, region, onReview };
}

test("при ручном вводе заблокированы соседи, отклонение и массовые решения до отмены", () => {
  const { ui, region, onReview } = setup();
  const second = within(region(2));
  const edit = second.getByLabelText("Изменить");
  fireEvent.click(edit);
  const field = second.getByRole("textbox");
  fireEvent.input(field, { target: { value: "Свой вариант" } });
  expect(ui.getByRole("status").textContent).toMatch(/правк.*2.*отмен/i);
  for (const button of [
    ...within(region(1)).getAllByRole("button"),
    ...within(region(3)).getAllByRole("button"),
    second.getByText("Отклонить"),
    ui.getByLabelText("Предыдущая правка"),
    ui.getByLabelText("Следующая правка"),
    ui.getByText("Принять все"),
    ui.getByText("Отклонить все"),
  ]) {
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
  }
  expect(onReview).not.toHaveBeenCalled();
  expect(second.getByDisplayValue("Свой вариант")).toBe(field);
  fireEvent.keyDown(field, { key: "Escape" });
  expect(document.activeElement).toBe(edit);
  expect(second.getByText("Бета")).toBeTruthy();
  expect(ui.queryByRole("status")).toBeNull();
  fireEvent.click(edit);
  expect(second.getByDisplayValue("Бета")).toBeTruthy();
  fireEvent.click(second.getByLabelText("Отменить изменение"));
  fireEvent.click(ui.getByText("Принять все"));
  expect(onReview.mock.calls).toEqual([[["a", "b", "c"], true]]);
});

test("стрелки переводят фокус и прокручивают к правке в обе стороны по кругу", () => {
  const { ui, region, onReview } = setup();
  const next = ui.getByRole("button", { name: "Следующая правка" });
  const prev = ui.getByRole("button", { name: "Предыдущая правка" });
  for (const [button, number] of [
    [next, 2],
    [next, 3],
    [next, 1],
    [prev, 3],
  ] as const) {
    const node = region(number);
    const scroll = mock(() => {});
    node.scrollIntoView = scroll;
    fireEvent.click(button);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(node);
    expect(node.getAttribute("aria-current")).toBe("true");
    expect(ui.getByText(`Рецензия · ${number} из 3`)).toBeTruthy();
  }
  expect(onReview).not.toHaveBeenCalled();
});

test("одна правка без стрелок, пустой вариант принимается как удаление", () => {
  const onReview = mock<Props["onReview"]>(() => {});
  const single = { ...doc, changes: doc.changes.slice(0, 1) };
  const ui = render(<CanvasBody {...props} doc={single} onReview={onReview} />);
  expect(ui.queryByLabelText("Предыдущая правка")).toBeNull();
  expect(ui.queryByLabelText("Следующая правка")).toBeNull();
  fireEvent.click(ui.getByLabelText("Изменить"));
  fireEvent.input(ui.getByRole("textbox"), { target: { value: "" } });
  fireEvent.click(ui.getByText("Принять"));
  expect(onReview.mock.calls).toEqual([[["a"], true, ""]]);
});

function LiveReview({ session }: { session: CanvasSession }) {
  const state = useSyncExternalStore(session.subscribe, session.get);
  const active = session.doc;
  return (
    active && (
      <CanvasBody
        {...props}
        doc={active}
        value={session.value}
        busy={state.working}
        onReview={session.review}
      />
    )
  );
}

test("ошибка сохранения оставляет ручной текст для повтора, соседние правки остаются", async () => {
  const session = new CanvasSession("test");
  const gate = Promise.withResolvers<CanvasDoc>();
  const actions: CanvasAction[] = [];
  session.connect(
    {
      canvases: async () => [doc],
      canvasHistory: async () => [],
      canvasAction: async (_, action) => {
        actions.push(action);
        if (actions.length === 1) return gate.promise;
        return {
          ...doc,
          version: 2,
          content: "А Я В",
          changes: doc.changes.filter((c) => c.id !== "b"),
        };
      },
    },
    true,
  );
  await Promise.resolve();
  session.open(doc.id);
  await Promise.resolve();
  const ui = render(<LiveReview session={session} />);
  const second = within(ui.getByRole("region", { name: "Правка 2" }));
  fireEvent.click(second.getByLabelText("Изменить"));
  fireEvent.input(second.getByRole("textbox"), { target: { value: "Я" } });
  fireEvent.click(second.getByText("Принять"));
  expect(ui.getByText("Принять все").hasAttribute("disabled")).toBe(true);
  await act(async () => gate.reject(new Error("offline")));
  expect(session.get().error).toBeTruthy();
  expect(second.getByDisplayValue("Я")).toBeTruthy();
  expect(ui.getByText("Принять все").hasAttribute("disabled")).toBe(true);
  await act(async () => {
    fireEvent.click(second.getByText("Принять"));
  });
  const expected: CanvasAction = {
    kind: "review",
    id: doc.id,
    version: 1,
    ids: ["b"],
    accept: true,
    text: "Я",
  };
  expect(actions).toEqual([expected, expected]);
  expect(session.value).toBe("А Я В");
  expect(ui.getByText("Альфа")).toBeTruthy();
  expect(ui.getByText("Гамма")).toBeTruthy();
  expect(ui.getByText("Принять все").hasAttribute("disabled")).toBe(false);
});
