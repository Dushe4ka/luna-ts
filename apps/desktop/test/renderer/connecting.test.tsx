/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { App } from "../../src/renderer/src/App.tsx";
import type { LunaBridge, ServerConnection, ServerState } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

const CONN: ServerConnection = {
  url: "http://127.0.0.1:4321",
  token: "SECRET-TOKEN",
  version: "1",
};

/** Поддельный мост: состояние задаёт тест через `emit`. */
function fakeBridge(initial: ServerState) {
  let current = initial;
  const listeners = new Set<(s: ServerState) => void>();
  const calls = { retry: 0, server: 0 };
  const bridge: LunaBridge = {
    server: async () => {
      calls.server += 1;
      if (current.kind !== "ready") throw new Error("сервер не готов");
      return CONN;
    },
    onServerState: (cb) => {
      listeners.add(cb);
      cb(current);
      return () => listeners.delete(cb);
    },
    retryServer: async () => {
      calls.retry += 1;
    },
    pickFolder: async () => null,
    openPath: async () => {},
    openExternal: async () => "opened",
    listFiles: async () => [],
    pathForFile: () => "",
    platform: "darwin",
  };
  // async act: и смена состояния, и последующий `server()` успевают внутри act
  const emit = (s: ServerState) =>
    act(async () => {
      current = s;
      for (const cb of listeners) cb(s);
    });
  return { bridge, emit, calls, listeners };
}

/** Фабрика клиента: запоминает созданные и закрытые. */
function fakeClients() {
  const made: ServerConnection[] = [];
  let closed = 0;
  const makeClient = (conn: ServerConnection) => {
    made.push(conn);
    return {
      close: async () => {
        closed += 1;
      },
      // «Мастерская» сразу открывает поток: без событий, до отмены
      listProjects: async () => [],
      stream: async function* (signal?: AbortSignal) {
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        yield* [];
      },
    } as unknown as LunaClient;
  };
  return { made, closed: () => closed, makeClient };
}

/** Рендер внутри async act: промис `server()` и создание клиента — до выхода из act. */
async function renderApp(ui: ReactElement) {
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(ui);
  });
  if (view === undefined) throw new Error("render не выполнился");
  return view;
}

describe("экраны подключения", () => {
  test("starting — «Luna запускается…»", () => {
    const { bridge } = fakeBridge({ kind: "starting" });
    const view = render(<App bridge={bridge} makeClient={fakeClients().makeClient} />);
    expect(view.getByText("Luna запускается…")).toBeTruthy();
  });

  test("failed — текст, путь к журналу, «Повторить» вызывает retryServer", async () => {
    const { bridge, calls } = fakeBridge({
      kind: "failed",
      message: "Сервер Luna перестал отвечать",
      logPath: "/logs/Мой журнал/server.log",
    });
    const view = render(<App bridge={bridge} makeClient={fakeClients().makeClient} />);
    expect(view.getByText("Сервер Luna перестал отвечать")).toBeTruthy();
    expect(view.getByText("/logs/Мой журнал/server.log")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Повторить" }));
    await waitFor(() => expect(calls.retry).toBe(1));
  });

  test("busy-other — другая версия и «Повторить»", async () => {
    const { bridge, calls } = fakeBridge({ kind: "busy-other", version: "0.9.0" });
    const view = render(<App bridge={bridge} makeClient={fakeClients().makeClient} />);
    expect(
      view.getByText(
        "Работает другая версия Luna (0.9.0). Дождитесь окончания задач или закройте её",
      ),
    ).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Повторить" }));
    await waitFor(() => expect(calls.retry).toBe(1));
  });

  test("ready — клиент из server(), токен не попадает в DOM", async () => {
    const { bridge } = fakeBridge({ kind: "ready", url: CONN.url });
    const clients = fakeClients();
    const view = await renderApp(<App bridge={bridge} makeClient={clients.makeClient} />);
    expect(clients.made).toEqual([CONN]);
    expect(view.queryByText("Luna запускается…")).toBeNull();
    expect(view.baseElement.innerHTML).not.toContain("SECRET-TOKEN");
    // клиент готов — открыта «Мастерская»
    expect(view.getByRole("navigation", { name: "Проекты" })).toBeTruthy();
  });

  test("lost — баннер поверх окна, клиент закрыт; ready — новый клиент", async () => {
    const { bridge, emit } = fakeBridge({ kind: "ready", url: CONN.url });
    const clients = fakeClients();
    const view = await renderApp(<App bridge={bridge} makeClient={clients.makeClient} />);
    expect(clients.made).toHaveLength(1);
    await emit({ kind: "lost", retrying: true });
    expect(view.getByRole("status").textContent).toBe("Связь с Luna потеряна. Переподключаюсь…");
    expect(clients.closed()).toBe(1);
    await emit({ kind: "ready", url: CONN.url });
    expect(clients.made).toHaveLength(2);
    expect(view.queryByRole("status")).toBeNull();
  });

  test("размонтирование закрывает клиента и снимает подписку", async () => {
    const { bridge, listeners } = fakeBridge({ kind: "ready", url: CONN.url });
    const clients = fakeClients();
    const view = await renderApp(<App bridge={bridge} makeClient={clients.makeClient} />);
    expect(clients.made).toHaveLength(1);
    view.unmount();
    expect(listeners.size).toBe(0);
    await waitFor(() => expect(clients.closed()).toBe(1));
  });
});
