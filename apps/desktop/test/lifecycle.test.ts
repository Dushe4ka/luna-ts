import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CloseDeps,
  decideClose,
  handleClose,
  quitServer,
  serverBusy,
  TRAY_HINT,
  trayBitmap,
  WindowGate,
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
    firstRun: false,
    minimize: () => log.push("minimize"),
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
  test.each(["darwin", "win32", "linux"] as const)(
    "%s: закрытие мастера сворачивает окно ОС, явный выход остаётся доступен",
    (platform) => {
      const { deps, log } = closeDeps({ platform, firstRun: true });
      expect(handleClose(deps)).toBe("minimize");
      expect(log).toEqual(["prevent", "minimize"]);
      deps.quitting = () => true;
      expect(handleClose(deps)).toBe("quit");
      expect(log).toHaveLength(2);
    },
  );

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

  test("ошибка остановки не глотается молча — уходит в журнал", async () => {
    const logged: string[] = [];
    const failing = {
      stopIfOurs: async () => {
        throw new Error("spawn EACCES");
      },
      stopHealthLoop: () => {},
    };
    await quitServer(
      failing,
      async () => [],
      1000,
      (msg) => logged.push(msg),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("spawn EACCES");
  });

  test("выход не висит: зависшая проверка обрывается по таймауту", async () => {
    const { sup, calls } = await supervisor(true);
    const started = Date.now();
    await quitServer(sup, () => new Promise(() => {}), 30);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(calls).toHaveLength(1);
  });
});

test("значок трея: светлая заливка с тёмным контуром — виден на светлой и тёмной панели", () => {
  const size = 32;
  const bmp = trayBitmap(size);
  expect(bmp.length).toBe(size * size * 4);
  const px = (x: number, y: number) => [
    ...bmp.subarray((y * size + x) * 4, (y * size + x) * 4 + 4),
  ];
  // угол прозрачный
  expect(px(0, 0)[3]).toBe(0);
  // внутри луны — светлая заливка, на левой кромке — тёмный контур (BGRA)
  const fill = px(10, 16);
  const edge = px(1, 16);
  expect(fill[3]).toBe(255);
  expect(edge[3]).toBe(255);
  const luma = (p: number[]) => 0.114 * (p[0] ?? 0) + 0.587 * (p[1] ?? 0) + 0.299 * (p[2] ?? 0);
  expect(luma(fill)).toBeGreaterThan(180);
  expect(luma(edge)).toBeLessThan(80);
});

describe("WindowGate: одно окно и во время стартового ожидания", () => {
  test("запросы показа до конца старта откладываются; окно создаётся ровно один раз", () => {
    const gate = new WindowGate();
    // второй запуск, щелчок по уведомлению, док — пока main ждёт сервер
    expect(gate.request(false)).toBe("defer");
    expect(gate.request(false)).toBe("defer");
    expect(gate.started(false)).toEqual({ create: true, show: true });
    // повторный конец старта ничего не создаёт
    expect(gate.started(true)).toEqual({ create: false, show: false });
    expect(gate.request(true)).toBe("show");
  });

  test("без запросов — просто первое окно; после старта окна нет — создать", () => {
    const gate = new WindowGate();
    expect(gate.started(false)).toEqual({ create: true, show: false });
    expect(gate.request(false)).toBe("create");
    expect(gate.request(true)).toBe("show");
  });

  test("окно уже есть к концу старта — второе не создаётся", () => {
    const gate = new WindowGate();
    expect(gate.started(true)).toEqual({ create: false, show: false });
  });
});
