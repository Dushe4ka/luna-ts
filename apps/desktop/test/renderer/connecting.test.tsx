/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import type { LunaClient, ProjectRow } from "@luna/client";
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
    setOpenTask: () => {},
    onOpenTask: () => () => {},
    pickFolder: async () => null,
    openPath: async () => {},
    openExternal: async () => "opened",
    listFiles: async () => [],
    fileExists: async () => null,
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

/** Фабрика клиента: запоминает созданные и закрытые; `projects` — снимок для «Мастерской». */
function fakeClients(projects: ProjectRow[] | null = null) {
  const made: ServerConnection[] = [];
  let closed = 0;
  const makeClient = (conn: ServerConnection) => {
    made.push(conn);
    return {
      close: async () => {
        closed += 1;
      },
      // «Мастерская» сразу открывает поток: без событий, до отмены
      listProjects: async () => projects ?? [],
      // App читает настройки (свои серверы модели — для подсказки под ошибкой хода)
      // (модель настроена — мастер первого запуска не открывается)
      getSettings: async () => ({
        provider: "ollama",
        providers: [{ name: "ollama", kind: "preset", has_key: false }],
      }),
      stream: async function* (signal?: AbortSignal) {
        if (projects !== null) yield { event: "snapshot", sessions: [] };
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
    expect(view.getByRole("heading", { name: "Работает другая версия Luna (0.9.0)" })).toBeTruthy();
    expect(
      view.getByText(
        "Дождитесь окончания задач в другой Luna или закройте её, затем нажмите «Повторить».",
      ),
    ).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Повторить" }));
    await waitFor(() => expect(calls.retry).toBe(1));
  });

  test("брошенный файл на экране запуска ничего не открывает (default отменён)", () => {
    const { bridge } = fakeBridge({ kind: "starting" });
    const view = render(<App bridge={bridge} makeClient={fakeClients().makeClient} />);
    const target = view.getByText("Luna запускается…");
    const files = [new File([], "a.txt")];
    const over = fireEvent.dragOver(target, { dataTransfer: { files, types: ["Files"] } });
    const drop = fireEvent.drop(target, { dataTransfer: { files, types: ["Files"] } });
    // fireEvent возвращает false, если обработчик вызвал preventDefault
    expect(over).toBe(false);
    expect(drop).toBe(false);
    view.unmount();
    expect(fireEvent.drop(document.body, { dataTransfer: { files, types: ["Files"] } })).toBe(true);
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
    // «Мастерская» остаётся под баннером
    expect(view.getByRole("navigation", { name: "Проекты" })).toBeTruthy();
    await emit({ kind: "ready", url: CONN.url });
    expect(clients.made).toHaveLength(2);
    expect(view.queryByRole("status")).toBeNull();
  });

  test("ready → lost → starting (автоперезапуск) → ready: «Мастерская» и баннер, без экрана запуска", async () => {
    const { bridge, emit } = fakeBridge({ kind: "ready", url: CONN.url });
    const clients = fakeClients();
    const view = await renderApp(<App bridge={bridge} makeClient={clients.makeClient} />);
    await emit({ kind: "lost", retrying: true });
    // надзор сразу начинает перезапуск: `starting` не должен сменить окно на экран запуска
    await emit({ kind: "starting" });
    expect(view.queryByText("Luna запускается…")).toBeNull();
    expect(view.getByRole("status").textContent).toBe("Связь с Luna потеряна. Переподключаюсь…");
    expect(view.getByRole("navigation", { name: "Проекты" })).toBeTruthy();
    await emit({ kind: "ready", url: CONN.url });
    expect(clients.made).toHaveLength(2);
    expect(view.queryByRole("status")).toBeNull();
    expect(view.getByRole("navigation", { name: "Проекты" })).toBeTruthy();
  });

  test("после ready: «Повторить» (starting) — баннер; failed — полноэкранная ошибка с журналом", async () => {
    const { bridge, emit } = fakeBridge({ kind: "ready", url: CONN.url });
    const view = await renderApp(<App bridge={bridge} makeClient={fakeClients().makeClient} />);
    await emit({ kind: "starting" });
    expect(view.queryByText("Luna запускается…")).toBeNull();
    expect(view.getByRole("status").textContent).toBe("Связь с Luna потеряна. Переподключаюсь…");
    await emit({ kind: "failed", message: "Сервер Luna перестал отвечать", logPath: "/l/s.log" });
    expect(view.getByRole("alert").textContent).toContain("Не удалось запустить Luna");
    expect(view.getByText("/l/s.log")).toBeTruthy();
    expect(view.queryByRole("navigation", { name: "Проекты" })).toBeNull();
  });

  test("выбранный проект переживает lost → ready", async () => {
    const zero = { running: 0, queued: 0, waiting: 0, done: 0, error: 0 };
    const row = (workdir: string, name: string): ProjectRow => ({
      workdir,
      name,
      kind: "project",
      exists: true,
      counts: { ...zero },
    });
    const { bridge, emit } = fakeBridge({ kind: "ready", url: CONN.url });
    const clients = fakeClients([row("/p/shop", "shop"), row("/p/blog", "blog")]);
    const view = await renderApp(<App bridge={bridge} makeClient={clients.makeClient} />);
    // уведомления хранилища идут по таймеру «кадра» (~33 мс)
    const frame = () => act(async () => new Promise((r) => setTimeout(r, 80)));
    await frame();
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "blog" }));
    });
    const current = () => view.getByRole("button", { name: "blog" }).getAttribute("aria-current");
    expect(current()).toBe("true");
    await emit({ kind: "lost", retrying: true });
    expect(current()).toBe("true");
    await emit({ kind: "ready", url: CONN.url });
    await frame();
    expect(clients.made).toHaveLength(2);
    expect(current()).toBe("true");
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

