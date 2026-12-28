/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { Item } from "@luna/react";
import { fireEvent, render } from "@testing-library/react";
import { Feed, type FeedProps } from "../../src/renderer/src/components/Feed.tsx";
import { ThreadContext } from "../../src/renderer/src/components/TurnTrail.tsx";
import { withDom } from "./setup.ts";

withDom();

const author = { ref: { scope: "builtin", id: "analyst" }, name: "Аналитик" } as const;
const user = { kind: "user", id: "question", text: "Почему отказ?" } as const;
const comment = {
  kind: "assistant",
  id: "comment",
  author,
  done: true,
  text: "Сверяю журнал.",
} as const;
const read = {
  kind: "tool",
  id: "tool",
  author,
  callId: "call",
  name: "read_file",
  preview: "Оплата.log",
  detail: "Строка 142",
  status: "ok",
} as const;
const answer = { ...comment, id: "answer", text: "Ошибка **PAY-408**" };
const history = [user, comment, read, answer];

function feed(items: readonly Item[], props: Partial<FeedProps> = {}) {
  return (
    <Feed
      items={items}
      approvals={[]}
      thinking={false}
      offline={false}
      readOnly={false}
      pending={new Set()}
      onDecide={() => {}}
      onLink={() => {}}
      {...props}
    />
  );
}

test("отдельный ход на запрос, общий режим и ручное раскрытие сохраняют единственную линию автора", () => {
  const next = { ...user, id: "question-2", text: "Ещё раз" };
  const items = [
    ...history,
    next,
    { ...read, id: "again" },
    { ...answer, id: "second", text: "Да" },
  ];
  const view = render(feed(items));
  expect(view.getByText(user.text).closest("[data-user-id]")?.getAttribute("data-user-id")).toBe(
    user.id,
  );
  expect(view.container.querySelectorAll("[data-user-id]")).toHaveLength(2);
  expect(view.container.querySelectorAll(".profile-avatar")).toHaveLength(2);
  expect(view.getByText("PAY-408").tagName).toBe("STRONG");
  expect(view.getByText("Да")).toBeTruthy();
  expect(view.queryByText(comment.text)).toBeNull();
  const first = view.getByRole("button", { name: "Ход работы · 2 шага", expanded: false });
  const second = view.getByRole("button", { name: "Ход работы · 1 шаг", expanded: false });
  fireEvent.click(first);
  expect(view.getByText(comment.text).closest(".feed__reply")).toBe(first.closest(".feed__reply"));
  expect(second.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(view.getByRole("button", { name: "показать шаги" }));
  expect(view.getByText(read.detail)).toBeTruthy();
  view.rerender(feed(items, { showAllSteps: true }));
  expect(second.getAttribute("aria-expanded")).toBe("true");
  view.rerender(feed(items, { showAllSteps: false }));
  expect(view.queryByText(comment.text)).toBeNull();
  expect(view.container.querySelectorAll(".profile-avatar")).toHaveLength(2);
});

test("ветка идёт после последней группы ответа, у текущего запроса появляется после завершения", () => {
  const current = {
    id: "root",
    workdir: "/work",
    title: "Оплата",
    status: "idle",
    updated: 1,
  } as const;
  const chats = ["first", "second"].map((id) => ({
    ...current,
    id,
    title: id,
    thread: { rootId: current.id, chatId: id, parentId: current.id, forkTurnId: id },
  }));
  const branches = new Map(chats.map((chat) => [chat.thread.forkTurnId, [chat]]));
  const open = mock(() => {});
  const items = [
    { ...user, turnId: "first" },
    answer,
    { ...answer, id: "other", author: { ...author, name: "Автор" } },
    { ...user, id: "question-2", turnId: "second" },
    { ...answer, id: "second" },
  ];
  const ui = (busy: boolean) => (
    <ThreadContext.Provider value={{ current, rows: chats, branches, open, jump: undefined }}>
      {feed(items, { busy })}
    </ThreadContext.Provider>
  );
  const view = render(ui(true));
  const first = view.getByRole("button", { name: /Ветка · first/ }).closest(".turn-trail");
  expect(first?.previousElementSibling?.textContent).toContain("Автор");
  expect(first?.nextElementSibling?.getAttribute("data-user-id")).toBe("question-2");
  expect(view.queryByRole("button", { name: /Ветка · second/ })).toBeNull();
  view.rerender(ui(false));
  fireEvent.click(view.getByRole("button", { name: /Ветка · second/ }));
  expect(open).toHaveBeenCalledWith({ id: "second", workdir: "/work" });
});

test("одна строка сменяет текущий вызов, проверку и итог, ручное раскрытие сохраняется", () => {
  const items = [user, comment, read];
  const view = render(feed([...items, { ...read, id: "next", name: "grep", status: "running" }]));
  const toggle = view.getByRole("button", { name: "Ищу в проекте" });
  expect(view.queryByText(comment.text)).toBeNull();
  expect(view.queryByText("показать шаги")).toBeNull();
  view.rerender(feed(items, { thinking: true }));
  expect(view.getByRole("button", { name: "Сверяю результаты" })).toBe(toggle);
  fireEvent.click(toggle);
  view.rerender(feed([...items, { ...answer, done: false }]));
  expect(view.getByText("PAY-408")).toBeTruthy();
  expect(view.getByText(comment.text)).toBeTruthy();
  view.rerender(feed(history));
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(view.container.querySelectorAll(".profile-avatar")).toHaveLength(1);
});

test("прерванный ход, ошибка и отсутствие ответа не превращают комментарий в итог", () => {
  const view = render(feed([user, comment, read]));
  expect(view.queryByText(/Ход работы/)).toBeNull();
  for (const text of ["прервано", "фоновая сессия «Проверка» прервана"]) {
    view.rerender(feed([...history, { kind: "notice", id: "stop", level: "dim", text }]));
    expect(view.getByText(/изменения могли сохраниться/)).toBeTruthy();
    expect(view.getByText(comment.text)).toBeTruthy();
    expect(view.queryByText(/Ход работы/)).toBeNull();
  }
  view.rerender(
    feed([...history, { kind: "notice", id: "error", level: "error", text: "Сбой" }], {
      errorHint: (_, last) => last && <button type="button">Повторить</button>,
    }),
  );
  expect(view.queryByText(/Ход работы/)).toBeNull();
  expect(view.getByRole("button", { name: "Повторить" })).toBeTruthy();
});

test("предупреждения, сбой инструмента и документы промежуточной реплики остаются доступны", async () => {
  const open = mock(() => {});
  const openSource = mock(() => {});
  const file = { sourceId: "a", displayName: "Журнал.log" };
  const items: Item[] = [
    user,
    { ...read, name: "write_file", documentPath: "Отчёт.md" },
    { ...comment, viewedSources: [file] },
    { kind: "notice", id: "warning", level: "warn", text: "Неполные данные" },
    { ...read, id: "failed", status: "failed" },
    answer,
  ];
  const view = render(
    feed(items, {
      documents: {
        describe: async (paths) => paths.map((path) => ({ path, size: 81 })),
        open,
        openSource,
      },
    }),
  );
  const doc = await view.findByRole("button", { name: "Открыть Отчёт.md" });
  expect(view.getByText("Неполные данные")).toBeTruthy();
  expect(view.getByText(/с ошибкой/)).toBeTruthy();
  fireEvent.click(doc);
  fireEvent.click(view.getByRole("button", { name: file.displayName }));
  expect(open).toHaveBeenCalledWith("Отчёт.md", "open");
  expect(openSource).toHaveBeenCalledWith(file);
  fireEvent.click(view.getByRole("button", { name: /Ход работы/ }));
  expect(view.container.querySelectorAll(".doc-card")).toHaveLength(1);
  expect(view.getByText(comment.text)).toBeTruthy();
});

test("разворачивание большого хода у нижнего края не уводит от кнопки к концу ленты", () => {
  const view = render(feed(history, { showAllSteps: true }));
  const toggle = view.getByRole("button", { name: /Ход работы/, expanded: true });
  const scroller = view.container.querySelector(".feed") as HTMLElement;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => (toggle.getAttribute("aria-expanded") === "true" ? 900 : 300) },
    clientHeight: { get: () => 200 },
  });
  fireEvent.click(toggle);
  scroller.scrollTop = 100;
  fireEvent.scroll(scroller);
  fireEvent.click(toggle);
  view.rerender(feed([...history], { showAllSteps: true }));
  expect(scroller.scrollTop).toBe(100);
});

