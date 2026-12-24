/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { ServerError, type SessionStatusRow } from "@luna/client";
import { act, fireEvent, render, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { TaskList } from "../../src/renderer/src/components/TaskList.tsx";
import { taskTree } from "../../src/renderer/src/components/task-tree.ts";
import { SERVER_INTERRUPTED } from "../../src/shared/server-errors.ts";
import { withDom } from "./setup.ts";

withDom();

const root: SessionStatusRow = {
  id: "root-v2",
  workdir: "/example",
  title: "Оплата",
  status: "idle",
  updated: 1_765_000_000,
  thread: { rootId: "root", chatId: "root", editParentId: "root", editTurnId: "old" },
};
const branch: SessionStatusRow = {
  ...root,
  id: "reply-v2",
  title: "Ответ",
  status: "waiting",
  thread: {
    rootId: "root",
    chatId: "reply",
    parentId: "root",
    forkTurnId: "one",
    editParentId: "reply",
    editTurnId: "two",
  },
};
const nested: SessionStatusRow = {
  ...root,
  id: "check",
  title: "Проверка",
  status: "queued",
  thread: { rootId: "root", chatId: "check", parentId: "reply", forkTurnId: "two" },
};

function deleted(deletedAt = Date.now()): SessionStatusRow {
  return {
    ...branch,
    thread: { rootId: "root", chatId: "reply", parentId: "root", deletedAt },
  };
}

function props(
  extra: Partial<ComponentProps<typeof TaskList>> = {},
): ComponentProps<typeof TaskList> {
  return {
    title: "Примеры",
    tasks: [nested, branch, root],
    filter: "all",
    onFilter: () => {},
    selectedTask: branch.id,
    onChangeTask: null,
    onOpen: () => {},
    onNew: () => {},
    missing: false,
    error: null,
    notice: null,
    ...extra,
  };
}

test("все ветки в одном уровне под текущей версией исходного чата", () => {
  const opened: string[] = [];
  const options = props({ onOpen: (id) => opened.push(id) });
  const view = render(<TaskList {...options} />);
  const ids = () =>
    [...view.container.querySelectorAll<HTMLElement>("[data-task]")].map((el) => el.dataset.task);
  expect(ids()).toEqual([root.id, nested.id, branch.id]);
  const list = view.getByRole("list", { name: /Ветки · Оплата/ });
  expect(list.children).toHaveLength(2);
  const fold = view.getByRole("button", { name: /Свернуть ветки · 2/ });
  expect(fold.getAttribute("aria-controls")).toBe(list.id);
  fold.focus();
  fireEvent.click(fold);
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement === fold).toBe(true);
  expect(ids()).toEqual([root.id, branch.id]);
  expect(view.getByRole("button", { current: true }).dataset.task).toBe(branch.id);
  view.rerender(<TaskList {...options} selectedTask={nested.id} />);
  expect(ids()).toEqual([root.id, nested.id]);
  fireEvent.click(fold);
  fireEvent.click(view.getByRole("button", { name: /Ветка Ответ/ }));
  expect(opened).toEqual([branch.id]);
});

test("фильтры сохраняют родителя для ориентира и не учитывают удалённые ветки", () => {
  const options = props({ tasks: [nested, deleted(), root], filter: "active" });
  const view = render(<TaskList {...options} />);
  expect(view.getByText("Оплата")).toBeTruthy();
  expect(view.getByText("Проверка")).toBeTruthy();
  expect(view.getByText("В работе 1")).toBeTruthy();
  expect(view.getByText("Ждут тебя")).toBeTruthy();
  expect(view.getByRole("button", { name: /Свернуть ветки · 1/ })).toBeTruthy();
  view.rerender(<TaskList {...options} filter="waiting" />);
  expect(view.getByText("Нет задач с этим статусом")).toBeTruthy();
  expect(view.getByText(/Удалённые ветки · 1/)).toBeTruthy();
  view.rerender(<TaskList {...options} tasks={[branch, nested, root]} filter="waiting" />);
  expect(view.getByText("Ждут тебя 1")).toBeTruthy();
  expect(view.queryByText("Проверка")).toBeNull();
  expect(view.getByText("Ответ")).toBeTruthy();
});

test("корзина доступна ровно 30 дней в миллисекундах, истёкшие ветки не возвращаются в список", () => {
  const now = Date.now();
  const cutoff = now - 30 * 86_400_000;
  const older = deleted(cutoff);
  const fresh = deleted(cutoff + 1);
  expect(taskTree([fresh], "all", now).deleted).toEqual([fresh]);
  expect(taskTree([older], "all", now).deleted).toHaveLength(0);
  const view = render(
    <TaskList {...props({ tasks: [{ ...older, status: "error", error: SERVER_INTERRUPTED }] })} />,
  );
  expect(view.getByText("Здесь пока нет задач")).toBeTruthy();
  expect(view.queryByText(/перезапуском|Удалённые ветки/)).toBeNull();
});