describe("App: внешний вид доходит до фона «Созвездия»", () => {
  /** Подменить свойство на время теста; возвращает откат. */
  function stubAll() {
    const env = { raf: 0, fills: 0 };
    const saved: [Record<string, unknown>, string, unknown][] = [];
    const stub = (target: object, key: string, value: unknown) => {
      const t = target as Record<string, unknown>;
      saved.push([t, key, t[key]]);
      t[key] = value;
    };
    stub(globalThis, "requestAnimationFrame", () => {
      env.raf += 1;
      return env.raf;
    });
    stub(globalThis, "cancelAnimationFrame", () => {});
    stub(window, "matchMedia", (query: string) => ({
      media: query,
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const ctx = {
      setTransform: () => {},
      clearRect: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      arc: () => {},
      fill: () => {
        env.fills += 1;
      },
    };
    stub(HTMLCanvasElement.prototype, "getContext", () => ctx);
    stub(HTMLElement.prototype, "getBoundingClientRect", () => ({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
    }));
    const restore = () => {
      for (const [t, key, value] of saved.reverse()) t[key] = value;
    };
    return { env, restore };
  }

  const cases = [
    {
      name: "густо и «меньше движения» — один кадр из 90 звёзд, без цикла",
      saved: { background: true, density: "many", reduceMotion: true },
      raf: 0,
      fills: 90,
      motion: "reduce",
    },
    {
      name: "фон выключен — ничего не рисуется",
      saved: { background: false, density: "few", reduceMotion: false },
      raf: 0,
      fills: 0,
      motion: undefined,
    },
    {
      name: "по умолчанию — анимация идёт",
      saved: null,
      raf: 1,
      fills: 0,
      motion: undefined,
    },
  ] as const;

  for (const c of cases) {
    test(c.name, () => {
      const { env, restore } = stubAll();
      try {
        window.localStorage.clear();
        if (c.saved !== null) {
          window.localStorage.setItem("luna.appearance", JSON.stringify(c.saved));
        }
        const { bridge } = fakeBridge({ kind: "starting" });
        const view = render(<App bridge={bridge} makeClient={fakeClients().makeClient} />);
        expect(env.raf).toBe(c.raf);
        expect(env.fills).toBe(c.fills);
        expect(document.documentElement.dataset.motion).toBe(c.motion);
        view.unmount();
      } finally {
        window.localStorage.clear();
        delete document.documentElement.dataset.motion;
        restore();
      }
    });
  }
});
