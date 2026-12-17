/** @jsxImportSource react */
import { afterEach, describe, expect, test } from "bun:test";
import type { LunaClient, ProviderCheck, Settings, SettingsPatch, StreamEvent } from "@luna/client";
import { ServerError } from "@luna/client";
import type { Scheduler } from "@luna/react";
import { act, fireEvent, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { App } from "../../src/renderer/src/App.tsx";
import { needsWizard, type StartTarget } from "../../src/renderer/src/state/firstRun.ts";
import { settingsChanged } from "../../src/renderer/src/state/settings.ts";
import { Wizard } from "../../src/renderer/src/views/Wizard.tsx";
import { Workshop } from "../../src/renderer/src/views/Workshop.tsx";
import type { LunaBridge, ServerState } from "../../src/shared/bridge.ts";
import { withDom, withLunaMock } from "./setup.ts";

withDom();

const SHOP = "/home/u/сайт";
const PERSONAL = "/home/u/Documents/Luna";

function settingsOf(extra: Partial<Settings> = {}): Settings {
  return {
    provider: "openai",
    model: null,
    providers: [
      { name: "openai", kind: "preset", default_model: "gpt-test", has_key: false },
      { name: "ollama", kind: "preset", base_url: "http://localhost:11434/v1", has_key: false },
    ],
    offline: false,
    access: "ask",
    max_concurrent: null,
    max_concurrent_effective: 4,
    max_cost: null,
    personal_dir: null,
    ...extra,
  };
}

describe("needsWizard", () => {
  test("у текущего провайдера есть ключ — мастер не нужен (пользователь CLI)", () => {
    const s = settingsOf({
      providers: [{ name: "openai", kind: "preset", has_key: true }],
    });
    expect(needsWizard(s)).toBe(false);
  });

  test("ключа нет — мастер нужен", () => {
    expect(needsWizard(settingsOf())).toBe(true);
  });

  test("свой сервер, в том числе без ключа — мастер не нужен", () => {
    const s = settingsOf({
      provider: "work",
      providers: [
        { name: "openai", kind: "preset", has_key: false },
        { name: "work", kind: "custom", base_url: "http://10.0.0.5:8000/v1", has_key: false },
      ],
    });
    expect(needsWizard(s)).toBe(false);
  });

  test("ollama без ключа — мастер не нужен", () => {
    expect(needsWizard(settingsOf({ provider: "ollama" }))).toBe(false);
  });

  test("текущего провайдера нет в списке — мастер нужен", () => {
    expect(needsWizard(settingsOf({ provider: "ghost" }))).toBe(true);
  });

  test("ключ у другого провайдера не считается: важен текущий", () => {
    const s = settingsOf({
      providers: [
        { name: "openai", kind: "preset", has_key: false },
        { name: "anthropic", kind: "preset", has_key: true },
      ],
    });
    expect(needsWizard(s)).toBe(true);
  });
});

interface FakeOptions {
  settings?: Settings;
  /** Что вернёт pickFolder. */
  addError?: Error;
}

function fakeClient(opts: FakeOptions = {}) {
  let settings = opts.settings ?? settingsOf();
  const calls = {
    patch: [] as SettingsPatch[],
    setKey: [] as [string, string, string | undefined][],
    check: 0,
    addProject: [] as string[],
    personal: 0,
  };
  const client = {
    getSettings: async () => settings,
    patchSettings: async (body: SettingsPatch) => {
      calls.patch.push(body);
      settings = {
        ...settings,
        ...(body.provider !== undefined ? { provider: body.provider } : {}),
        ...(body.offline !== undefined ? { offline: body.offline } : {}),
      };
      // новый свой сервер появляется в списке провайдеров
      const custom = body.custom;
      if (custom !== undefined && !settings.providers.some((p) => p.name === custom.name)) {
        settings = {
          ...settings,
          providers: [
            ...settings.providers,
            { name: custom.name, kind: "custom", has_key: false } as Settings["providers"][number],
          ],
        };
      }
      return settings;
    },
    setKey: async (provider: string, key: string, workdir?: string) => {
      calls.setKey.push([provider, key, workdir]);
      settings = {
        ...settings,
        providers: settings.providers.map((p) =>
          p.name === provider ? { ...p, has_key: true } : p,
        ),
      };
      return { ok: true, provider };
    },
    checkProvider: async () => {
      calls.check += 1;
      return {
        ok: true,
        latency_ms: 10,
        models: [],
        tools: "yes",
        context: null,
        error: null,
      } satisfies ProviderCheck;
    },
    addProject: async (workdir: string) => {
      calls.addProject.push(workdir);
      if (opts.addError !== undefined) throw opts.addError;
      return { workdir, name: "сайт", kind: "project" as const };
    },
    createPersonalSession: async () => {
      calls.personal += 1;
      return { id: "p-1", workdir: PERSONAL };
    },
  } as unknown as LunaClient;
  return { client, calls };
}

function fakeBridge(picked: string | null = SHOP) {
  const calls = { pick: 0 };
  const bridge = {
    pickFolder: async () => {
      calls.pick += 1;
      return picked;
    },
    pathForFile: () => "",
    setOpenTask: () => {},
    onOpenTask: () => () => {},
    platform: "darwin",
  } as unknown as LunaBridge;
  return { bridge, calls };
}

async function mount(ui: ReactElement) {
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(ui);
  });
  if (view === undefined) throw new Error("render не выполнился");
  return view;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el);
  });
  await settle();
}

