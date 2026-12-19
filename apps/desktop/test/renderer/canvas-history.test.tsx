/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { CanvasDoc, CanvasVersion } from "@luna/protocol";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import {
  CanvasHistory,
  type CanvasHistoryProps,
} from "../../src/renderer/src/canvas/CanvasHistory.tsx";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { withDom } from "./setup.ts";

withDom();

function setup() {
  const doc: CanvasDoc = {
    id: "d",
    title: "Черновик",
    format: "text",
    version: 5,
    content: "Сейчас",
    changes: [],
  };
  const state = new CanvasSession("s").get();
  const session = {
    sessionId: "s",
    doc,
    get: () => state,
    flush: mock(async () => true),
    restore: mock(async (_text: string, _base: number) => true),
  };
  const requests: {
    version: number;
    signal: AbortSignal | undefined;
    resolve: (v: CanvasVersion) => void;
    reject: (e: Error) => void;
  }[] = [];
  const client = {
    canvasVersions: mock(async (_sid: string, _id: string, _signal?: AbortSignal) =>
      [5, 3, 1].map((version) => ({ version, createdAt: 0 })),
    ),
    canvasVersion: mock((_sid: string, _id: string, version: number, signal?: AbortSignal) => {
      const { promise, resolve, reject } = Promise.withResolvers<CanvasVersion>();
      requests.push({ version, signal, resolve, reject });
      return promise;
    }),
  };
  const props = {
    session,
    doc,
    busy: false,
    client,
    onClose: mock(() => {}),
  } satisfies CanvasHistoryProps;
  return { props, requests, state };
}

test("после flush запрашивается только выбранная версия, поздний ответ игнорируется", async () => {
  const { props, requests } = setup();
  const saved = Promise.withResolvers<boolean>();
  props.session.flush.mockImplementation(() => saved.promise);
  const ui = render(<CanvasHistory {...props} />);
  const restore = ui.getByRole("button", { name: "Восстановить" }) as HTMLButtonElement;
  expect(restore.disabled).toBe(true);
  expect(props.client.canvasVersions).not.toHaveBeenCalled();
  await act(async () => saved.resolve(true));
  const select = ui.getByRole("combobox", { name: "Версия" });
  expect(requests.map((r) => r.version)).toEqual([3]);
  fireEvent.change(select, { target: { value: "1" } });
  expect(requests[0]?.signal?.aborted).toBe(true);
  expect(requests.map((r) => r.version)).toEqual([3, 1]);
  await act(async () => requests[1]?.resolve({ version: 1, createdAt: 0, content: "" }));
  await act(async () => requests[0]?.resolve({ version: 3, createdAt: 0, content: "Опоздавший" }));
  expect(ui.getByText("Пустой документ")).toBeTruthy();
  expect(restore.disabled).toBe(false);
  await act(async () => {
    fireEvent.click(restore);
  });
  expect(props.session.restore).toHaveBeenCalledWith("", 5);
  expect(props.onClose).toHaveBeenCalledTimes(1);
});

test("текущая версия локальна, при переключении старый текст нельзя восстановить", async () => {
  const { props, requests } = setup();
  const ui = render(<CanvasHistory {...props} />);
  await waitFor(() => expect(requests.map((r) => r.version)).toEqual([3]));
  const select = ui.getByRole("combobox");
  const restore = ui.getByRole("button", { name: "Восстановить" }) as HTMLButtonElement;
  await act(async () => requests[0]?.resolve({ version: 3, createdAt: 0, content: "Раньше" }));
  expect(restore.disabled).toBe(false);
  fireEvent.change(select, { target: { value: "5" } });
  expect(ui.getByText("Сейчас")).toBeTruthy();
  expect(requests).toHaveLength(1);
  expect(restore.disabled).toBe(true);
  fireEvent.change(select, { target: { value: "1" } });
  expect(restore.disabled).toBe(true);
  expect(ui.queryByText("Сейчас")).toBeNull();
  await act(async () => requests[1]?.reject(Error("404")));
  expect(ui.getByRole("alert").textContent).toContain("Не удалось загрузить версию");
  expect(restore.disabled).toBe(true);
  fireEvent.change(select, { target: { value: "3" } });
  ui.unmount();
  expect(requests[2]?.signal?.aborted).toBe(true);
});

test("при конфликте версий, запрете записи или рецензии восстановление заблокировано", async () => {
  const { props, requests } = setup();
  const ui = render(<CanvasHistory {...props} busy />);
  await waitFor(() => expect(requests.length).toBe(1));
  await act(async () => requests[0]?.resolve({ version: 3, createdAt: 0, content: "Раньше" }));
  const restore = ui.getByRole("button", { name: "Восстановить" }) as HTMLButtonElement;
  expect(restore.disabled).toBe(true);
  ui.rerender(
    <CanvasHistory
      {...props}
      doc={{ ...props.doc, changes: [{ id: "p", start: 0, end: 1, text: "а" }] }}
    />,
  );
  expect(restore.disabled).toBe(true);
  ui.rerender(<CanvasHistory {...props} doc={{ ...props.doc, version: 6 }} />);
  expect(restore.disabled).toBe(true);
  expect(ui.getByRole("alert").textContent).toContain("изменился");
  expect(props.session.restore).not.toHaveBeenCalled();
});

test("ошибка сохранения блокирует загрузку, при закрытии прерывается запрос списка", async () => {
  const { props } = setup();
  props.session.flush.mockResolvedValueOnce(false);
  const ui = render(<CanvasHistory {...props} />);
  expect((await ui.findByRole("alert")).textContent).toContain("Сначала сохраните");
  expect(props.client.canvasVersions).not.toHaveBeenCalled();
  ui.unmount();
  const list = Promise.withResolvers<{ version: number; createdAt: number }[]>();
  props.client.canvasVersions.mockImplementation(() => list.promise);
  const next = render(<CanvasHistory {...props} />);
  await waitFor(() => expect(props.client.canvasVersions).toHaveBeenCalledTimes(1));
  const signal = props.client.canvasVersions.mock.calls[0]?.[2];
  next.unmount();
  expect(signal?.aborted).toBe(true);
  await act(async () => list.resolve([{ version: 5, createdAt: 0 }]));
  expect(props.client.canvasVersion).not.toHaveBeenCalled();
});

test("единственная версия не требует загрузки текста, Escape закрывает диалог", async () => {
  const { props } = setup();
  props.client.canvasVersions.mockResolvedValue([{ version: 5, createdAt: 0 }]);
  const ui = render(<CanvasHistory {...props} />);
  expect(await ui.findByText("Сейчас")).toBeTruthy();
  expect(props.client.canvasVersion).not.toHaveBeenCalled();
  expect((ui.getByRole("button", { name: "Восстановить" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.keyDown(document, { key: "Escape" });
  expect(props.onClose).toHaveBeenCalledTimes(1);
});

test("изменившийся на сервере документ не позволяет восстановить устаревшую историю", async () => {
  const { props } = setup();
  props.client.canvasVersions.mockResolvedValue([
    { version: 6, createdAt: 1 },
    { version: 5, createdAt: 0 },
  ]);
  const ui = render(<CanvasHistory {...props} />);
  expect((await ui.findByRole("alert")).textContent).toContain("изменился");
  expect(props.client.canvasVersion).not.toHaveBeenCalled();
  expect((ui.getByRole("button", { name: "Восстановить" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});