test("фрагмент с привязанной цитатой сохраняет место при новых шагах и в истории", () => {
  const fact = {
    ...comment,
    text: "Да [S1]",
    citations: [
      {
        sourceId: "verified",
        displayName: "Оплата.log",
        marker: "S1",
        start: 3,
        end: 7,
        locator: { kind: "lines" as const, start: 142, end: 142 },
      },
    ],
  };
  const props = {
    documents: { describe: async () => [], open: mock(() => {}), openSource: mock(() => {}) },
  };
  const view = render(feed([user, fact], { ...props, busy: true }));
  const link = view.getByRole("button", { name: "Оплата.log · строка 142" });
  view.rerender(feed([user, fact, read], { ...props, thinking: true }));
  expect(view.getByRole("button", { name: /Оплата.log/ })).toBe(link);
  view.rerender(feed([user, fact, read, answer], props));
  expect(view.getByRole("button", { name: /Оплата.log/ })).toBe(link);
  fireEvent.click(view.getByRole("button", { name: "Ход работы · 1 шаг" }));
  expect(view.getAllByRole("button", { name: /Оплата.log/ })).toHaveLength(1);
  expect(view.getByText("PAY-408")).toBeTruthy();
  view.unmount();
  const restored = render(feed([user, fact, read, answer], props));
  expect(restored.getByRole("button", { name: /Оплата.log/ })).toBeTruthy();
  expect(
    restored.container.querySelectorAll("[data-enter], [data-leave], [data-live]"),
  ).toHaveLength(0);
});

test("доставка после готового ответа видна без раскрытия предыдущих шагов", () => {
  const page = render(
    feed([...history, { kind: "notice", id: "summary", level: "info", text: "Сводка готова" }]),
  );
  expect(page.queryByText("Сводка готова")).not.toBeNull();
});
