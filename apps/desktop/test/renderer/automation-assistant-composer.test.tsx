/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { AutomationCard, AutomationDraft } from "@luna/protocol";
import { fireEvent, render } from "@testing-library/react";
import { type ComponentProps, useRef, useState } from "react";
import { AssistantComposer } from "../../src/renderer/src/views/automation/AssistantComposer.tsx";
import { withDom } from "./setup.ts";

withDom();

const draft: AutomationDraft = {
  automationId: "a",
  draftId: "d",
  sessionId: "s",
  revision: 1,
  definitionRevision: 1,
  baseVersion: 1,
  title: "Сводка",
  updatedAt: 0,
  content: {
    schemaVersion: 1,
    permissions: [],
    settings: {},
    dependencies: [],
    graph: { nodes: [], edges: [] },
  },
};

const notify: AutomationCard = {
  type: "notify",
  title: "Уведомить",
  version: 1,
  category: "Сообщения",
  trigger: false,
  ports: ["out"],
  requires: ["чат"],
  telegramUnavailable: false,
};

const question = {
  question: "Куда присылать?",
  options: ["В Telegram", "В чат Luna"],
  multiple: false,
};
const menu = "Действия и примеры";
const pdf = "Пример с PDF и Telegram";

type Props = ComponentProps<typeof AssistantComposer>;
type Messages = Parameters<Props["send"]>[];

