/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import { backgroundBridge } from "../../src/preload/background.ts";
import { DEFAULT_APPEARANCE } from "../../src/renderer/src/state/appearance.ts";
import { Settings } from "../../src/renderer/src/views/Settings.tsx";
import {
  type BackgroundSettings,
  isBackgroundPatch,
  type LunaBridge,
  type Platform,
} from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

const defaults: BackgroundSettings = {
  background: true,
  keepServer: true,
  autoStart: false,
  supported: true,
};

test("preload пропускает только одно булево поле и только по действию человека", async () => {
  let active = false;
  const invoke = mock(async (_channel: string, ..._args: unknown[]) => defaults);
  const bridge = backgroundBridge({ invoke }, () => active);
  expect(await bridge.backgroundGet()).toEqual(defaults);
  await expect(bridge.backgroundSet({ autoStart: true })).rejects.toThrow();
  active = true;
  for (const invalid of [
    null,
    undefined,
    false,
    [],
    {},
    { supported: true },
    { background: 0 },
    { autoStart: "true" },
    { background: false, autoStart: true },
    { background: true, extra: null },
    { autoStart: false, [Symbol()]: 1 },
    Object.create({ background: true }),
    Object.defineProperty({}, "background", { get: () => true, enumerable: true }),
  ]) {
    expect(isBackgroundPatch(invalid)).toBe(false);
    await expect(Reflect.apply(bridge.backgroundSet, bridge, [invalid])).rejects.toThrow();
  }
  await expect(Reflect.apply(bridge.backgroundGet, bridge, [undefined])).rejects.toThrow();
  await expect(Reflect.apply(bridge.backgroundSet, bridge, [])).rejects.toThrow();
  await expect(
    Reflect.apply(bridge.backgroundSet, bridge, [{ background: true }, {}]),
  ).rejects.toThrow();
  expect(invoke.mock.calls).toEqual([["luna:background-get"]]);
});

function mount(
  invoke: (channel: string, ...args: unknown[]) => Promise<BackgroundSettings>,
  platform: Platform = "win32",
) {
  const bridge = backgroundBridge({ invoke }, () => true);
  const setAppearance = mock(() => {});
  const view = render(
    <Settings
      client={null}
      bridge={{ ...bridge, platform } as LunaBridge}
      section="appearance"
      onSection={() => {}}
      onClose={() => {}}
      theme={{ mode: "system", setMode: () => {} }}
      appearance={{ appearance: { ...DEFAULT_APPEARANCE, background: false }, setAppearance }}
      task={null}
    />,
  );
  const toggle = (name: RegExp) => view.getByRole("switch", { name }) as HTMLInputElement;
  const background = () => toggle(/^Работать в фоновом режиме/);
  const login = () => toggle(/^Запускать при входе в систему/);
  return { view, background, login, setAppearance };
}

test("настройки окна читаются без сервера и не меняют фон «Созвездия» или соседнее поле", async () => {
  let status = defaults;
  const invoke = mock(async (_channel: string, patch?: unknown) => {
    if (isBackgroundPatch(patch)) status = { ...status, ...patch };
    return status;
  });
  const { view, background, login, setAppearance } = mount(invoke);
  await act(async () => {});
  expect(background().checked).toBe(true);
  expect(login().checked).toBe(false);
  expect(view.getByText(/При активном расписании.*в трее.*меню значка/)).toBeTruthy();
  expect(view.getByText(/Даже без этого режима.*текущих задач/)).toBeTruthy();
  expect(view.queryByText(/Cmd\+Q/)).toBeNull();
  expect(view.getByText(/без открытия окна/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(background());
  });
  expect(background().checked).toBe(false);
  await act(async () => {
    fireEvent.click(login());
  });
  expect(login().checked).toBe(true);
  expect(background().checked).toBe(false);
  await act(async () => {
    fireEvent.click(login());
  });
  expect(login().checked).toBe(false);
  expect(setAppearance).not.toHaveBeenCalled();
  expect(invoke.mock.calls).toEqual([
    ["luna:background-get"],
    ["luna:background-set", { background: false }],
    ["luna:background-set", { autoStart: true }],
    ["luna:background-set", { autoStart: false }],
  ]);
});

