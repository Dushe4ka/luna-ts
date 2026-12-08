import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CloseDeps,
  DEFAULT_WINDOW,
  type DisplayArea,
  decideClose,
  handleClose,
  loadWindowState,
  quitServer,
  readJson,
  saveWindowState,
  serverBusy,
  TRAY_HINT,
  trayBitmap,
  validBounds,
  writeJson,
} from "../src/main/lifecycle.ts";
import { ServerSupervisor, type SpawnFn, type Timers } from "../src/main/server.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "desktop-lifecycle-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("decideClose", () => {
  test.each([
    ["darwin", 0, "hide-to-dock"],
    ["darwin", 3, "hide-to-dock"],
    ["win32", 1, "hide-to-tray"],
    ["win32", 0, "quit"],
    ["linux", 2, "hide-to-tray"],
    ["linux", 0, "quit"],
  ] as const)("%s, задач %d → %s", (platform, running, expected) => {
    expect(decideClose(platform, running)).toBe(expected);
  });
});

/** Зависимости закрытия с журналом вызовов. */
function closeDeps(over: Partial<CloseDeps> = {}): { deps: CloseDeps; log: string[] } {
  const log: string[] = [];
  let shown = false;
  const deps: CloseDeps = {
    platform: "win32",
    running: () => 1,
    quitting: () => false,
    preventDefault: () => log.push("prevent"),
    hide: () => log.push("hide"),
    toTray: () => log.push("tray"),
    hintShown: () => shown,
    markHintShown: () => {
      shown = true;
      log.push("mark");
    },
    showHint: (text) => log.push(`hint:${text}`),
    ...over,
  };
  return { deps, log };
}

describe("handleClose", () => {
  test("Windows с задачами: в трей, подсказка только один раз", () => {
    const { deps, log } = closeDeps();
    expect(handleClose(deps)).toBe("hide-to-tray");
    expect(handleClose(deps)).toBe("hide-to-tray");
    expect(log).toEqual([
      "prevent",
      "hide",
      "tray",
      `hint:${TRAY_HINT}`,
      "mark",
      "prevent",
      "hide",
      "tray",
    ]);
    expect(TRAY_HINT).toBe("Luna продолжает работать в трее");
  });

  test("macOS: окно прячется, приложение остаётся в доке", () => {
    const { deps, log } = closeDeps({ platform: "darwin", running: () => 0 });
    expect(handleClose(deps)).toBe("hide-to-dock");
    expect(log).toEqual(["prevent", "hide"]);
  });

  test("Windows без задач и выход: окно закрывается как обычно", () => {
    const idle = closeDeps({ running: () => 0 });
    expect(handleClose(idle.deps)).toBe("quit");
    expect(idle.log).toEqual([]);
    const quitting = closeDeps({ platform: "darwin", quitting: () => true });
    expect(handleClose(quitting.deps)).toBe("quit");
    expect(quitting.log).toEqual([]);
  });
});

const screen: DisplayArea[] = [{ workArea: { x: 0, y: 25, width: 1440, height: 875 } }];

describe("размер и положение окна", () => {
  test("validBounds: видимое окно — да; за экраном, крошечное, кривое — нет", () => {
    expect(validBounds({ x: 100, y: 100, width: 1000, height: 700 }, screen)).toBe(true);
    expect(validBounds({ x: 5000, y: 100, width: 1000, height: 700 }, screen)).toBe(false);
    expect(validBounds({ x: 100, y: -600, width: 1000, height: 700 }, screen)).toBe(false);
    expect(validBounds({ x: 100, y: 100, width: 100, height: 700 }, screen)).toBe(false);
    expect(validBounds({ x: Number.NaN, y: 100, width: 1000, height: 700 }, screen)).toBe(false);
    expect(validBounds({ x: 100, y: 100, width: 1000, height: 700 }, [])).toBe(false);
    // второй монитор слева
    const two = [...screen, { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } }];
    expect(validBounds({ x: -1800, y: 50, width: 1000, height: 700 }, two)).toBe(true);
  });

  test("сохранение и чтение; нет файла, мусор, другой экран — размер по умолчанию", () => {
    const file = join(tmp, "window-state.json");
    expect(loadWindowState(file, screen)).toEqual(DEFAULT_WINDOW);
    expect(DEFAULT_WINDOW).toEqual({ width: 1100, height: 760, maximized: false });

    saveWindowState(file, { x: 10, y: 40, width: 900, height: 600, maximized: true });
    expect(loadWindowState(file, screen)).toEqual({
      x: 10,
      y: 40,
      width: 900,
      height: 600,
      maximized: true,
    });

    writeFileSync(file, "{не json");
    expect(loadWindowState(file, screen)).toEqual(DEFAULT_WINDOW);
    writeFileSync(file, JSON.stringify({ x: "1", y: 2, width: 900, height: 600 }));
    expect(loadWindowState(file, screen)).toEqual(DEFAULT_WINDOW);

    // монитор отключили: окно было на нём — по умолчанию, но развёрнутость сохраняется
    saveWindowState(file, { x: 3000, y: 40, width: 900, height: 600, maximized: true });
    expect(loadWindowState(file, screen)).toEqual({ ...DEFAULT_WINDOW, maximized: true });
  });

  test("readJson/writeJson: ошибки не бросаются, лишние поля файла сохраняются", () => {
    const file = join(tmp, "nested", "state.json");
    expect(readJson(file)).toEqual({});
    writeJson(file, { a: 1 });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
    // каталог вместо файла — запись молча не удалась
    expect(() => writeJson(tmp, { a: 2 })).not.toThrow();
    expect(existsSync(join(tmp, "nested"))).toBe(true);
  });
});