test("ветка без корня остаётся доступна, без onTrashBranch удаление заблокировано", () => {
  const changes: string[] = [];
  const view = render(
    <TaskList
      {...props({
        tasks: [branch],
        onChangeTask: async (id) => {
          changes.push(id);
        },
      })}
    />,
  );
  const remove = view.getByRole("button", { name: "Удалить ветку" });
  expect(remove.hasAttribute("disabled")).toBe(true);
  fireEvent.click(remove);
  expect(view.queryByRole("alertdialog")).toBeNull();
  expect(view.queryByRole("button", { name: "Удалить чат" })).toBeNull();
  expect(changes).toEqual([]);
});

test("переименование — текущая версия, Enter, пустое и неизменённое имя не отправляются", async () => {
  const changes: unknown[] = [];
  const view = render(
    <TaskList
      {...props({
        onChangeTask: async (id, title) => {
          changes.push([id, title]);
        },
      })}
    />,
  );
  const edit = view.getByRole("button", { name: "Переименовать ветку", description: "Ответ" });
  edit.focus();
  fireEvent.click(edit);
  const input = view.getByRole("textbox", { name: "Название ветки" });
  expect(document.activeElement === input).toBe(true);
  for (const value of ["  Ответ ", "  ", "а".repeat(121)]) {
    fireEvent.input(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
  }
  expect(changes).toEqual([]);
  fireEvent.input(input, { target: { value: "  Клиенту  " } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(changes).toEqual([[branch.id, "Клиенту"]]);
  expect(document.activeElement === edit).toBe(true);
});

test("удаление после подтверждения, Esc, отмена из уведомления после исчезновения строки", async () => {
  const calls: unknown[] = [];
  const options = props({
    onChangeTask: async () => {
      calls.push("необратимо");
    },
    onTrashBranch: async (id, restore) => {
      calls.push([id, restore]);
    },
  });
  const view = render(<TaskList {...options} />);
  const remove = view.getByRole("button", { name: "Удалить ветку", description: "Ответ" });
  remove.focus();
  fireEvent.click(remove);
  expect(document.activeElement?.textContent).toBe("Отмена");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(document.activeElement === remove).toBe(true);
  expect(calls).toEqual([]);
  fireEvent.click(remove);
  const dialog = within(view.getByRole("alertdialog"));
  expect(dialog.getByText(/30 дней/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(dialog.getByRole("button", { name: "Удалить ветку" }));
  });
  view.rerender(<TaskList {...options} tasks={[nested, deleted(), root]} />);
  expect(view.getByRole("status").textContent).toContain("Ветка удалена");
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Отменить" }));
  });
  expect(calls).toEqual([
    [branch.id, false],
    [branch.id, true],
  ]);
  expect(view.queryByText("Ветка удалена")).toBeNull();
});

test("ошибка восстановления оставляет возможность повторить, без текста сервера", async () => {
  const calls: unknown[] = [];
  const view = render(
    <TaskList
      {...props({
        tasks: [deleted(), root],
        onTrashBranch: async (id, restore) => {
          calls.push([id, restore]);
          if (calls.length === 1) throw new Error("private");
        },
      })}
    />,
  );
  fireEvent.click(view.getByText(/Удалённые ветки/));
  const restore = view.getByRole("button", { name: /Восстановить ветку «Ответ»/ });
  await act(async () => {
    fireEvent.click(restore);
  });
  expect(view.getByRole("alert").textContent).toContain("Не удалось восстановить");
  expect(view.queryByText(/private/)).toBeNull();
  await act(async () => {
    fireEvent.click(restore);
  });
  expect(calls).toEqual([
    [branch.id, true],
    [branch.id, true],
  ]);
  expect(view.queryByRole("alert")).toBeNull();
});

test("исходный чат без thread, после сворачивания фильтр раскрывает подходящие ветки", () => {
  const ordinary = {
    id: "root",
    workdir: "/example",
    title: "Начало",
    status: "idle" as const,
    updated: 1,
  };
  const options = props({ tasks: [nested, ordinary, branch], selectedTask: ordinary.id });
  const view = render(<TaskList {...options} />);
  fireEvent.click(view.getByRole("button", { name: /Свернуть ветки/ }));
  expect(view.queryByText("Проверка")).toBeNull();
  view.rerender(<TaskList {...options} filter="active" />);
  expect(view.getByText("Проверка")).toBeTruthy();
  expect(view.queryByText("Ответ")).toBeNull();
  expect(view.getByRole("button", { name: "Удалить чат", description: "Начало" })).toBeTruthy();
});

test("откат следует за chatId и открывает доступную версию после обновления списка", async () => {
  const calls: unknown[] = [];
  const options = props({
    tasks: [branch, root],
    selectedTask: root.id,
    onOpen: (id) => calls.push(["open", id]),
    onTrashBranch: async (id, restore) => {
      calls.push([id, restore]);
    },
  });
  const view = render(<TaskList {...options} />);
  fireEvent.click(view.getByRole("button", { name: "Удалить ветку" }));
  await act(async () => {
    fireEvent.click(
      within(view.getByRole("alertdialog")).getByRole("button", { name: "Удалить ветку" }),
    );
  });
  view.rerender(<TaskList {...options} tasks={[{ ...deleted(), id: "reply-v3" }, root]} />);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Отменить" }));
  });
  expect(calls).toEqual([
    [branch.id, false],
    ["reply-v3", true],
  ]);
  view.rerender(<TaskList {...options} tasks={[{ ...branch, id: "reply-v3" }, root]} />);
  expect(calls.at(-1)).toEqual(["open", "reply-v3"]);
});

