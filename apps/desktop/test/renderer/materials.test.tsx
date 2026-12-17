/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { Material, MaterialList } from "@luna/protocol";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { Bubble } from "../../src/renderer/src/components/Bubble.tsx";
import { MaterialsPanel } from "../../src/renderer/src/components/MaterialsPanel.tsx";
import { withDom } from "./setup.ts";

withDom();

const sid = "materials-session";
const report = `${"длинное-имя-".repeat(12)}.xlsx`;
const material = (id: string, name: string, kind: Material["kind"]): Material => ({
  id,
  kind,
  sessionId: sid,
  displayName: name,
  mediaType: "application/octet-stream",
  byteSize: 2_048,
  createdAt: 1,
  status: "ready",
});

test("лента показывает вложение сообщения без подписи и обычное старое сообщение", () => {
  const attachment = material("input-1", "Таблица.xlsx", "input");
  const view = render(
    <>
      <Bubble item={{ kind: "user", id: "first", text: "Старая история" }} onLink={() => {}} />
      <Bubble
        item={{ kind: "user", id: "second", text: "", materials: [attachment] }}
        onLink={() => {}}
      />
    </>,
  );
  expect(view.getByText("Старая история")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Вложения сообщения, Таблица.xlsx, 2 КиБ" }));
  const list = view.getByRole("list", { name: "Вложения сообщения" });
  expect(within(list).getByText(attachment.displayName)).toBeTruthy();
  expect(within(list).getByText("XLSX")).toBeTruthy();
  expect(within(list).getByText("2 КиБ")).toBeTruthy();
  expect(list.closest(".msg")?.querySelector(".msg__text")).toBeNull();
});

test("панель обновляется после хода и переподключения, экспорт различает одинаковые имена", async () => {
  const first = material("result-1", report, "result");
  const second = material("result-2", report, "result");
  let list: MaterialList = { draft: [], inputs: [], results: [] };
  const client = () => ({ listMaterials: async () => list }) as unknown as LunaClient;
  const initial = client();
  const saved: string[] = [];
  const dragged: string[] = [];
  const bridge = {
    prepareResultExport: async (_session: string, id: string) => ({
      handle: `handle-${id}`,
      expiresAt: Date.now() + 3_600_000,
    }),
    saveResultAs: async (_session: string, id: string) => {
      saved.push(id);
      if (saved.length === 1) throw new Error("private path");
      return "saved" as const;
    },
    startResultDrag: async (handle: string) => {
      dragged.push(handle);
      return true;
    },
  };
  const panel = (client: LunaClient, status: string) => (
    <MaterialsPanel client={client} sessionId={sid} status={status} bridge={bridge} />
  );
  const page = render(panel(initial, "working"));
  await act(async () => fireEvent.click(page.getByRole("button", { name: "Материалы" })));
  expect(page.getByText("Пока нет отправленных файлов.")).toBeTruthy();
  expect(page.getByText("Здесь появятся файлы, которые опубликует Luna.")).toBeTruthy();

  list = {
    draft: [material("input-1", "Черновик.csv", "input")],
    inputs: [material("input-2", "Вопрос.csv", "input")],
    results: [first],
  };
  await act(async () => page.rerender(panel(initial, "idle")));
  expect(page.getByText("Вопрос.csv")).toBeTruthy();
  const draft = within(page.getByRole("region", { name: "Черновик" }));
  expect(draft.getByText("Черновик.csv")).toBeTruthy();
  expect(draft.queryByRole("button", { name: /Сохранить как/ })).toBeNull();

  list = { ...list, results: [first, second] };
  await act(async () => page.rerender(panel(client(), "idle")));
  const results = within(page.getByRole("region", { name: "От Luna" }));
  expect(results.getByText(report)).toBeTruthy();
  expect(results.queryByRole("button", { name: /Сохранить как/ })).toBeNull();
  await act(async () => fireEvent.click(results.getByRole("button", { name: /×2/ })));
  const saveFirst = results.getByRole("button", { name: /Сохранить как.*№ 1$/ });
  const saveSecond = results.getByRole("button", { name: /Сохранить как.*№ 2$/ });
  await act(async () => fireEvent.click(saveSecond));
  expect(page.getByRole("alert").textContent).toBe("Не удалось сохранить файл. Повторите попытку.");
  await act(async () => fireEvent.click(saveFirst));
  expect(page.getByText("Файл сохранён.")).toBeTruthy();
  expect(saved).toEqual([second.id, first.id]);
  const row = saveFirst.closest("li");
  if (!row) throw new Error("Нет карточки результата");
  expect(row.getAttribute("draggable")).toBe("true");
  await act(async () => fireEvent.dragStart(row));
  expect(dragged).toEqual([`handle-${first.id}`]);
});

test("панель группирует только точные имена в одной секции и ограничивает число строк", async () => {
  const first = {
    ...material("one", "Фото.png", "input"),
    createdAt: new Date(2026, 0, 1, 14, 24).getTime() / 1000,
  };
  const list: MaterialList = {
    inputs: [
      first,
      material("lower", "фото.png", "input"),
      material("a", "Схема.pdf", "input"),
      material("b", "Смета.csv", "input"),
      material("c", "Скрытый.pdf", "input"),
      { ...first, id: "two" },
      { ...first, id: "three", createdAt: first.createdAt + 120, byteSize: 512 },
    ],
    results: [material("result", first.displayName, "result")],
    draft: Array.from({ length: 6 }, (_, i) => material(`d${i}`, `Файл-${i}.csv`, "input")),
  };
  const client = { listMaterials: async () => list } as unknown as LunaClient;
  const page = render(<MaterialsPanel client={client} sessionId={sid} status="idle" bridge={{}} />);
  await act(async () => fireEvent.click(page.getByRole("button", { name: "Материалы" })));
  const inputs = within(page.getByRole("region", { name: "От вас" }));
  const draft = within(page.getByRole("region", { name: "Черновик" }));
  const results = within(page.getByRole("region", { name: "От Luna" }));
  expect(inputs.getByRole("heading").textContent).toContain("7");
  expect(inputs.getAllByRole("listitem")).toHaveLength(4);
  expect(inputs.getByText("фото.png")).toBeTruthy();
  expect(inputs.queryByText("Скрытый.pdf")).toBeNull();
  expect(results.getByText(first.displayName)).toBeTruthy();
  expect(results.queryByText(/×/)).toBeNull();
  const stack = inputs.getByRole("button", { name: /Фото.png.*×3/ });
  expect(stack.getAttribute("aria-expanded")).toBe("false");
  expect(stack.querySelectorAll(".material__preview")).toHaveLength(3);
  fireEvent.click(stack);
  expect(stack.getAttribute("aria-expanded")).toBe("true");
  const copies = within(inputs.getByRole("list", { name: first.displayName }));
  expect(copies.getByText("№ 1 · 14:24")).toBeTruthy();
  expect(copies.getByText("№ 2 · 14:24")).toBeTruthy();
  expect(copies.getByText("№ 3 · 14:26")).toBeTruthy();
  expect(copies.getAllByText("2 КиБ")).toHaveLength(2);
  expect(copies.getByText("512 Б")).toBeTruthy();
  fireEvent.click(inputs.getByRole("button", { name: "Показать ещё (1)" }));
  expect(inputs.getByText("Скрытый.pdf")).toBeTruthy();
  expect(draft.getAllByRole("listitem")).toHaveLength(4);
  fireEvent.click(draft.getByRole("button", { name: "Показать ещё (2)" }));
  fireEvent.click(inputs.getByRole("button", { name: "Свернуть" }));
  expect(inputs.queryByText("Скрытый.pdf")).toBeNull();
  expect(draft.getAllByRole("listitem")).toHaveLength(6);
  fireEvent.click(stack);
  expect(inputs.queryByRole("list", { name: first.displayName })).toBeNull();
});

test("панель повторяет запрос и сохраняет доступ к просмотру и экспорту при сбое drag", async () => {
  const file = material("one", "Документ.pdf", "result");
  let attempts = 0;
  const client = {
    listMaterials: async () => {
      if (++attempts === 1) throw new Error("private path");
      return { inputs: [], results: [file], draft: [] };
    },
  } as unknown as LunaClient;
  const bridge = {
    prepareResultExport: async () => {
      throw new Error("private path");
    },
    saveResultAs: async () => "cancelled" as const,
  };
  const page = render(
    <MaterialsPanel client={client} sessionId={sid} status="idle" bridge={bridge} />,
  );
  await act(async () => fireEvent.click(page.getByRole("button", { name: "Материалы" })));
  expect(page.getByRole("alert").textContent).toBe("Не удалось получить список материалов.");
  await act(async () => fireEvent.click(page.getByRole("button", { name: "Обновить список" })));
  expect(page.getByRole("alert").textContent).toContain("Перетаскивание недоступно");
  expect(page.queryByText(/private path/)).toBeNull();
  const preview = page.getByRole("button", { name: /Посмотреть Документ.pdf/ });
  expect(preview.querySelector(".material__preview .material__file-icon")).toBeTruthy();
  fireEvent.click(preview);
  expect(page.getByRole("dialog", { name: file.displayName })).toBeTruthy();
  fireEvent.click(page.getByRole("button", { name: "Закрыть просмотр" }));
  const save = page.getByRole("button", { name: /Сохранить как/ });
  expect((save as HTMLButtonElement).disabled).toBe(false);
  await act(async () => fireEvent.click(save));
  expect(page.queryByText("Файл сохранён.")).toBeNull();
});

test("открытая панель обновляет просроченный handle и показывает отказ Electron", async () => {
  const result = material("result-1", "Отчёт.pdf", "result");
  const list: MaterialList = { draft: [], inputs: [], results: [result] };
  const client = { listMaterials: async () => list } as unknown as LunaClient;
  let prepared = 0;
  const dragged: string[] = [];
  const bridge = {
    prepareResultExport: async () => ({
      handle: `handle-${++prepared}`,
      expiresAt: Date.now() + (prepared === 1 ? 0 : 3_600_000),
    }),
    startResultDrag: async (handle: string) => {
      dragged.push(handle);
      return dragged.length > 1;
    },
    saveResultAs: async () => "saved" as const,
  };
  const page = render(
    <MaterialsPanel client={client} sessionId={sid} status="idle" bridge={bridge} />,
  );
  await act(async () => fireEvent.click(page.getByRole("button", { name: "Материалы" })));
  const save = page.getByRole("button", { name: /Сохранить как/ });
  const row = save.closest("li");
  if (!row) throw new Error("Нет карточки результата");
  await waitFor(() => {
    expect(prepared).toBe(2);
    expect(row.getAttribute("draggable")).toBe("true");
  });
  await act(async () => fireEvent.dragStart(row));
  expect(dragged).toEqual(["handle-2"]);
  expect(within(row).getByRole("alert").textContent).toContain("Не удалось перетащить файл");
  expect((save as HTMLButtonElement).disabled).toBe(false);
  await act(async () => fireEvent.dragStart(row));
  expect(within(row).queryByRole("alert")).toBeNull();
});

test("вложения над подписью сворачиваются в одну строку без действий черновика", () => {
  const materials = [material("1", report, "input"), material("2", "Бюджет.csv", "input")];
  const view = render(
    <Bubble item={{ kind: "user", id: "m", text: "Сравни", materials }} onLink={() => {}} />,
  );
  const toggle = view.getByRole("button", { name: "Вложения сообщения, 2 файла, 4 КиБ" });
  expect(view.getByText("Сравни").previousElementSibling?.contains(toggle)).toBe(true);
  expect(view.queryByRole("list")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByTitle(report)).toBeTruthy();
  expect(view.getAllByRole("listitem")).toHaveLength(2);
  expect(view.queryByRole("button", { name: /Удалить/ })).toBeNull();
  fireEvent.click(toggle);
  expect(view.queryByRole("list")).toBeNull();
});
