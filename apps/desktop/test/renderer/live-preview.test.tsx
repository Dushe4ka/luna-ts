/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { LivePreview } from "../../src/renderer/src/preview/LivePreview.tsx";
import { selectionInMessage } from "../../src/renderer/src/preview/selection.ts";
import { listenForReviewComment } from "../../src/renderer/src/state/review-comment.ts";
import type { LunaBridge, PreviewEvent, PreviewRequest } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

function chat() {
  const session = new CanvasSession("chat");
  return {
    session,
    async tab(url: string) {
      await act(async () => session.preview({ kind: "site", url }));
    },
  };
}

function setup(reply: (request: PreviewRequest) => Promise<boolean> = async () => true) {
  const requests: PreviewRequest[] = [];
  const listeners = new Set<(event: PreviewEvent) => void>();
  const bridge: Pick<LunaBridge, "preview" | "onPreview"> = {
    async preview(request: PreviewRequest) {
      requests.push(request);
      return reply(request);
    },
    onPreview(listener: (event: PreviewEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const stop = () => {};
  const panel = (session: CanvasSession, html?: string) => (
    <StrictMode>
      <LivePreview
        bridge={bridge}
        session={session}
        busy={false}
        {...(html === undefined ? {} : { html, stop })}
      />
    </StrictMode>
  );
  const view = render(null);
  return {
    view,
    requests,
    show(session: CanvasSession, html?: string) {
      view.rerender(panel(session, html));
    },
    hide() {
      view.rerender(null);
    },
    click(name: string) {
      fireEvent.click(view.getByRole("button", { name }));
    },
    emit(event: PreviewEvent) {
      act(() => {
        for (const listener of listeners) listener(event);
      });
    },
    async opened(n: number) {
      const node = view.container.querySelector<HTMLDivElement>(".live-surface");
      if (!node) throw Error("Нет поверхности просмотра");
      node.getBoundingClientRect = () => new DOMRect(0, 0, 640, 400);
      fireEvent(window, new Event("resize"));
      return waitFor(() => {
        const opens = requests.filter((r) => r.kind === "open");
        expect(opens).toHaveLength(n);
        const last = opens.at(-1);
        if (!last) throw Error("Нет open");
        return last;
      });
    },
  };
}

test("StrictMode, новый HTML и быстрый возврат сохраняют UUID и игнорируют поздний отказ", async () => {
  const c = chat();
  await c.tab("A");
  const first = Promise.withResolvers<boolean>();
  let pending = true;
  const ui = setup(async (r) => {
    if (r.kind === "open" && pending) {
      pending = false;
      return first.promise;
    }
    return true;
  });
  ui.show(c.session, "v1");
  const { id } = await ui.opened(1);
  ui.click("Телефон");
  ui.show(c.session, "v2");
  expect(await ui.opened(2)).toMatchObject({ id, source: { kind: "html", html: "v2" } });
  ui.emit({ kind: "ready", id });
  await act(async () => first.resolve(false));
  expect(ui.view.queryByRole("alert")).toBeNull();
  ui.hide();
  ui.show(c.session, "v2");
  expect((await ui.opened(3)).id).toBe(id);
  expect(ui.view.getByRole("button", { name: "Во всю ширину", pressed: true })).toBeTruthy();
  await act(async () => c.session.closeTab("site:A"));
  ui.hide();
  expect(ui.requests.map((r) => r.kind)).toEqual(["open", "park", "open", "park", "open", "close"]);
  await c.tab("A");
  ui.show(c.session, "v2");
  expect((await ui.opened(4)).id).not.toBe(id);
});

test("Сайт восстанавливает текущую страницу, ресурсы, историю и ширину отдельно от проекта", async () => {
  const c = chat();
  await c.tab("A");
  const ui = setup();
  ui.show(c.session);
  const url = "http://localhost:5173/";
  const input = ui.view.getByRole("textbox");
  input.focus();
  fireEvent.change(input, { target: { value: url } });
  fireEvent.keyUp(input, { key: "Unidentified" });
  fireEvent.click(ui.view.getByRole("checkbox"));
  ui.click("Открыть");
  const { id } = await ui.opened(1);
  ui.emit({ kind: "ready", id, url });
  ui.emit({ kind: "navigate", id, url: "/docs" });
  ui.click("Телефон");
  await c.tab("B");
  ui.show(c.session);
  expect(ui.requests.at(-1)).toEqual({ kind: "park", id });
  ui.click("Запустить проект");
  const project = await ui.opened(2);
  expect(project.id).not.toBe(id);
  ui.emit({ kind: "ready", id: project.id, url: "http://localhost:8080/" });
  await c.tab("A");
  ui.show(c.session);
  expect(await ui.opened(3)).toMatchObject({
    id,
    source: { kind: "site", url: `${url}docs`, assets: true },
  });
  ui.emit({ kind: "ready", id, url: `${url}docs` });
  expect(ui.view.getByRole("button", { name: "Во всю ширину", pressed: true })).toBeTruthy();
  ui.click("Назад");
  expect(ui.requests.at(-1)).toEqual({ kind: "navigate", id, url });
  await c.tab("B");
  ui.show(c.session);
  expect(await ui.opened(4)).toMatchObject({
    id: project.id,
    source: { kind: "project", sessionId: "chat" },
  });
  expect(ui.view.getByRole("button", { name: "Телефон", pressed: false })).toBeTruthy();
  await act(async () => c.session.closeTab("site:A"));
  expect(ui.requests.at(-1)).toEqual({ kind: "close", id });
  await c.tab("A");
  ui.show(c.session);
  expect(ui.view.getByText("Локальный сайт")).toBeTruthy();
});

test("Стоп очищает запуск, ширину и UUID проекта", async () => {
  const c = chat();
  await c.tab("A");
  const ui = setup();
  ui.show(c.session);
  ui.click("Запустить проект");
  const { id } = await ui.opened(1);
  ui.click("Телефон");
  ui.click("Остановить");
  expect(ui.requests.at(-1)).toEqual({ kind: "stop", id });
  ui.hide();
  ui.show(c.session);
  ui.click("Запустить проект");
  const next = await ui.opened(2);
  expect(next.id).not.toBe(id);
  expect(ui.requests.map((r) => r.kind)).toEqual(["open", "stop", "open"]);
  expect(ui.view.getByRole("button", { name: "Телефон", pressed: false })).toBeTruthy();
});

test("Одинаковые ключи разных сессий изолированы, стоп HTML отправляет только close", async () => {
  const a = chat();
  const b = chat();
  await a.tab("A");
  await b.tab("A");
  const ui = setup();
  ui.show(a.session, "HTML");
  const { id } = await ui.opened(1);
  ui.show(b.session, "HTML");
  const other = await ui.opened(2);
  expect(other.id).not.toBe(id);
  ui.click("Остановить");
  ui.hide();
  b.session.dispose();
  expect(ui.requests.filter((r) => r.id === other.id).map((r) => r.kind)).toEqual([
    "open",
    "close",
  ]);
  ui.show(a.session, "HTML");
  expect((await ui.opened(3)).id).toBe(id);
});

test("Открытие HTML в браузере, закрепление своего сервера и сообщение без потери страницы", async () => {
  const c = chat();
  await c.tab("A");
  const ui = setup(async (r) => r.kind !== "pin");
  ui.show(c.session, "HTML");
  const { id } = await ui.opened(1);
  ui.emit({ kind: "ready", id });
  ui.emit({ kind: "server", id, owned: false, pinned: false });
  expect(ui.view.queryByRole("button", { name: "Закрепить сервер" })).toBeNull();
  ui.click("Открыть в браузере");
  expect(ui.requests.at(-1)).toEqual({ kind: "external", id });
  ui.emit({ kind: "server", id, owned: true, pinned: false });
  ui.click("Закрепить сервер");
  expect(ui.requests.at(-1)).toEqual({ kind: "pin", id });
  await waitFor(() => expect(ui.view.getByRole("status").textContent).toContain("Не удалось"));
  ui.emit({ kind: "server", id, owned: true, pinned: true });
  expect(ui.view.getByRole("button", { name: "Открепить сервер", pressed: true })).toBeTruthy();
  ui.emit({ kind: "notice", id, message: "Лимит серверов" });
  expect(ui.view.getByRole("status").textContent).toBe("Лимит серверов");
  expect(ui.view.queryByRole("alert")).toBeNull();
  ui.click("Скрыть сообщение");
  ui.click("Обновить");
  expect(ui.requests.at(-1)).toEqual({ kind: "reload", id });
});

test("Новое содержимое HTML не использует UUID внешнего сервера со старым снимком", async () => {
  const c = chat();
  await c.tab("A");
  const ui = setup();
  ui.show(c.session, "v1");
  const { id } = await ui.opened(1);
  ui.emit({ kind: "ready", id });
  ui.click("Открыть в браузере");
  ui.emit({ kind: "server", id, owned: true, pinned: true });
  ui.hide();
  ui.show(c.session, "v1");
  expect((await ui.opened(2)).id).toBe(id);
  ui.show(c.session, "v2");
  const next = await ui.opened(3);
  expect(next.id).not.toBe(id);
  expect(next.source).toEqual({ kind: "html", html: "v2" });
  expect(ui.requests.filter((r) => r.id === id).map((r) => r.kind)).toEqual([
    "open",
    "external",
    "park",
    "open",
    "park",
    "close",
  ]);
  ui.emit({ kind: "ready", id });
  expect(
    (ui.view.getByRole("button", { name: "Открыть в браузере" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  ui.emit({ kind: "ready", id: next.id });
  ui.click("Открыть в браузере");
  expect(ui.requests.at(-1)).toEqual({ kind: "external", id: next.id });
  ui.hide();
  c.session.dispose();
  expect(ui.requests.at(-1)).toEqual({ kind: "close", id: next.id });
});

test("При выборе элемента проекта в чат не попадают ни URL, ни секретный путь", async () => {
  const c = chat();
  const url = `http://localhost:5173/${crypto.randomUUID()}/`;
  await c.tab(url);
  const ui = setup();
  ui.show(c.session);
  ui.click("Запустить проект");
  const { id } = await ui.opened(1);
  ui.emit({ kind: "ready", id, url });
  ui.click("Выбрать элемент");
  ui.emit({ kind: "selected", id, selector: ":root > button:nth-child(1)", label: "Кнопка" });
  let sent = "";
  const off = listenForReviewComment(c.session.sessionId, async (text) => {
    sent = text;
    return true;
  });
  try {
    const input = ui.view.getByLabelText("Вопрос или правка");
    fireEvent.change(input, { target: { value: "Объясни" } });
    fireEvent.keyUp(input, { key: "Unidentified" });
    await act(async () => ui.click("Отправить в чат"));
    expect(selectionInMessage(sent)).toEqual({
      question: "Объясни",
      source: "Локальная сборка проекта",
      quote: "Кнопка · :root > button:nth-child(1)",
    });
  } finally {
    off();
  }
});

test("Возврат до первого кадра сохраняет запуск, вытеснение скрытой вкладки закрывает просмотр", async () => {
  const c = chat();
  await c.tab("A");
  const ui = setup();
  ui.show(c.session);
  act(() => {
    ui.click("Запустить проект");
    ui.hide();
  });
  expect(ui.requests).toHaveLength(0);
  ui.show(c.session);
  const { id } = await ui.opened(1);
  ui.hide();
  for (let index = 0; index < 12; index++) await c.tab(String(index));
  expect(ui.requests.slice(1)).toEqual([
    { kind: "park", id },
    { kind: "close", id },
  ]);
  await c.tab("A");
  ui.show(c.session);
  expect(ui.view.getByText("Локальный сайт")).toBeTruthy();
});
