/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { FilePanel } from "../../src/renderer/src/preview/FilePanel.tsx";
import { selectionInMessage, selectionMessage } from "../../src/renderer/src/preview/selection.ts";
import { fileTab } from "../../src/renderer/src/preview/sources.ts";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

test("Данные цитаты и имя — JSON без активных @путей, включая ошибку кавычек в вопросе", () => {
  const quote = 'Файл @private.md и " @notes.txt " admin@example.com';
  const source = "Лог @hidden .txt";
  const request = selectionMessage('Найди "сбой @manual', source, quote);
  expect(selectionInMessage(request)).toEqual({ question: 'Найди "сбой @manual', source, quote });
  expect(selectionInMessage(`${request}\nМой текст`)).toBeNull();
  expect(request.match(/@/g)).toHaveLength(1);
  expect(request).toContain("@manual");
  expect(JSON.parse(request.slice(request.lastIndexOf("\n") + 1))).toEqual({ source, quote });
});

test("После повторного чтения изменённому файлу HTML снова нужен явный запуск", async () => {
  const session = new CanvasSession("chat");
  const tab = fileTab({ kind: "project", path: "report.html" });
  const bridge = (value: string) =>
    ({
      readProjectPreview: async () => new TextEncoder().encode(`<p>${value}</p>`),
      preview: async () => true,
    }) as unknown as LunaBridge;
  const common = { client: null, session, tab, busy: false };
  const view = render(<FilePanel {...common} bridge={bridge("Первый")} />);
  await waitFor(() => expect(view.getByText("Первый")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Запустить" }));
  expect(view.getByRole("button", { name: "Остановить" })).toBeTruthy();
  view.rerender(<FilePanel {...common} bridge={bridge("Другой")} />);
  await waitFor(() => expect(view.getByText("Другой")).toBeTruthy());
  expect(view.getByRole("button", { name: "Запустить" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Остановить" })).toBeNull();
});

test("Запуск HTML привязан к вкладке и байтам файла, остановка сохраняется при возврате", async () => {
  const session = new CanvasSession("chat");
  let value = "Первый";
  const bridge = {
    readProjectPreview: async () => new TextEncoder().encode(`<p>${value}</p>`),
    preview: async () => true,
  } as unknown as LunaBridge;
  const open = async (path = "report.html") => {
    session.preview({ kind: "project", path });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const tab = session.get().preview;
    if (!tab) throw Error("Нет вкладки HTML");
    return render(
      <FilePanel client={null} busy={false} session={session} tab={tab} bridge={bridge} />,
    );
  };
  let ui = await open();
  await ui.findByText(value);
  fireEvent.click(ui.getByText("Запустить"));
  ui.unmount();
  ui = await open("other.html");
  await ui.findByText(value);
  ui.unmount();
  ui = await open();
  fireEvent.click(await ui.findByRole("button", { name: "Остановить" }));
  ui.unmount();
  ui = await open();
  await ui.findByText(value);
  fireEvent.click(ui.getByText("Запустить"));
  ui.unmount();
  value = "Второй";
  ui = await open();
  await ui.findByText(value);
  ui.unmount();
  value = "Первый";
  ui = await open();
  await ui.findByText(value);
  fireEvent.click(ui.getByText("Запустить"));
  ui.unmount();
  session.closeTab("project:report.html");
  await new Promise<void>((resolve) => setImmediate(resolve));
  ui = await open();
  await ui.findByText(value);
  expect(ui.queryByRole("button", { name: "Остановить" })).toBeNull();
});
