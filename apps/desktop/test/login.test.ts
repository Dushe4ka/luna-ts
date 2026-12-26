import { afterEach, beforeEach, expect, test } from "bun:test";
import type { App, LoginItemSettings, LoginItemSettingsOptions, Settings } from "electron";
import { loginController } from "../src/main/login.ts";

const flag = "--luna-background";
const profileKeys = ["LUNA_DESKTOP_DATA_DIR", "ELECTRON_RENDERER_URL"];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of profileKeys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fakeApp(packaged = true) {
  const reads: (LoginItemSettingsOptions | undefined)[] = [];
  const writes: Settings[] = [];
  const state: LoginItemSettings = {
    openAtLogin: false,
    wasOpenedAtLogin: false,
    status: "not-registered",
    executableWillLaunchAtLogin: false,
    launchItems: [],
  };
  const app = {
    isPackaged: packaged,
    getLoginItemSettings(options?: LoginItemSettingsOptions) {
      reads.push(options);
      return { ...state };
    },
    setLoginItemSettings(options: Settings) {
      writes.push(options);
      state.openAtLogin = options.openAtLogin === true;
      state.executableWillLaunchAtLogin = state.openAtLogin && options.enabled !== false;
      state.status = state.openAtLogin ? "enabled" : "not-registered";
    },
  } as App;
  return { app, state, reads, writes };
}

test("Windows регистрирует только фоновый флаг и проверяет ту же запись при чтении", () => {
  const { app, reads, writes } = fakeApp();
  const login = loginController(app, "win32", ["Luna.exe", "--other"]);
  expect(login.read()).toEqual({ autoStart: false, supported: true });
  expect(login.hidden()).toBe(false);
  expect(writes).toEqual([]);
  login.set(true);
  expect(login.read().autoStart).toBe(true);
  login.set(true);
  login.set(false);
  expect(login.read().autoStart).toBe(false);
  expect(writes).toEqual([
    { openAtLogin: true, args: [flag], enabled: true },
    { openAtLogin: false, args: [flag], enabled: false },
  ]);
  for (const options of reads) expect(options).toEqual({ args: [flag] });
});

test("Windows отличает запуск с флагом от обычного запуска при включённом автозапуске", () => {
  const { app, state, writes } = fakeApp();
  state.openAtLogin = state.executableWillLaunchAtLogin = true;
  expect(loginController(app, "win32", ["Luna.exe", flag]).hidden()).toBe(true);
  expect(loginController(app, "win32", ["Luna.exe", `${flag}=false`]).hidden()).toBe(false);
  expect(writes).toEqual([]);
});

test("Windows учитывает запрет пользователя даже при другой активной записи этого exe", () => {
  const { app, state, writes } = fakeApp();
  const login = loginController(app, "win32", []);
  state.openAtLogin = true;
  expect(login.read()).toEqual({ autoStart: false, supported: true });
  state.executableWillLaunchAtLogin = true;
  state.launchItems = [
    { name: "other", path: "Luna.exe", scope: "machine", args: [], enabled: true },
    { name: "dev.luna.desktop", path: "Luna.exe", scope: "user", args: [flag], enabled: false },
  ];
  expect(login.read().autoStart).toBe(false);
  state.launchItems = state.launchItems.map((entry) => ({ ...entry, enabled: true }));
  expect(login.read().autoStart).toBe(true);
  state.openAtLogin = false;
  expect(login.read().autoStart).toBe(false);
  expect(writes).toEqual([]);
});

test("macOS использует wasOpenedAtLogin и не передаёт параметры Windows", () => {
  const { app, state, reads, writes } = fakeApp();
  const login = loginController(app, "darwin", [flag]);
  login.set(true);
  expect(login.read()).toEqual({ autoStart: true, supported: true });
  expect(login.hidden()).toBe(false);
  state.wasOpenedAtLogin = true;
  expect(loginController(app, "darwin", []).hidden()).toBe(true);
  login.set(false);
  expect(login.read().autoStart).toBe(false);
  expect(writes).toEqual([{ openAtLogin: true }, { openAtLogin: false }]);
  expect(reads.every((options) => options === undefined)).toBe(true);
});

test("macOS не считает запрос одобрения успешной регистрацией", () => {
  const { app, state } = fakeApp();
  let attempts = 0;
  app.setLoginItemSettings = () => {
    attempts++;
    state.status = "requires-approval";
  };
  const login = loginController(app, "darwin", []);
  expect(() => login.set(true)).toThrow();
  expect(login.read().autoStart).toBe(false);
  expect(() => login.set(true)).toThrow();
  expect(attempts).toBe(1);
  state.status = "not-found";
  expect(login.read().supported).toBe(false);
});

function expectUnavailable(app: App, platform: NodeJS.Platform, args = [flag]) {
  const login = loginController(app, platform, args);
  expect(login.read()).toEqual({ autoStart: false, supported: false });
  expect(login.hidden()).toBe(false);
  expect(() => login.set(true)).toThrow();
  expect(() => login.set(false)).toThrow();
}

test("неподдерживаемая ОС, dev и тестовый профиль не обращаются к настройкам входа", () => {
  for (const platform of ["win32", "darwin"] as const) {
    const dev = fakeApp(false);
    expectUnavailable(dev.app, platform);
    expect(dev.reads).toEqual([]);
    expect(dev.writes).toEqual([]);
    const { app, reads, writes } = fakeApp();
    expectUnavailable(app, "linux");
    expectUnavailable(app, platform, ["--user-data-dir=test", flag]);
    expectUnavailable(app, platform, ["--user-data-dir", "test", flag]);
    for (const key of profileKeys) {
      process.env[key] = "test";
      expectUnavailable(app, platform);
      delete process.env[key];
    }
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  }
});

test("нет прав на чтение — настройка и фоновый запуск недоступны", () => {
  const { app, writes } = fakeApp();
  app.getLoginItemSettings = () => {
    throw new Error("denied");
  };
  expectUnavailable(app, "win32");
  expectUnavailable(app, "darwin");
  expect(writes).toEqual([]);
});

test("ошибка записи и молчаливый отказ ОС не меняют показанное состояние", () => {
  const { app, state } = fakeApp();
  const login = loginController(app, "win32", []);
  app.setLoginItemSettings = () => {
    throw new Error("denied");
  };
  expect(() => login.set(true)).toThrow();
  expect(login.read().autoStart).toBe(false);
  app.setLoginItemSettings = () => {};
  expect(() => login.set(true)).toThrow();
  state.openAtLogin = state.executableWillLaunchAtLogin = true;
  expect(() => login.set(false)).toThrow();
  expect(login.read().autoStart).toBe(true);
});

test("сбой контрольного чтения при отключении не считается успехом", () => {
  const { app, state } = fakeApp();
  state.openAtLogin = state.executableWillLaunchAtLogin = true;
  app.setLoginItemSettings = () => {
    app.getLoginItemSettings = () => {
      throw new Error("denied");
    };
  };
  expect(() => loginController(app, "win32", []).set(false)).toThrow();
});

test("Windows не сообщает об успехе, если запись добавлена, но запуск остался отключён", () => {
  const { app, state } = fakeApp();
  app.setLoginItemSettings = () => {
    state.openAtLogin = true;
  };
  const login = loginController(app, "win32", []);
  expect(() => login.set(true)).toThrow();
  expect(login.read()).toEqual({ autoStart: false, supported: true });
});
