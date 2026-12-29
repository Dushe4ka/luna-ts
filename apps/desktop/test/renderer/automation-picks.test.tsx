/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { AutomationCard } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import { automationCatalog } from "../../../../packages/core/src/automation/catalog.ts";
import { Catalog } from "../../src/renderer/src/views/automation/Catalog.tsx";
import { NodeButton } from "../../src/renderer/src/views/automation/NodeButton.tsx";
import { withDom } from "./setup.ts";

withDom();

const definitions = automationCatalog();

function card(type: string): AutomationCard {
  const entry = definitions.get(`${type}@1`);
  if (!entry) throw Error(`Нет блока ${type}`);
  const { title, category, version, ports, requires, trigger } = entry;
  return {
    type,
    title,
    category,
    version,
    ports: [...ports],
    requires: [...requires],
    trigger: !!trigger,
  };
}

function catalog(cards: AutomationCard[], scope: string, source = false) {
  const picked: AutomationCard[] = [];
  const refreshed: string[] = [];
  let closed = false;
  const ui = render(
    <Catalog
      cards={cards}
      scope={scope}
      source={source}
      pick={(item) => picked.push(item)}
      close={() => {
        closed = true;
      }}
      refresh={async (type) => {
        refreshed.push(type);
      }}
    />,
  );
  const input = ui.getByRole("searchbox", { name: "Поиск блоков" });
  const search = (value: string) => fireEvent.input(input, { target: { value } });
  const button = (name: string) => ui.getByRole("button", { name });
  return { ui, input, search, button, picked, refreshed, closed: () => closed };
}

test("Быстрый выбор передаёт исходные карточки и сохраняет недавние и избранное", () => {
  const cards = [card("if"), card("wait"), card("notify")];
  const { ui, input, button, picked } = catalog(cards, "picks");
  expect(document.activeElement).toBe(input);
  fireEvent.click(button("Избранное · Подождать"));
  for (const [i, label] of ["Условие", "Пауза", "Уведомить"].entries()) {
    fireEvent.click(button(label));
    expect(picked[i]).toBe(cards[i]);
  }
  ui.unmount();
  const next = catalog(cards, "picks");
  const filter = next.ui.getByLabelText("Категория");
  fireEvent.change(filter, { target: { value: "recent" } });
  expect(
    next.ui.getAllByRole("button", { name: /^Добавить / }).map((b) => b.getAttribute("aria-label")),
  ).toEqual(["Добавить Уведомить", "Добавить Подождать", "Добавить Если"]);
  fireEvent.change(filter, { target: { value: "stars" } });
  expect(next.button("Избранное · Подождать").getAttribute("aria-pressed")).toBe("true");
  expect(next.ui.queryByRole("button", { name: "Пауза" })).toBeNull();
  expect(next.ui.queryByRole("button", { name: "Добавить Если" })).toBeNull();
});

test("Выбор события исключает быстрые действия и поддерживает поиск по словам", () => {
  const file = card("file");
  const { input, ui, search, picked } = catalog(
    [file, card("wait"), card("notify")],
    "source",
    true,
  );
  expect(ui.queryByRole("button", { name: "Пауза" })).toBeNull();
  search("  удален   ФАЙЛ ");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(picked).toMatchObject([{ type: "file", title: "Файл удалён" }]);
});

test("Enter добавляет доступный шаг по словам из прототипа, включая «Пауза»", () => {
  const { input, search, picked } = catalog([card("wait"), card("notify"), card("if")], "aliases");
  for (const query of ["Пауза", "задержка", "уведомление", "ветка сравнить"]) {
    search(query);
    fireEvent.keyDown(input, { key: "Enter" });
  }
  expect(picked.map((item) => item.type)).toEqual(["wait", "wait", "notify", "if"]);
});

test("Поиск учитывает точное название и псевдоним, Enter пропускает запрещённые действия", () => {
  const locked = { ...card("notify"), unavailable: "Отключено в этой установке" };
  const fallback = { ...card("log"), title: "Уведомить локально" };
  const condition = card("if");
  const { input, ui, button, search, picked, closed } = catalog(
    [fallback, locked, card("semantic"), condition],
    "rank",
  );
  expect(ui.queryByRole("button", { name: "Пауза" })).toBeNull();
  expect(button("Уведомить").hasAttribute("disabled")).toBeTrue();
  fireEvent.click(button("Уведомить"));
  fireEvent.keyDown(input, { key: "Enter" });
  search("условие");
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", repeat: true });
  expect(picked).toHaveLength(0);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(picked[0]).toBe(condition);
  search("уведомить");
  expect(ui.getAllByRole("button", { name: /^Добавить / })[0]).toBe(button("Добавить Уведомить"));
  fireEvent.keyDown(input, { key: "Enter" });
  expect(picked[1]).toBe(fallback);
  fireEvent.click(button("Очистить"));
  expect(document.activeElement).toBe(input);
  expect(button("Условие")).toBeTruthy();
  search("нет такого блока");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(picked).toHaveLength(2);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(closed()).toBeFalse();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(closed()).toBeTrue();
});

