/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type LunaClient, ServerError } from "@luna/client";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { Wizard } from "../../src/renderer/src/views/Wizard.tsx";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();
for (const theme of ["light", "dark"])
  test(`мастер · планировщик без проверки провайдера · ${theme}`, async () => {
    const calls: string[] = [];
    const client = {
      getSettings: async () => ({
        provider: "office",
        model: null,
        providers: [
          { name: "office", kind: "custom", base_url: "https://office.test/v1", has_key: true },
        ],
        offline: true,
      }),
      providerModels: async () => {
        calls.push("discovery");
        return [];
      },
      createPersonalSession: async () => {
        calls.push("session");
        return { id: "s", workdir: "/fixture" };
      },
      planner: async () => {
        calls.push("planner");
        return { tasks: [], history: [] };
      },
      channels: async () => ({ state: "closed", projects: [] }),
    } as unknown as LunaClient;
    const view = render(
      <div data-theme={theme}>
        <Wizard
          client={client}
          bridge={{ platform: "darwin" } as LunaBridge}
          onDone={() => calls.push("chat")}
        />
      </div>,
    );
    const label = "Открыть планировщик без модели";
    const button = await view.findByRole("button", { name: label });
    if (theme === "light") {
      // Дождаться отложенного поиска моделей ProviderForm.
      await act(async () => {
        await Bun.sleep(550);
      });
      expect(calls).toEqual([]);
    }
    fireEvent.click(button);
    await view.findByRole("region", { name: "Планировщик" });
    await waitFor(() => {
      expect(document.activeElement === view.getByRole("searchbox")).toBe(true);
      expect(calls).toEqual(["session", "planner"]);
    });
    fireEvent.click(view.getByRole("button", { name: "К чату" }));
    expect(document.activeElement === view.getByRole("button", { name: label })).toBe(true);
    fireEvent.click(view.getByRole("button", { name: label }));
    await view.findByRole("region", { name: "Планировщик" });
    await waitFor(() => expect(calls).toEqual(["session", "planner", "planner"]));
  });

test("отключение и сбой создания сессии оставляют доступный повтор без вывода деталей", async () => {
  const client = {
    getSettings: async () => ({ provider: "openai", model: null, providers: [], offline: false }),
    createPersonalSession: async () => {
      throw Error("private-response");
    },
  } as unknown as LunaClient;
  const bridge = { platform: "darwin" } as LunaBridge;
  const label = "Открыть планировщик без модели";
  const onDone = () => {
    throw Error("chat");
  };
  const view = render(<Wizard client={null} bridge={bridge} onDone={onDone} />);
  expect(view.getByRole("button", { name: label }).hasAttribute("disabled")).toBe(true);
  view.rerender(<Wizard client={client} bridge={bridge} onDone={onDone} />);
  fireEvent.click(view.getByRole("button", { name: label }));
  expect((await view.findByRole("alert")).textContent).toContain("Не удалось открыть планировщик");
  expect(view.container.textContent).not.toContain("private-response");
  expect(view.getByRole("button", { name: label }).hasAttribute("disabled")).toBe(false);
});