/** Таймеры без тиканья; `setTimeout` можно «пробудить» вручную. */
function manualTimers(): Timers & { fire(): void } {
  const pending: Array<() => void> = [];
  return {
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (cb) => {
      pending.push(cb);
      return pending.length;
    },
    clearTimeout: () => {},
    fire() {
      for (const cb of pending.splice(0)) cb();
    },
  };
}

/** Надзор, чей `luna server ensure` сразу отвечает «свой» (`started`) или «чужой» сервер. */
async function supervisor(started: boolean): Promise<{ sup: ServerSupervisor; calls: string[][] }> {
  const calls: string[][] = [];
  const reply = `{"ok":true,"url":"http://127.0.0.1:1","token":"T","version":"1","started":${started}}`;
  const spawn: SpawnFn = (cmd, args) => {
    calls.push([cmd, ...args]);
    const handlers: Record<string, (arg: never) => void> = {};
    const out: Array<(c: string) => void> = [];
    queueMicrotask(() => {
      for (const cb of out) cb(reply);
      handlers.close?.(0 as never);
    });
    return {
      stdout: { on: (_e: string, cb: (c: string) => void) => void out.push(cb) },
      stderr: { on: () => {} },
      on(event: string, cb: (arg: never) => void) {
        handlers[event] = cb;
      },
      kill() {},
    } as never;
  };
  const sup = new ServerSupervisor({
    binary: ["luna"],
    env: {},
    spawn,
    onState: () => {},
    logPath: join(tmp, "server.log"),
    timers: manualTimers(),
  });
  await sup.start();
  return { sup, calls };
}

describe("выход", () => {
  test("serverBusy: идущие, ждущие и в очереди — заняты; ошибка списка — тоже заняты", async () => {
    const rows = (status: string) => async () => [{ status }];
    expect(await serverBusy(rows("running"))).toBe(true);
    expect(await serverBusy(rows("waiting"))).toBe(true);
    expect(await serverBusy(rows("queued"))).toBe(true);
    expect(await serverBusy(rows("done"))).toBe(false);
    expect(await serverBusy(async () => [])).toBe(false);
    expect(
      await serverBusy(async () => {
        throw new Error("нет связи");
      }),
    ).toBe(true);
  });

  test("свой простаивающий сервер останавливается; занятый и чужой — нет", async () => {
    const idle = await supervisor(true);
    await quitServer(idle.sup, async () => [{ status: "done" }], 1000);
    expect(idle.calls.at(-1)).toEqual(["luna", "server", "stop"]);

    const busy = await supervisor(true);
    await quitServer(busy.sup, async () => [{ status: "running" }], 1000);
    expect(busy.calls).toHaveLength(1);

    const foreign = await supervisor(false);
    await quitServer(foreign.sup, async () => [], 1000);
    expect(foreign.calls).toHaveLength(1);
  });

  test("выход не висит: зависшая проверка обрывается по таймауту", async () => {
    const { sup, calls } = await supervisor(true);
    const started = Date.now();
    await quitServer(sup, () => new Promise(() => {}), 30);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(calls).toHaveLength(1);
  });
});

test("значок трея: квадрат BGRA нужного размера с прозрачным фоном", () => {
  const bmp = trayBitmap(16);
  expect(bmp.length).toBe(16 * 16 * 4);
  // угол прозрачный, центр луны непрозрачный
  expect(bmp[3]).toBe(0);
  const center = (8 * 16 + 6) * 4;
  expect(bmp[center + 3]).toBe(255);
});
