/** @jsxImportSource react */
import { expect, spyOn, test } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { DEFAULT_APPEARANCE } from "../../src/renderer/src/state/appearance.ts";
import { Settings, type SettingsSection } from "../../src/renderer/src/views/Settings.tsx";
import { Preview } from "../../src/renderer/src/views/settings/Preview.tsx";
import type { PreviewAdmin, PreviewStatus } from "../../src/shared/preview.ts";
import { withDom, withLunaMock } from "./setup.ts";

withDom();
withLunaMock();

const server = {
  id: "be28fa00-c247-489a-8760-7ed95ef43c38",
  title: "Витрина",
  url: "http://127.0.0.1:4200/",
  pinned: false,
  lastUsed: 1_750_000_000_000,
};

function bridge(previewServers?: (action?: PreviewAdmin) => Promise<PreviewStatus>) {
  Object.defineProperty(window, "luna", { configurable: true, value: { previewServers } });
}

function Harness() {
  const [section, onSection] = useState<SettingsSection>("projects");
  return (
    <Settings
      client={null}
      task={null}
      section={section}
      onSection={onSection}
      onClose={() => {}}
      theme={{ mode: "system", setMode: () => {} }}
      appearance={{ appearance: DEFAULT_APPEARANCE, setAppearance: () => {} }}
    />
  );
}

test("Опрос только в «Предпросмотре», запоздавший ответ не возвращает остановленный сервер", async () => {
  const stale = Promise.withResolvers<PreviewStatus>();
  let reads = 0;
  const actions: PreviewAdmin[] = [];
  bridge(async (action) => {
    if (action) {
      actions.push(action);
      return { hours: 6, servers: [] };
    }
    reads++;
    if (reads === 2) return stale.promise;
    return { hours: 6, servers: reads === 1 ? [server] : [] };
  });
  const schedule = spyOn(window, "setInterval");
  const cancel = spyOn(window, "clearInterval");
  try {
    const view = render(<Harness />);
    const click = async (name: string | RegExp) => {
      await act(async () => {
        fireEvent.click(view.getByRole("button", { name }));
      });
    };
    expect(reads).toBe(0);
    await click("Предпросмотр");
    expect(view.queryByText(/Нет связи с Luna/)).toBeNull();
    expect(view.getByText(server.url)).toBeTruthy();
    expect(reads).toBe(1);
    const index = schedule.mock.calls.findIndex(([, ms]) => ms === 60_000);
    const tick = schedule.mock.calls[index]?.[0];
    if (typeof tick !== "function") throw new Error("Нет минутного таймера");
    tick();
    expect(reads).toBe(2);
    await click(/Остановить/);
    expect(actions).toEqual([{ kind: "stop", id: server.id }]);
    await act(async () => stale.resolve({ hours: 6, servers: [server] }));
    expect(view.getByText("Нет работающих серверов.")).toBeTruthy();
    await click("Проекты");
    expect(cancel).toHaveBeenCalledWith(schedule.mock.results[index]?.value);
    await click("Предпросмотр");
    expect(reads).toBe(3);
  } finally {
    schedule.mockRestore();
    cancel.mockRestore();
  }
});

test("Все сроки простоя, открытие в браузере и закрепление по id используют ответ моста", async () => {
  let status: PreviewStatus = { hours: 24, servers: [server] };
  const actions: PreviewAdmin[] = [];
  bridge(async (action) => {
    if (action) actions.push(action);
    if (action?.kind === "timeout") status.hours = action.hours;
    if (action?.kind === "pin")
      status = { ...status, servers: [{ ...server, pinned: !status.servers[0]?.pinned }] };
    return { ...status };
  });
  const view = render(<Preview />);
  const select = (await view.findByRole("combobox", {
    name: /Останавливать серверы/,
  })) as HTMLSelectElement;
  expect(select.value).toBe("24");
  expect(view.getByRole("option", { selected: true }).textContent).toContain("по умолчанию");
  expect(view.getAllByRole("option")).toHaveLength(5);
  for (const hours of [1, 6, 12, 0, 24] as const) {
    await act(async () => {
      fireEvent.change(select, { target: { value: String(hours) } });
    });
    expect(actions.at(-1)).toEqual({ kind: "timeout", hours });
    expect(select.value).toBe(String(hours));
  }
  for (const name of [/Открыть в браузере/, /Закрепить/, /Открепить/]) {
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name }));
    });
    if (name.test("Закрепить")) expect(view.getByText("Закреплён")).toBeTruthy();
  }
  expect(view.queryByText("Закреплён")).toBeNull();
  expect(actions.slice(5)).toEqual([
    { kind: "external", id: server.id },
    { kind: "pin", id: server.id },
    { kind: "pin", id: server.id },
  ]);
  expect(view.getByRole("button", { name: /Закрепить/ })).toBeTruthy();
});

test("Ошибка записи сохраняет прежний срок, обновление запрашивает статус без повторной записи", async () => {
  let reads = 0;
  bridge(async (action) => {
    if (action) throw new Error("IPC");
    reads++;
    return { hours: 12, servers: [] };
  });
  const view = render(<Preview />);
  const select = (await view.findByRole("combobox")) as HTMLSelectElement;
  fireEvent.change(select, { target: { value: "0" } });
  expect((await view.findByRole("alert")).textContent).toContain("Не удалось сохранить");
  expect(select.value).toBe("12");
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Обновить" }));
  });
  expect(reads).toBe(2);
  expect(view.queryByRole("alert")).toBeNull();
});

test("Без метода моста раздел сообщает о недоступности управления", () => {
  bridge();
  const view = render(<Preview />);
  expect(view.getByRole("status").textContent).toContain("недоступно");
  expect(view.queryByRole("combobox")).toBeNull();
});