test("перезапуск мастера возвращает сессию планировщика только своей личной папки", async () => {
  let dir = "/first";
  const created: string[] = [];
  const checked: string[] = [];
  let status = 200;
  const client = {
    getSettings: async () => ({
      provider: "openai",
      model: null,
      providers: [],
      offline: true,
      personal_dir: dir,
    }),
    createPersonalSession: async () => {
      created.push(dir);
      return { id: `planner-${created.length}`, workdir: dir };
    },
    sessionSchedules: async (id: string) => {
      checked.push(id);
      if (status !== 200) throw new ServerError("private-response", { status });
      return [];
    },
    automations: (sessionId: string) => ({
      sessionId,
      snapshot: async () => ({
        seq: 1,
        items:
          sessionId === "planner-1"
            ? [
                {
                  sessionId,
                  automationId: "a",
                  title: "Первая сводка",
                  draftId: "draft",
                  state: "draft",
                },
              ]
            : [],
      }),
      // EOF сбрасывает список до повторного подключения.
      async *events(_seq: number, signal: AbortSignal) {
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    }),
    planner: async () => ({ tasks: [], history: [] }),
    channels: async () => ({ state: "closed", projects: [] }),
  } as unknown as LunaClient;
  const open = async () => {
    const view = render(
      <Wizard client={client} bridge={{ platform: "darwin" } as LunaBridge} onDone={() => {}} />,
    );
    fireEvent.click(await view.findByRole("button", { name: "Открыть планировщик без модели" }));
    if (status === 503) await view.findByRole("alert");
    else {
      await view.findByRole("button", { name: "Новый сценарий" });
      if (dir === "/first" && status !== 404) await view.findByText(/Первая сводка/);
      else expect(view.queryByText(/Первая сводка/)).toBeNull();
    }
    view.unmount();
  };
  await open();
  dir = "/other";
  await open();
  dir = "/first";
  status = 503;
  await open();
  status = 200;
  await open();
  expect(created).toEqual(["/first", "/other"]);
  status = 404;
  await open();
  expect(created).toEqual(["/first", "/other", "/first"]);
  expect(checked).toEqual(["planner-1", "planner-1", "planner-1"]);
});

test("смена личной папки при создании не сохраняет ID под прежним путём", async () => {
  const oldDir = "/before-change";
  const newDir = "/after-change";
  let dir = oldDir;
  const requests: (string | undefined)[] = [];
  const client = {
    getSettings: async () => ({
      provider: "openai",
      model: null,
      providers: [],
      offline: true,
      personal_dir: dir,
    }),
    createPersonalSession: async ({
      expectedPersonalDir,
    }: {
      expectedPersonalDir?: string;
    } = {}) => {
      requests.push(expectedPersonalDir);
      dir = newDir;
      if (expectedPersonalDir && expectedPersonalDir !== dir)
        throw new ServerError("private-response", { status: 409, code: "personal_dir_changed" });
      return { id: "new-session", workdir: dir };
    },
    planner: async () => ({ tasks: [], history: [] }),
    channels: async () => ({ state: "closed", projects: [] }),
  } as unknown as LunaClient;
  const view = render(
    <Wizard client={client} bridge={{ platform: "darwin" } as LunaBridge} onDone={() => {}} />,
  );
  const open = await view.findByRole("button", { name: "Открыть планировщик без модели" });
  await act(async () => {
    fireEvent.click(open);
  });
  expect(requests).toEqual([oldDir]);
  expect(window.localStorage.getItem(`luna.planner.session:${oldDir}`)).toBeNull();
  expect(view.queryByRole("region", { name: "Планировщик" })).toBeNull();
  expect(view.getByRole("alert").textContent).toContain("Личная папка изменилась");
  expect(view.getByRole("alert").textContent).not.toContain("private-response");
  fireEvent.click(open);
  await view.findByRole("region", { name: "Планировщик" });
  expect(requests).toEqual([oldDir, newDir]);
  expect(window.localStorage.getItem(`luna.planner.session:${oldDir}`)).toBeNull();
  expect(window.localStorage.getItem(`luna.planner.session:${newDir}`)).toBe("new-session");
});

for (const saved of [true, false])
  test(`смена папки до открытия планировщика · ${saved ? "сохранённый ID" : "ответ о создании"}`, async () => {
    const oldDir = saved ? "/restore-old" : "/create-old";
    const newDir = saved ? "/restore-new" : "/create-new";
    const oldKey = `luna.planner.session:${oldDir}`;
    const newKey = `luna.planner.session:${newDir}`;
    if (saved) window.localStorage.setItem(oldKey, "old-id");
    window.localStorage.setItem(newKey, "new-id");
    let dir = oldDir;
    const calls: string[] = [];
    const client = {
      getSettings: async () => ({
        provider: "openai",
        model: null,
        providers: [],
        offline: true,
        personal_dir: dir,
      }),
      sessionSchedules: async (id: string) => {
        calls.push(`schedules:${id}`);
        dir = newDir;
        return [];
      },
      createPersonalSession: async () => {
        calls.push("create");
        // Сервер уже проверил папку, но до получения ответа её сменили в другом окне.
        dir = newDir;
        return { id: "old-id", workdir: oldDir };
      },
      planner: async () => {
        calls.push("planner");
        return { tasks: [], history: [] };
      },
      channels: async () => ({ state: "closed", projects: [] }),
    } as unknown as LunaClient;
    const view = render(
      <Wizard client={client} bridge={{ platform: "darwin" } as LunaBridge} onDone={() => {}} />,
    );
    try {
      const open = await view.findByRole("button", { name: "Открыть планировщик без модели" });
      await act(async () => {
        fireEvent.click(open);
      });
      const first = saved ? "schedules:old-id" : "create";
      expect(calls).toEqual([first]);
      expect(view.queryByRole("region", { name: "Планировщик" })).toBeNull();
      expect(view.getByRole("alert").textContent).toContain("Личная папка изменилась");
      expect(window.localStorage.getItem(oldKey)).toBe("old-id");
      expect(window.localStorage.getItem(newKey)).toBe("new-id");
      fireEvent.click(open);
      await view.findByRole("region", { name: "Планировщик" });
      await waitFor(() => expect(calls).toEqual([first, "schedules:new-id", "planner"]));
    } finally {
      window.localStorage.removeItem(oldKey);
      window.localStorage.removeItem(newKey);
    }
  });