/**
 * Ввод текста. В happy-dom react-dom загружен до регистрации DOM и следит за полями старым
 * путём (как в settings.test.tsx): фокус, change и keyUp.
 */
function type(input: HTMLElement, value: string) {
  act(() => {
    input.focus();
    fireEvent.change(input, { target: { value } });
    fireEvent.keyUp(input, { key: "Unidentified" });
  });
}
const heading = (view: ReturnType<typeof render>) => view.getByRole("heading", { level: 1 });

const SAVE = "Сохранить и продолжить";

/** Первый шаг пройден: ключ введён и сохранён. */
async function saveKey(view: ReturnType<typeof render>) {
  type(view.getByLabelText("Ключ API"), "sk-test-123");
  await click(view.getByRole("button", { name: SAVE }));
}

describe("мастер первого запуска", () => {
  test("три шага: модель → без интернета → папка; нужные методы вызваны", async () => {
    const { client, calls } = fakeClient();
    const { bridge, calls: bridgeCalls } = fakeBridge();
    const done: StartTarget[] = [];
    const view = await mount(
      <Wizard client={client} bridge={bridge} onDone={(target) => done.push(target)} />,
    );
    expect(heading(view).textContent).toBe("Модель");
    // одна кнопка: «Сохранить» и «Далее» слиты
    expect(view.queryByRole("button", { name: "Далее" })).toBeNull();
    expect(view.getByLabelText("Ключ API").getAttribute("placeholder")).toBe("API-ключ");
    await saveKey(view);
    expect(calls.patch[0]).toMatchObject({ provider: "openai" });
    // ключ сохраняется без папки — общий реестр пользователя
    expect(calls.setKey).toEqual([["openai", "sk-test-123", undefined]]);

    expect(heading(view).textContent).toBe("Работать без интернета?");
    await click(view.getByRole("button", { name: /^Нет/ }));
    expect(calls.patch.at(-1)).toEqual({ offline: false });

    expect(heading(view).textContent).toBe("С чего начнём?");
    await click(view.getByRole("button", { name: "Открыть папку" }));
    expect(bridgeCalls.pick).toBe(1);
    expect(calls.addProject).toEqual([SHOP]);
    expect(done).toEqual([{ kind: "project", workdir: SHOP }]);
  });

  test("«Да» на втором шаге включает офлайн", async () => {
    const { client, calls } = fakeClient({ settings: settingsOf({ provider: "ollama" }) });
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={() => {}} />,
    );
    await click(view.getByRole("button", { name: SAVE }));
    await click(view.getByRole("button", { name: /^Да/ }));
    expect(calls.patch.at(-1)).toEqual({ offline: true });
    expect(heading(view).textContent).toBe("С чего начнём?");
  });

  test("«Начать в Личном» создаёт личную сессию и отдаёт её задачу", async () => {
    const { client, calls } = fakeClient({ settings: settingsOf({ provider: "ollama" }) });
    const done: StartTarget[] = [];
    const view = await mount(
      <Wizard
        client={client}
        bridge={fakeBridge().bridge}
        onDone={(target) => done.push(target)}
      />,
    );
    await click(view.getByRole("button", { name: SAVE }));
    await click(view.getByRole("button", { name: /^Нет/ }));
    await click(view.getByRole("button", { name: "Начать в Личном" }));
    expect(calls.personal).toBe(1);
    expect(calls.addProject).toEqual([]);
    expect(done).toEqual([{ kind: "task", id: "p-1", workdir: PERSONAL }]);
  });

  test("отмена выбора папки остаётся на шаге; ошибка сервера видна", async () => {
    const { client } = fakeClient({
      settings: settingsOf({ provider: "ollama" }),
      addError: new ServerError("HTTP 400: not_a_directory"),
    });
    const done: StartTarget[] = [];
    const picked = fakeBridge(null);
    const view = await mount(
      <Wizard client={client} bridge={picked.bridge} onDone={(target) => done.push(target)} />,
    );
    await click(view.getByRole("button", { name: SAVE }));
    await click(view.getByRole("button", { name: /^Нет/ }));
    await click(view.getByRole("button", { name: "Открыть папку" }));
    expect(done).toEqual([]);
    expect(heading(view).textContent).toBe("С чего начнём?");
    expect(view.queryByRole("alert")).toBeNull();

    const bad = fakeBridge(SHOP);
    const view2 = await mount(
      <Wizard client={client} bridge={bad.bridge} onDone={(target) => done.push(target)} />,
    );
    await click(view2.getAllByRole("button", { name: SAVE }).at(-1) as HTMLElement);
    await click(view2.getAllByRole("button", { name: /^Нет/ }).at(-1) as HTMLElement);
    await click(view2.getAllByRole("button", { name: "Открыть папку" }).at(-1) as HTMLElement);
    expect(done).toEqual([]);
    expect(view2.getByRole("alert").textContent).not.toBe("");
  });

  test("мастер не требует ручного подключения PATH", async () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const { client } = fakeClient({ settings: settingsOf({ provider: "ollama" }) });
      const { bridge } = fakeBridge();
      bridge.platform = platform;

      const view = await mount(<Wizard client={client} bridge={bridge} onDone={() => {}} />);
      await click(view.getByRole("button", { name: SAVE }));
      await click(view.getByRole("button", { name: /^Нет/ }));
      expect(view.getByRole("button", { name: "Открыть папку" })).toBeTruthy();
      expect(view.queryByRole("button", { name: /PATH/ })).toBeNull();
      view.unmount();
    }
  });

  test("«Назад» есть на всех шагах, кроме первого; фокус — на заголовке шага", async () => {
    const { client } = fakeClient({ settings: settingsOf({ provider: "ollama" }) });
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={() => {}} />,
    );
    expect(view.queryByRole("button", { name: "Назад" })).toBeNull();
    expect(document.activeElement).toBe(heading(view));
    await click(view.getByRole("button", { name: SAVE }));
    expect(heading(view).textContent).toBe("Работать без интернета?");
    expect(document.activeElement).toBe(heading(view));
    await click(view.getByRole("button", { name: /^Нет/ }));
    expect(heading(view).textContent).toBe("С чего начнём?");
    expect(document.activeElement).toBe(heading(view));
    await click(view.getByRole("button", { name: "Назад" }));
    expect(heading(view).textContent).toBe("Работать без интернета?");
    await click(view.getByRole("button", { name: "Назад" }));
    expect(heading(view).textContent).toBe("Модель");
    expect(document.activeElement).toBe(heading(view));
  });

  test("при переходе в обе стороны прокрутка сбрасывается и объявляется номер шага", async () => {
    const { client } = fakeClient({ settings: settingsOf({ provider: "ollama" }) });
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={() => {}} />,
    );
    const viewport = view.getByRole("main", { name: "Настройка Luna" });
    expect(viewport.tabIndex).toBe(0);
    const steps = view.getByRole("list", { name: "Этапы настройки" });
    const checkStep = (index: number) => {
      expect(viewport.scrollTop).toBe(0);
      expect(view.getByText(`Шаг ${index + 1} из 3`).hidden).toBe(false);
      expect(steps.querySelector('[aria-current="step"]')).toBe(steps.children.item(index));
      expect(document.activeElement).toBe(
        view.getByRole("heading", { description: `Шаг ${index + 1} из 3` }),
      );
    };
    checkStep(0);
    for (const [name, index] of [
      [SAVE, 1],
      [/^Нет/, 2],
      ["Назад", 1],
      ["Назад", 0],
    ] as const) {
      viewport.scrollTop = 140;
      await click(view.getByRole("button", { name }));
      checkStep(index);
    }
  });

  test("мастер оставляет клавиши и колесо полю провайдера", async () => {
    const { client, calls } = fakeClient();
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={() => {}} />,
    );
    const field = view.getByLabelText("Ключ API");
    field.focus();
    for (const key of ["ArrowDown", "Enter", "Escape", "Tab"]) {
      expect(fireEvent.keyDown(field, { key, cancelable: true })).toBe(true);
    }
    expect(fireEvent.wheel(field, { deltaY: 100, cancelable: true })).toBe(true);
    expect(calls.patch).toHaveLength(0);
  });

  test("пока режим сохраняется, вернуться назад нельзя, после ошибки можно", async () => {
    const { client } = fakeClient({ settings: settingsOf({ provider: "ollama" }) });
    let rejectSave: (error: Error) => void = () => {};
    const patch = client.patchSettings.bind(client);
    client.patchSettings = (body) =>
      body.offline === undefined
        ? patch(body)
        : new Promise<Settings>((_, reject) => {
            rejectSave = reject;
          });
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={() => {}} />,
    );
    await click(view.getByRole("button", { name: SAVE }));
    await click(view.getByRole("button", { name: /^Да/ }));
    const back = view.getByRole("button", { name: "Назад" });
    expect(back.hasAttribute("disabled")).toBe(true);
    await act(async () => rejectSave(new Error("Нет связи")));
    expect(view.getByRole("alert")).toBeTruthy();
    expect(back.hasAttribute("disabled")).toBe(false);
    await click(back);
    expect(heading(view).textContent).toBe("Модель");
  });

  test("Esc не закрывает мастер", async () => {
    const { client } = fakeClient({ settings: settingsOf({ provider: "ollama" }) });
    const done: StartTarget[] = [];
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={(t) => done.push(t)} />,
    );
    await act(async () => void fireEvent.keyDown(document, { key: "Escape" }));
    expect(heading(view).textContent).toBe("Модель");
    expect(done).toEqual([]);
  });

  test("«Проверить подключение» — только по щелчку", async () => {
    const { client, calls } = fakeClient();
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={() => {}} />,
    );
    expect(calls.check).toBe(0);
    await click(view.getByRole("button", { name: "Проверить подключение" }));
    expect(calls.check).toBe(1);
  });

  test("облако без ключа: «Сохранить и продолжить» остаётся на шаге и просит ключ", async () => {
    const { client, calls } = fakeClient();
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={() => {}} />,
    );
    await click(view.getByRole("button", { name: SAVE }));
    expect(calls.patch).toHaveLength(1);
    expect(heading(view).textContent).toBe("Модель");
    expect(view.getByText(/сохраните ключ API/)).toBeTruthy();
  });

  test("свой сервер без ключа: «Сохранить и продолжить» ведёт на следующий шаг", async () => {
    const { client, calls } = fakeClient();
    const view = await mount(
      <Wizard client={client} bridge={fakeBridge().bridge} onDone={() => {}} />,
    );
    fireEvent.change(view.getByLabelText("Провайдер"), { target: { value: "\u0000new" } });
    await settle();
    type(view.getByLabelText("Название"), "work");
    type(view.getByLabelText("Адрес"), "http://10.0.0.5:8000/v1");
    expect(view.getByLabelText("Ключ API").getAttribute("placeholder")).toBe(
      "Ключ, если сервер его требует",
    );
    await click(view.getByRole("button", { name: SAVE }));
    expect(calls.patch[0]).toMatchObject({ provider: "work", custom: { name: "work" } });
    expect(calls.setKey).toEqual([]);
    expect(heading(view).textContent).toBe("Работать без интернета?");
  });
});