test("запоздалое восстановление не переключает уже выбранный другой чат", async () => {
  const opened: string[] = [];
  const request = Promise.withResolvers<void>();
  const options = props({
    tasks: [deleted(), nested, root],
    selectedTask: root.id,
    onOpen: (id) => opened.push(id),
    onTrashBranch: () => request.promise,
  });
  const view = render(<TaskList {...options} />);
  fireEvent.click(view.getByText(/Удалённые ветки/));
  const restore = view.getByRole("button", { name: /Восстановить ветку/ });
  fireEvent.click(restore);
  expect(restore.hasAttribute("disabled")).toBe(true);
  view.rerender(<TaskList {...options} tasks={[branch, nested, root]} selectedTask={nested.id} />);
  await act(async () => {
    request.resolve();
  });
  expect(opened).toEqual([]);
});

test("занятую ветку можно удалить повторно после ошибки", async () => {
  const view = render(
    <TaskList
      {...props({
        tasks: [root, branch],
        onTrashBranch: async () => {
          throw new ServerError("private", { status: 409, code: "session_busy" });
        },
      })}
    />,
  );
  fireEvent.click(view.getByRole("button", { name: "Удалить ветку" }));
  const dialog = within(view.getByRole("alertdialog"));
  const confirm = dialog.getByRole("button", { name: "Удалить ветку" });
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect(dialog.getByRole("alert").textContent).toContain("Задача занята");
  expect(confirm.hasAttribute("disabled")).toBe(false);
  expect(view.queryByText("Ветка удалена")).toBeNull();
});

test("удаление всех версий корня оставляет каждую ветку отдельной и доступной для открытия", async () => {
  const calls: unknown[] = [];
  const options = props({
    selectedTask: root.id,
    onChangeTask: async (id, title) => {
      calls.push([id, title]);
    },
    onTrashBranch: async () => {
      calls.push("корзина");
    },
    onOpen: (id) => calls.push(id),
  });
  const view = render(<TaskList {...options} />);
  fireEvent.click(view.getByRole("button", { name: /Свернуть ветки/ }));
  fireEvent.click(view.getByRole("button", { name: "Удалить чат" }));
  const dialog = within(view.getByRole("alertdialog"));
  expect(dialog.getByText(/все его версии/).textContent).toContain("Ветки сохранятся отдельно");
  expect(dialog.queryByText(/30/)).toBeNull();
  await act(async () => {
    fireEvent.click(dialog.getByRole("button", { name: "Удалить" }));
  });
  view.rerender(<TaskList {...options} selectedTask={null} tasks={[nested, branch]} />);
  const list = view.getByRole("list", { name: "Задачи" });
  expect(list.children).toHaveLength(2);
  expect(within(list).queryByRole("list")).toBeNull();
  expect(view.queryByRole("button", { name: "Удалить чат" })).toBeNull();
  expect(view.getAllByRole("button", { name: "Удалить ветку" })).toHaveLength(2);
  fireEvent.click(view.getByRole("button", { name: /Ветка Ответ/ }));
  fireEvent.click(view.getByRole("button", { name: /Ветка Проверка/ }));
  expect(calls).toEqual([[root.id, null], branch.id, nested.id]);
  view.rerender(<TaskList {...options} selectedTask={nested.id} tasks={[nested, deleted()]} />);
  expect(view.getByRole("button", { current: true }).dataset.task).toBe(nested.id);
  expect(view.getByText(/Удалённые ветки · 1/)).toBeTruthy();
});