test("на Mac подсказка объясняет выход через Cmd+Q и завершение текущих задач", async () => {
  const { view } = mount(async () => ({ ...defaults, background: false }), "darwin");
  await act(async () => {});
  expect(
    view.getByText(/остаётся в Dock.*Cmd\+Q.*Даже без этого режима.*текущих задач/),
  ).toBeTruthy();
  expect(view.queryByText(/в трее/)).toBeNull();
});

test("в Linux не показываем неподдерживаемые параметры закрытия окна", () => {
  const invoke = mock(async () => defaults);
  const { view } = mount(invoke, "linux");
  expect(view.queryByText("Работать в фоновом режиме")).toBeNull();
  expect(view.queryByText("Запускать при входе в систему")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

test("без поддержки автозапуска работа в фоне остаётся доступной", async () => {
  const invoke = mock(async () => ({ ...defaults, supported: false }));
  const { view, background, login } = mount(invoke, "win32");
  await act(async () => {});
  expect(view.getByText(/Автозапуск недоступен/)).toBeTruthy();
  expect(login().disabled).toBe(true);
  expect(background().disabled).toBe(false);
  login().click();
  expect(invoke).toHaveBeenCalledTimes(1);
});

test("на время чтения и сохранения переключатели заблокированы, отказ не изменяет выбор", async () => {
  const read = Promise.withResolvers<BackgroundSettings>();
  const save = Promise.withResolvers<BackgroundSettings>();
  const { view, background, login } = mount((channel) =>
    channel === "luna:background-get" ? read.promise : save.promise,
  );
  expect(background().disabled).toBe(true);
  expect(login().disabled).toBe(true);
  await act(async () => read.resolve({ ...defaults, background: false }));
  expect(background().checked).toBe(false);
  fireEvent.click(login());
  expect(background().disabled).toBe(true);
  expect(login().disabled).toBe(true);
  await act(async () => save.reject(new Error("denied")));
  expect(view.getByRole("alert").textContent).toContain("Не удалось сохранить");
  expect(login().checked).toBe(false);
  expect(login().disabled).toBe(false);
  expect(background().checked).toBe(false);
});

test("после ошибки чтения можно повторить, при сохранении берутся оба значения из main", async () => {
  const invoke = mock(async () => defaults);
  invoke
    .mockRejectedValueOnce(new Error("read"))
    .mockResolvedValueOnce(defaults)
    .mockResolvedValueOnce({
      background: false,
      keepServer: false,
      autoStart: true,
      supported: true,
    });
  const { view, background, login } = mount(invoke);
  await act(async () => {});
  expect(background().disabled).toBe(true);
  expect(login().disabled).toBe(true);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Повторить" }));
  });
  expect(view.queryByRole("alert")).toBeNull();
  await act(async () => {
    fireEvent.click(login());
  });
  expect(background().checked).toBe(false);
  expect(login().checked).toBe(true);
});

test("независимый сервер выключается отдельно от фона и автозапуска", async () => {
  const invoke = mock(async (_channel: string, patch?: unknown) =>
    isBackgroundPatch(patch) ? { ...defaults, ...patch } : defaults,
  );
  const { view, background, login } = mount(invoke, "darwin");
  await act(async () => {});
  const server = view.getByRole("switch", {
    name: /Оставлять сервер после выхода/,
  }) as HTMLInputElement;
  expect(server.checked).toBe(true);
  await act(async () => fireEvent.click(server));
  expect(invoke.mock.calls[1]).toEqual(["luna:background-set", { keepServer: false }]);
  expect(server.checked).toBe(false);
  expect(background().checked).toBe(true);
  expect(login().checked).toBe(false);
});