describe("первый запуск в приложении", () => {
  withLunaMock();
  afterEach(() => window.localStorage.removeItem("luna.wizard.pending"));

  const sync: Scheduler = {
    schedule(fn) {
      fn();
      return () => {};
    },
  };

  const appBridge = () => {
    const state: ServerState = { kind: "ready", url: "http://127.0.0.1:1" };
    return {
      server: async () => ({ url: "http://127.0.0.1:1", token: "t", version: "1" }),
      onServerState: (cb: (s: ServerState) => void) => {
        cb(state);
        return () => {};
      },
      retryServer: async () => {},
      replaceServer: async () => {},
      pickFolder: async () => null,
      pathForFile: () => "",
      setOpenTask: () => {},
      onOpenTask: () => () => {},
      platform: "darwin",
    } as unknown as LunaBridge;
  };

  /** Клиент с «Мастерской»; настройки отдаёт `getSettings`. */
  const appClient = (getSettings: () => Promise<Settings>) =>
    ({
      close: async () => {},
      getSettings,
      listProjects: async () => [],
      stream: async function* (signal?: AbortSignal): AsyncGenerator<StreamEvent> {
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    }) as unknown as LunaClient;

  const projectsNav = (view: ReturnType<typeof render>) =>
    view.queryByRole("navigation", { name: "Проекты" });

  test("сфера ждёт успешного последнего шага даже после сохранения модели и переоткрытия", async () => {
    const decisions: boolean[] = [];
    const bridge = appBridge();
    bridge.orbCommand = (command) => {
      if (command.type === "firstRun") decisions.push(command.wizard);
    };
    Object.defineProperty(window, "luna", { value: bridge, configurable: true });
    const { client } = fakeClient();
    const combined = { ...appClient(() => client.getSettings()), ...client } as LunaClient;
    const launch = () => mount(<App makeClient={() => combined} />);
    const first = await launch();
    await saveKey(first);
    expect(decisions).toEqual([true]);
    first.unmount();
    const next = await launch();
    expect(heading(next).textContent).toBe("Модель");
    await click(next.getByRole("button", { name: SAVE }));
    await click(next.getByRole("button", { name: /^Нет/ }));
    await click(next.getByRole("button", { name: "Открыть папку" }));
    expect(decisions).toEqual([true, true]);
    bridge.pickFolder = async () => SHOP;
    await click(next.getByRole("button", { name: "Открыть папку" }));
    expect(decisions).toEqual([true, true, false]);
    expect(projectsNav(next)).not.toBeNull();
    next.unmount();
    const again = await launch();
    expect(projectsNav(again)).not.toBeNull();
    expect(decisions).toEqual([true, true, false, false]);
  });

  test("мастер открывается вместо «Мастерской», когда модель не настроена", async () => {
    const { client } = fakeClient();
    const view = await mount(
      <App
        bridge={appBridge()}
        makeClient={() => ({ ...client, close: async () => {} }) as LunaClient}
      />,
    );
    expect(heading(view).textContent).toBe("Модель");
    expect(projectsNav(view)).toBeNull();
  });

  test("настройки не прочитались — «Мастерская», без мастера и заставки", async () => {
    const client = appClient(async () => {
      throw new ServerError("HTTP 500: boom");
    });
    const view = await mount(<App bridge={appBridge()} makeClient={() => client} />);
    expect(projectsNav(view)).not.toBeNull();
    expect(view.queryByText("Подключаюсь к Luna…")).toBeNull();
    expect(view.queryByRole("heading", { level: 1 })).toBeNull();
  });

  test("пользователь CLI (ключ есть) и ollama без ключа — сразу «Мастерская»", async () => {
    const keyed = settingsOf({ providers: [{ name: "openai", kind: "preset", has_key: true }] });
    for (const settings of [keyed, settingsOf({ provider: "ollama" })]) {
      const client = appClient(async () => settings);
      const view = await mount(<App bridge={appBridge()} makeClient={() => client} />);
      expect(projectsNav(view)).not.toBeNull();
      expect(view.queryByRole("heading", { level: 1 })).toBeNull();
      view.unmount();
    }
  });

  test("первое чтение упало: поздний успех с ненастроенной моделью не вызывает мастер", async () => {
    let fail = true;
    const client = appClient(async () => {
      if (fail) throw new ServerError("HTTP 500: boom");
      return settingsOf();
    });
    const view = await mount(<App bridge={appBridge()} makeClient={() => client} />);
    expect(projectsNav(view)).not.toBeNull();
    fail = false;
    await act(async () => {
      settingsChanged();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(projectsNav(view)).not.toBeNull();
    expect(view.queryByRole("heading", { level: 1 })).toBeNull();
  });

  test("«Мастерская» открывает задачу, с которой начали в мастере", async () => {
    const client = {
      listProjects: async () => [],
      stream: async function* (signal?: AbortSignal): AsyncGenerator<StreamEvent> {
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      markSeen: async () => {},
      state: async () => ({}),
    } as unknown as LunaClient;
    const start: StartTarget = { kind: "task", id: "p-1", workdir: PERSONAL };
    const view = await mount(
      <Workshop client={client} bridge={fakeBridge().bridge} scheduler={sync} start={start} />,
    );
    const main = view.container.querySelector(".workshop-main");
    expect(main?.getAttribute("data-session")).toBe("p-1");
    expect(main?.getAttribute("data-workdir")).toBe(PERSONAL);
  });
});
