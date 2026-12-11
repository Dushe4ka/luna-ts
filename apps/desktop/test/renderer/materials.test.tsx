/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { Material, MaterialList } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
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
  const list = view.getByRole("list", { name: "Вложения сообщения" });
  expect(within(list).getByText(attachment.displayName)).toBeTruthy();
  expect(within(list).getByText("XLSX · 2 КиБ")).toBeTruthy();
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
    prepareResultExport: async (_session: string, id: string) => `handle-${id}`,
    saveResultAs: async (_session: string, id: string) => {
      saved.push(id);
      if (saved.length === 1) throw new Error("private path");
      return "saved" as const;
    },
    startResultDrag: (handle: string) => dragged.push(handle),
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
  expect(page.queryByText("Черновик.csv")).toBeNull();

  list = { ...list, results: [first, second] };
  await act(async () => page.rerender(panel(client(), "idle")));
  expect(page.getAllByText(report)).toHaveLength(2);
  const [saveFirst, saveSecond] = page.getAllByRole("button", { name: /Сохранить как/ });
  if (!saveFirst || !saveSecond) throw new Error("Нет кнопок сохранения");
  await act(async () => fireEvent.click(saveSecond));
  expect(page.getByRole("alert").textContent).toBe("Не удалось сохранить файл. Повторите попытку.");
  await act(async () => fireEvent.click(saveFirst));
  expect(page.getByText("Файл сохранён.")).toBeTruthy();
  expect(saved).toEqual([second.id, first.id]);
  const row = saveFirst.closest("li");
  if (!row) throw new Error("Нет карточки результата");
  expect(row.getAttribute("draggable")).toBe("true");
  fireEvent.dragStart(row);
  expect(dragged).toEqual([`handle-${first.id}`]);
});
