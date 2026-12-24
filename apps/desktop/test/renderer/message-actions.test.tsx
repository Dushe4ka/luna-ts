/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import { Bubble } from "../../src/renderer/src/components/Bubble.tsx";
import {
  type MessageActions,
  MessageActionsContext,
} from "../../src/renderer/src/components/MessageActions.tsx";
import { selectionMessage } from "../../src/renderer/src/preview/selection.ts";
import { withDom } from "./setup.ts";

withDom();

const user = { kind: "user", id: "row", turnId: "turn", text: "Найди причину" } as const;
type User = Parameters<MessageActions["edit"]>[0];

// Как в composer.test.tsx, React в happy-dom замечает изменение поля при keyup.
function typeDraft(input: HTMLTextAreaElement, value: string) {
  input.focus();
  fireEvent.change(input, { target: { value } });
  fireEvent.keyUp(input, { key: "Unidentified" });
}

function message(actions: Partial<MessageActions>, item: User = user) {
  return (
    <MessageActionsContext.Provider
      value={{
        disabled: false,
        edit: async () => {},
        fork: async () => {},
        versions: () => null,
        ...actions,
      }}
    >
      <Bubble item={item} onLink={() => {}} />
    </MessageActionsContext.Provider>
  );
}

test("копирование без провайдера и в занятом чате, ошибка буфера не раскрывается", async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writes: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      async writeText(text: string) {
        if (writes.length) throw new Error("private");
        writes.push(text);
      },
    },
  });
  try {
    const view = render(<Bubble item={user} onLink={() => {}} />);
    const copy = () => view.getByRole("button", { name: "Копировать сообщение" });
    expect(copy().title).toBe("Копировать сообщение");
    expect(view.queryByRole("button", { name: "Изменить сообщение" })).toBeNull();
    await act(async () => fireEvent.click(copy()));
    expect(writes).toEqual([user.text]);
    expect(copy().title).toBe("Скопировано");
    view.rerender(message({ disabled: true }));
    await act(async () => fireEvent.click(copy()));
    expect(copy().title).toBe("Не удалось скопировать сообщение");
    expect(view.container.innerHTML).not.toContain("private");
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

test("действия привязаны к ходу, версии только у изменённых вопросов и листаются по кругу", () => {
  const select = mock((_index: number) => {});
  const versions = () => ({ index: 0, total: 3, select });
  const view = render(message({ versions }, { kind: "user", id: "old", text: "История" }));
  expect(view.queryByRole("button", { name: "Создать ветку" })).toBeNull();
  expect(view.queryByRole("button", { name: "Изменить сообщение" })).toBeNull();
  expect(view.queryByRole("button", { name: /версия/ })).toBeNull();
  view.rerender(message({}));
  expect(view.queryByRole("button", { name: /версия/ })).toBeNull();
  view.rerender(message({ versions: () => ({ index: 0, total: 1, select }) }));
  expect(view.queryByText("1 / 1")).toBeNull();
  view.rerender(message({ versions }));
  expect(view.getByText("1 / 3")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Предыдущая версия" }));
  fireEvent.click(view.getByRole("button", { name: "Следующая версия" }));
  expect(select.mock.calls).toEqual([[2], [1]]);
  view.rerender(message({ versions, disabled: true }));
  for (const name of [
    "Изменить сообщение",
    "Создать ветку",
    "Предыдущая версия",
    "Следующая версия",
  ]) {
    expect(view.getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
  }
});

test("ветка получает исходную реплику, повторный клик заблокирован до ответа", async () => {
  const pending = Promise.withResolvers<void>();
  const fork = mock((_item: User) => pending.promise);
  const view = render(message({ fork }));
  const button = view.getByRole("button", { name: "Создать ветку" });
  expect(button.title).toBe("Создать ветку");
  fireEvent.click(button);
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button);
  expect(fork.mock.calls).toEqual([[user]]);
  await act(async () => pending.reject(new Error("private")));
  expect(view.getByRole("alert").textContent).toContain("Не удалось создать ветку");
  expect(button.hasAttribute("disabled")).toBe(false);
});

test("правка сохраняет адресата, вложения, цитату и холст, Enter отправляет изменённый текст", async () => {
  const prompt = (question: string) =>
    selectionMessage(`@[Аналитик](luna-agent:analyst) ${question}`, "Сводка.csv", "Итого @май") +
    "\n\n[Холст Luna · Сводка]";
  const item: User = {
    ...user,
    text: prompt(user.text),
    materials: [
      {
        id: "m",
        sessionId: "s",
        kind: "input",
        displayName: "Сводка.csv",
        mediaType: "text/csv",
        byteSize: 42,
        createdAt: 1,
        status: "ready",
      },
    ],
  };
  const pending = Promise.withResolvers<void>();
  const edit = mock((_item: User, _text: string) => pending.promise);
  const view = render(message({ edit }, item));
  fireEvent.click(view.getByRole("button", { name: "Изменить сообщение" }));
  const input = view.getByRole("textbox", { name: "Изменить сообщение" }) as HTMLTextAreaElement;
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe(user.text);
  expect(input.selectionStart).toBe(user.text.length);
  expect(view.getByRole("button", { name: /Вложения сообщения/ })).toBeTruthy();
  expect(view.getByText("Итого @май")).toBeTruthy();
  const send = view.getByRole("button", { name: "Отправить" });
  expect(send.hasAttribute("disabled")).toBe(true);
  typeDraft(input, "  ");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(send.hasAttribute("disabled")).toBe(true);
  typeDraft(input, "  Новый\nвопрос  ");
  expect(send.hasAttribute("disabled")).toBe(false);
  expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(true);
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  expect(edit).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.readOnly).toBe(true);
  expect(send.hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(view.getByRole("textbox")).toBe(input);
  await act(async () => pending.resolve());
  expect(edit.mock.calls).toEqual([[item, prompt("Новый\nвопрос")]]);
  expect(view.queryByRole("textbox")).toBeNull();
});

test("ошибка оставляет черновик, Esc возвращает фокус, при смене хода правка сбрасывается", async () => {
  const edit = mock(async () => {
    throw new Error("private");
  });
  const view = render(message({ edit }));
  const editButton = () => view.getByRole("button", { name: "Изменить сообщение" });
  fireEvent.click(editButton());
  const input = view.getByRole("textbox") as HTMLTextAreaElement;
  typeDraft(input, "Черновик");
  view.rerender(message({ edit, disabled: true }));
  fireEvent.keyDown(input, { key: "Enter" });
  expect(edit).not.toHaveBeenCalled();
  view.rerender(message({ edit }));
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Отправить" })));
  expect(view.getByRole("alert").textContent).toContain("Не удалось отправить правку");
  expect(input.value).toBe("Черновик");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(document.activeElement).toBe(editButton());
  expect(view.queryByRole("alert")).toBeNull();
  fireEvent.click(editButton());
  fireEvent.click(view.getByRole("button", { name: "Отмена" }));
  expect(document.activeElement).toBe(editButton());
  fireEvent.click(editButton());
  expect((view.getByRole("textbox") as HTMLTextAreaElement).value).toBe(user.text);
  view.rerender(message({}, { ...user, turnId: "other" }));
  expect(view.queryByRole("textbox")).toBeNull();
});