test("Категория фокусирует первый доступный блок, «Назад» возвращает фокус на неё", () => {
  const { ui, button } = catalog(
    [{ ...card("if"), unavailable: "Ограничено" }, card("switch"), card("wait")],
    "back",
  );
  const logic = () => ui.getByRole("button", { name: /^Логика/ });
  fireEvent.click(logic());
  expect(document.activeElement).toBe(button("Добавить Выбор"));
  fireEvent.click(button("Назад"));
  expect(document.activeElement).toBe(logic());
});

test("MCP запрашивает действия только по явному подтверждению", async () => {
  const action = {
    ...card("log"),
    type: "action.office",
    title: "Офис",
    category: "MCP",
    unavailable: "Получить действия",
  };
  const { ui, input, search, button, picked, refreshed } = catalog([action], "offline");
  search("mcp офис");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(picked).toHaveLength(0);
  fireEvent.click(button("Получить действия"));
  expect(refreshed).toHaveLength(0);
  await act(async () => {
    fireEvent.click(
      within(ui.getByRole("alertdialog")).getByRole("button", { name: "Получить действия" }),
    );
  });
  expect(refreshed).toEqual(["action.office"]);
  expect(ui.getByText("Список действий обновлён.")).toBeTruthy();
});

test("Проверка с панели и из меню, смена события и сохранение передают id и закрывают меню", () => {
  const calls: string[] = [];
  const record = (action: string) => (id: string) => calls.push(`${action} ${id}`);
  const actions = {
    select: record("настроить"),
    remove: record("удалить"),
    checkUntil: record("проверить"),
    replace: record("заменить"),
    isTrigger: (id: string) => id === "start",
    saveBlock: record("сохранить"),
  };
  const ui = render(<NodeButton nodeId="start" name="Вручную" actions={actions} />);
  const node = ui.getByRole("button", { name: "Настроить Вручную" });
  fireEvent.click(ui.getByRole("button", { name: /Проверить до шага/ }));
  for (const name of ["Проверить до шага", "Сменить событие"]) {
    fireEvent.keyDown(node, { key: "F10", shiftKey: true });
    expect(ui.queryByRole("menuitem", { name: "В мои блоки" })).toBeNull();
    const item = ui.getByRole("menuitem", { name });
    fireEvent.click(item);
    expect(ui.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(node);
  }
  ui.rerender(<NodeButton nodeId="end" name="Итог" actions={actions} />);
  const step = ui.getByRole("button", { name: "Настроить Итог" });
  fireEvent.contextMenu(step);
  expect(ui.queryByRole("menuitem", { name: "Сменить событие" })).toBeNull();
  fireEvent.click(ui.getByRole("menuitem", { name: "В мои блоки" }));
  expect(ui.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(step);
  expect(calls).toEqual(["проверить start", "проверить start", "заменить start", "сохранить end"]);
});

test("В меню нет неподключённых команд, смена события доступна только для источника", () => {
  const base = { select: () => {}, remove: () => {} };
  const ui = render(<NodeButton nodeId="step" name="Если" actions={base} />);
  expect(ui.queryByRole("button", { name: /Проверить до шага/ })).toBeNull();
  for (const extra of [
    {},
    { replace: () => {} },
    { isTrigger: () => true },
    { isTrigger: () => true, saveBlock: () => {} },
    { replace: () => {}, isTrigger: () => false },
  ]) {
    ui.rerender(<NodeButton nodeId="step" name="Если" actions={{ ...base, ...extra }} />);
    fireEvent.contextMenu(ui.getByRole("button", { name: "Настроить Если" }));
    const items = ui.getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    expect(ui.queryByRole("menuitem", { name: "Сменить событие" })).toBeNull();
    fireEvent.keyDown(ui.getByRole("menu"), { key: "Escape" });
  }
});

test("Пустое событие не передаёт прежние данные, не удаляется и открывает только замену", () => {
  const calls: string[] = [];
  const stale = () => calls.push("старая команда");
  const actions = {
    select: stale,
    remove: stale,
    saveBlock: stale,
    checkUntil: stale,
    isTrigger: () => true,
    replace: (id: string) => calls.push(id),
  };
  const view = (vacant: boolean) => (
    <NodeButton
      nodeId="start"
      name="Старое"
      title="Старое"
      aria-description="Старое"
      actions={{ ...actions, vacant: (id) => vacant && id === "start" }}
      onClick={stale}
      onKeyDown={stale}
    >
      Старое
    </NodeButton>
  );
  const ui = render(view(false));
  fireEvent.contextMenu(ui.getByRole("button", { name: "Настроить Старое" }));
  ui.rerender(view(true));
  const node = ui.getByRole("button", { name: "Выбрать событие" });
  expect(node.matches(".ae-node[data-node-id=start]")).toBeTrue();
  expect(node.outerHTML).not.toContain("Старое");
  expect(node.textContent).toBe("Выбрать событие");
  expect(ui.getAllByRole("button")).toHaveLength(1);
  node.focus();
  expect(document.activeElement).toBe(node);
  for (const key of ["Delete", "Backspace", "F2", "ContextMenu", "F10"]) {
    fireEvent.keyDown(node, { key, shiftKey: key === "F10" });
  }
  fireEvent.contextMenu(node);
  expect(ui.queryByRole("menu")).toBeNull();
  fireEvent.click(node, { detail: 0 });
  expect(calls).toEqual(["start"]);
  ui.rerender(view(false));
  expect(ui.queryByRole("menu")).toBeNull();
});