function Host({
  sent,
  actions,
  props,
}: {
  sent: Messages;
  actions: string[];
  props: Partial<Props>;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [choices, setChoices] = useState<string[]>([]);
  return (
    <section
      aria-label="Диалог"
      onKeyDown={(e) => {
        if (e.key === "Escape") actions.push("close");
      }}
    >
      <AssistantComposer
        input={input}
        draft={draft}
        cards={[notify]}
        scope={null}
        text={text}
        setText={setText}
        choices={choices}
        setChoices={setChoices}
        question={undefined}
        sending={false}
        staleQuestion={false}
        conflict={false}
        connectionLost={false}
        send={(...args) => sent.push(args)}
        stop={() => actions.push("stop")}
        skip={() => actions.push("skip")}
        openTools={() => actions.push("tools")}
        {...props}
      />
    </section>
  );
}

function fixture(props: Partial<Props> = {}) {
  const sent: Messages = [];
  const actions: string[] = [];
  const ui = render(<Host sent={sent} actions={actions} props={props} />);
  const button = (name: string) => ui.getByRole("button", { name });
  const click = (name: string) => fireEvent.click(button(name));
  const input = ui.getByRole("textbox") as HTMLTextAreaElement;
  input.focus();
  const type = (value: string) => fireEvent.input(input, { target: { value } });
  return { ui, input, button, click, type, sent, actions };
}

test("одиночный ответ уходит сразу, свой текст сохраняется", () => {
  const { ui, click, input, type, sent } = fixture({ question });
  expect(ui.getByLabelText("Свой ответ")).toBe(input);
  type("Мой черновик");
  click("В Telegram");
  expect(sent).toEqual([["В Telegram", true]]);
  expect(input.value).toBe("Мой черновик");
});

test("при обрыве одиночный вариант сохраняет фокус и не отправляется сам после возврата связи", () => {
  const { ui, button, click, sent, actions } = fixture({ question });
  const option = button("В чат Luna");
  option.focus();
  ui.rerender(<Host sent={sent} actions={actions} props={{ question, connectionLost: true }} />);
  expect(option.getAttribute("aria-disabled")).toBe("true");
  expect(option.hasAttribute("disabled")).toBe(false);
  click("В чат Luna");
  ui.rerender(<Host sent={sent} actions={actions} props={{ question }} />);
  expect(document.activeElement === option).toBe(true);
  expect(sent).toEqual([]);
  click("В чат Luna");
  expect(sent).toEqual([["В чат Luna", true]]);
});

test("несколько отметок и свой текст составляют один ответ, очистка остаётся у родителя", () => {
  const { click, type, button, input, sent } = fixture({
    question: { ...question, multiple: true },
  });
  click("В Telegram");
  click("В чат Luna");
  click("В Telegram");
  expect(button("В Telegram").getAttribute("aria-pressed")).toBe("false");
  type("  Завтра  ");
  click("В Telegram");
  expect(sent).toEqual([]);
  click("Отправить");
  expect(sent).toEqual([["В чат Luna, В Telegram, Завтра"]]);
  expect(input.value).toBe("  Завтра  ");
  expect(button("В чат Luna").getAttribute("aria-pressed")).toBe("true");
});

test("пропуск вопроса без вариантов вызывает только skip", () => {
  const { click, sent, actions, type, input } = fixture({ question: { ...question, options: [] } });
  type("Позже");
  click("Пропустить");
  expect(sent).toEqual([]);
  expect(actions).toEqual(["skip"]);
  expect(input.value).toBe("Позже");
});

test("Enter отправляет, Shift+Enter и ввод через IME оставляют текст", () => {
  const { input, type, sent } = fixture();
  type("  Запрос  ");
  expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(true);
  expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(false);
  expect(sent).toEqual([]);
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
  expect(sent).toEqual([["Запрос"]]);
});

test("пока идёт запрос, можно печатать и остановить, повторная отправка исключена", () => {
  const { ui, input, type, click, sent, actions } = fixture({ question, sending: true });
  expect(ui.queryByRole("button", { name: "Отправить" })).toBeNull();
  expect(ui.queryByText("В Telegram")).toBeNull();
  expect(input.readOnly).toBe(false);
  type("Дальше");
  fireEvent.keyDown(input, { key: "Enter" });
  click("Остановить запрос");
  expect(actions).toEqual(["stop"]);
  expect(input.value).toBe("Дальше");
  expect(sent).toEqual([]);
});

test("ограничение длины учитывает выбранные варианты", () => {
  const { ui, click, button, input, type, sent } = fixture({
    question: { ...question, multiple: true },
  });
  click("В Telegram");
  type("я".repeat(8000));
  expect(ui.getByRole("alert").textContent).toContain("8 000");
  expect(button("Отправить").hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(sent).toEqual([]);
  click("В Telegram");
  expect(button("Отправить").hasAttribute("disabled")).toBe(false);
});

for (const flag of ["conflict", "staleQuestion"] as const) {
  test(`${flag} исключает отправку с клавиатуры и кнопкой`, () => {
    const { input, button, sent, ui } = fixture({ question, text: "Текст", [flag]: true });
    expect(button("Отправить").hasAttribute("disabled")).toBe(true);
    if (flag === "staleQuestion") expect(ui.queryByText("В Telegram")).toBeNull();
    else expect(button("В Telegram").hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sent).toEqual([]);
  });
}

test("пример дополняет черновик, инструменты открываются отдельным действием", () => {
  const { input, click, button, type, sent, actions } = fixture();
  type("Для отдела");
  click(menu);
  click(pdf);
  expect(input.value).toStartWith("Для отдела\nАвтоматизируй проверку новых PDF");
  expect(input.value).toEndWith("в Telegram.");
  expect(document.activeElement).toBe(input);
  click(menu);
  click("Локальные инструменты");
  expect(button(menu).getAttribute("aria-expanded")).toBe("false");
  expect(actions).toEqual(["tools"]);
  expect(sent).toEqual([]);
});

test("при недоступном Telegram остаются обычные примеры", () => {
  const { click, ui, input, sent } = fixture({ cards: [{ ...notify, telegramUnavailable: true }] });
  click(menu);
  expect(ui.queryByText(pdf)).toBeNull();
  const idea = "Уведомляй меня о новых PDF в папке";
  click(idea);
  expect(input.value).toBe(idea);
  expect(sent).toEqual([]);
});

test("в закрытом контуре недоступный канал не предлагается в быстрых ответах", () => {
  const { ui, click, sent } = fixture({
    question,
    cards: [{ ...notify, telegramUnavailable: true }],
  });
  expect(ui.queryByText("В Telegram")).toBeNull();
  click("В чат Luna");
  expect(sent).toEqual([["В чат Luna", true]]);
});

test("примеры зависят от выбранного шага и состава схемы", () => {
  const current = structuredClone(draft);
  current.content.graph.nodes.push({
    nodeId: "n",
    type: "read",
    config: {},
    inputs: {},
    version: 1,
  });
  const { click, ui, input, sent } = fixture({ draft: current, scope: "n" });
  click(menu);
  expect(ui.queryByText(pdf)).toBeNull();
  expect(ui.queryByText("Объясни схему")).toBeNull();
  expect(ui.getByText("Добавь распознавание сканов")).toBeTruthy();
  click("Объясни выбранный шаг");
  expect(input.value).toBe("Объясни выбранный шаг");
  expect(sent).toEqual([]);
});

test("каталог ищет только доступные блоки, Escape сначала очищает поиск, затем закрывает меню", () => {
  const { input, ui, click, button, actions } = fixture({
    cards: [
      notify,
      { ...notify, type: "log", title: "В журнал", category: "Данные" },
      { ...notify, type: "web", title: "Сайт", unavailable: "Нет сети" },
    ],
  });
  fireEvent.keyDown(button(menu), { key: "ArrowDown" });
  const blocks = button("Доступные блоки");
  expect(document.activeElement).toBe(blocks);
  fireEvent.keyDown(blocks, { key: "ArrowDown" });
  expect(document.activeElement?.textContent).toBe("Локальные инструменты");
  click("Доступные блоки");
  const search = ui.getByLabelText("Поиск доступных блоков");
  expect(document.activeElement).toBe(search);
  const list = ui.getByLabelText("Блоки каталога");
  expect(list.textContent).not.toContain("Сайт");
  expect(list.textContent).toContain("Сообщения · чат");
  fireEvent.input(search, { target: { value: " дАНные " } });
  expect(list.textContent).toContain("В журнал");
  expect(list.textContent).not.toContain("Уведомить");
  fireEvent.input(search, { target: { value: "ничего" } });
  expect(ui.getByRole("status").textContent).toContain("Нет доступных блоков");
  expect(fireEvent.keyDown(search, { key: "Escape" })).toBe(false);
  fireEvent.keyDown(search, { key: "Escape", repeat: true });
  expect(document.activeElement).toBe(search);
  expect(list.textContent).toContain("Уведомить");
  expect(fireEvent.keyDown(search, { key: "Escape" })).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(actions).toEqual([]);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(actions).toEqual(["close"]);
});

test("из каталога можно вернуться в меню и закрыть его снаружи", () => {
  const { input, click, button } = fixture();
  click(menu);
  click("Доступные блоки");
  click("Назад к действиям");
  expect(document.activeElement).toBe(button("Доступные блоки"));
  fireEvent.pointerDown(input);
  expect(button(menu).getAttribute("aria-expanded")).toBe("false");
});
