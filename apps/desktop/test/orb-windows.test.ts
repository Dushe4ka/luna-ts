import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserWindow, Rectangle } from "electron";
import { createOrbHost } from "../src/main/orb-host.ts";
import { OrbWindows } from "../src/main/orb-windows.ts";
import { DEFAULT_ORB, ORB_IPC } from "../src/shared/orb.ts";

class Win extends EventEmitter {
  webContents = new EventEmitter();
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  visible = false;
  focused = false;
  minimized = false;
  fullscreen = false;
  enabled = true;
  dead = false;
  silent = false;
  constructor(
    readonly name: string,
    readonly log: string[],
  ) {
    super();
  }
  asWindow() {
    return this as unknown as BrowserWindow;
  }
  isVisible() {
    return this.visible;
  }
  isFocused() {
    return this.focused;
  }
  isMinimized() {
    return this.minimized;
  }
  setFullScreen(value: boolean) {
    this.fullscreen = value;
  }
  isFullScreen() {
    return this.fullscreen;
  }
  isDestroyed() {
    return this.dead;
  }
  isEnabled() {
    return this.enabled;
  }
  restore() {
    this.minimized = false;
  }
  focus() {
    this.focused = true;
    this.emit("focus");
  }
  blur() {
    this.focused = false;
    this.emit("blur");
  }
  setBounds(bounds: Rectangle) {
    this.bounds = bounds;
  }
  show() {
    this.visible = true;
    this.log.push(`+${this.name}`);
  }
  showInactive() {
    this.show();
  }
  hide() {
    this.visible = false;
    this.focused = false;
    this.log.push(`-${this.name}`);
    if (!this.silent) this.emit("hide");
  }
  destroy() {
    this.dead = true;
    this.visible = false;
    this.emit("closed");
  }
  ready() {
    this.emit("ready-to-show");
  }
}

const prefs = { ...DEFAULT_ORB, enabled: true };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
function fixture(initial = prefs, saved?: string, wizard: boolean | null = false) {
  const dir = mkdtempSync(join(tmpdir(), "orb-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "orb.json");
  if (saved) writeFileSync(file, saved);
  const log: string[] = [];
  const main = new Win("main", log);
  const display = { workArea: { x: 0, y: 0, width: 1440, height: 900 } };
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => display,
    getDisplayNearestPoint: (_point: { x: number; y: number }) => display,
  });
  const state = { dismissals: 0, other: null as BrowserWindow | null };
  const windows = {} as Record<"panel" | "orb", Win>;
  function start(settings = initial, showMain = false) {
    const ctl = new OrbWindows(
      {
        main: main.asWindow(),
        file,
        prefs: settings,
        create(role) {
          const win = new Win(role, log);
          windows[role] = win;
          return win.asWindow();
        },
        onDismiss() {
          state.dismissals++;
        },
      },
      {
        screen,
        BrowserWindow: { getFocusedWindow: () => state.other },
        app: { focus() {} },
      },
    );
    cleanup.push(() => ctl.destroy());
    ctl.setFirstRun(wizard);
    ctl.start(showMain);
    return ctl;
  }
  const ctl = start();
  function collapse() {
    ctl.collapse();
    windows.orb.ready();
  }
  function open() {
    collapse();
    ctl.open();
    windows.panel.ready();
  }
  return { ctl, main, screen, windows, display, log, state, start, collapse, open };
}

test("только главное окно снимает блокировку сочетаний, перезагрузка отменяет даже начатую вставку", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orb-host-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "orb.json"), JSON.stringify(prefs));
  const main = new Win("main", []);
  const messages: unknown[] = [];
  Object.assign(main.webContents, {
    send: (_: string, message: unknown) => messages.push(message),
  });
  const ipcMain = new EventEmitter();
  const keys = new Map<string, () => Promise<void>>();
  const desktop = {
    app: { getPath: () => dir, focus() {} },
    screen: new EventEmitter(),
    ipcMain,
    clipboard: { readText: async () => "текст" },
    globalShortcut: {
      register(key: string, callback: () => Promise<void>) {
        keys.set(key, callback);
        return true;
      },
      unregister: (key: string) => keys.delete(key),
    },
  } as unknown as Parameters<typeof createOrbHost>[4];
  const url = "app://bundle/index.html";
  const host = createOrbHost(main.asWindow(), url, "app://bundle", "", desktop);
  cleanup.push(() => host.destroy());
  const send = (command: unknown, sender = main.webContents) =>
    ipcMain.emit(ORB_IPC.command, { sender, senderFrame: { url, parent: null } }, command);
  host.start();
  send({ type: "configure", prefs });
  send({ type: "chatReady", ready: true });
  send({ type: "firstRun", wizard: false }, new EventEmitter());
  send({ type: "firstRun", wizard: 0 });
  expect(host.blocked()).toBe(true);
  send({ type: "firstRun", wizard: true });
  expect(keys.size).toBe(0);
  send({ type: "firstRun", wizard: false });
  expect(keys.size).toBe(2);
  const paste = [...keys].find(([key]) => key.includes("Shift"))?.[1];
  if (!paste) throw new Error("Нет сочетания вставки");
  await paste();
  expect(messages).toEqual([{ type: "pasteMain", text: "текст" }]);
  const pending = paste();
  main.webContents.emit("did-start-loading");
  expect(keys.size).toBe(0);
  send({ type: "firstRun", wizard: true });
  expect(keys.size).toBe(0);
  send({ type: "firstRun", wizard: false });
  await pending;
  expect(messages).toHaveLength(1);
  expect(keys.size).toBe(2);
  main.webContents.emit("render-process-gone");
  expect(keys.size).toBe(0);
});

test("ожидание и мастер блокируют восстановление, прогрев, blur и ручное сворачивание", async () => {
  const auto = { ...prefs, autoCollapse: true };
  const { ctl, main, windows } = fixture(auto, '{"mode":"orb"}', null);
  expect(main.visible).toBe(true);
  expect(ctl.blocked).toBe(true);
  ctl.collapse();
  ctl.open();
  expect(ctl.isOrb()).toBe(false);
  ctl.setFirstRun(true);
  ctl.configure(DEFAULT_ORB);
  ctl.configure(auto);
  ctl.collapse();
  main.blur();
  await delay(160);
  expect(Object.keys(windows)).toHaveLength(0);
  main.minimized = true;
  ctl.expand();
  expect(main.minimized).toBe(false);
  expect(main.focused).toBe(true);
  expect(ctl.blocked).toBe(true);
  ctl.setFirstRun(false);
  expect(ctl.isOrb()).toBe(false);
  main.blur();
  await delay(160);
  windows.orb.ready();
  expect(windows.orb.visible).toBe(true);
});

test("без мастера восстановление ждёт решения, повторное открытие и сворачивание ОС важнее", () => {
  const saved = '{"mode":"orb"}';
  const normal = fixture(prefs, saved, null);
  normal.ctl.setFirstRun(false);
  normal.windows.orb.ready();
  expect(normal.ctl.isOrb()).toBe(true);
  normal.ctl.destroy();
  const earlyRequest = normal.start(prefs, true);
  earlyRequest.setFirstRun(false);
  expect(earlyRequest.isOrb()).toBe(false);
  expect(normal.main.visible).toBe(true);
  const requested = fixture(prefs, saved, null);
  requested.ctl.expand();
  requested.ctl.setFirstRun(false);
  expect(requested.ctl.isOrb()).toBe(false);
  const minimized = fixture(prefs, saved, null);
  minimized.main.minimized = true;
  minimized.ctl.setFirstRun(false);
  expect(minimized.main.minimized).toBe(true);
  expect(minimized.ctl.isOrb()).toBe(false);
});

test("перезагрузка главного окна отменяет незавершённый переход и закрывает панель", () => {
  const { ctl, main, windows, open } = fixture();
  ctl.collapse();
  ctl.setFirstRun(null);
  windows.orb.ready();
  expect(main.visible).toBe(true);
  expect(windows.orb.visible).toBe(false);
  ctl.setFirstRun(false);
  open();
  ctl.setFirstRun(null);
  ctl.setFirstRun(true);
  ctl.collapse();
  expect(main.visible).toBe(true);
  expect(windows.orb.visible || windows.panel.visible).toBe(false);
});

test("первый запуск, фокус и порядок скрытия при возврате из панели", () => {
  const { ctl, main, log, windows, state } = fixture(prefs, "{bad");
  ctl.collapse();
  expect(log).toEqual(["+main"]);
  windows.orb.ready();
  expect(windows.orb.focused).toBe(false);
  ctl.open();
  windows.panel.ready();
  expect(windows.panel.focused).toBe(true);
  main.minimized = true;
  ctl.expand();
  expect(log).toEqual(["+main", "-main", "+orb", "+panel", "-panel", "-orb", "+main"]);
  expect(state.dismissals).toBe(1);
  expect(main.minimized).toBe(false);
  expect(main.focused).toBe(true);
});

test("перезапуск сохраняет центр и режим, отключение имеет приоритет", () => {
  const { ctl, windows, start, collapse, main } = fixture();
  collapse();
  ctl.move(-200, -120);
  const saved = windows.orb.bounds;
  ctl.destroy();
  const next = start();
  expect(next.isOrb()).toBe(true);
  windows.orb.ready();
  expect(windows.orb.bounds).toEqual(saved);
  next.destroy();
  const off = start({ ...prefs, enabled: false });
  off.collapse();
  off.open();
  expect(main.visible).toBe(true);
  expect(off.isOrb()).toBe(false);
  off.configure(prefs);
  expect(off.isOrb()).toBe(false);
  off.collapse();
  windows.orb.ready();
  expect(windows.orb.bounds).toEqual(saved);
  off.expand();
  off.destroy();
  expect(start().isOrb()).toBe(false);
});

test("отключение в процессе загрузки и запоздалые события не возвращают сферу", () => {
  const { ctl, windows, main, log, state } = fixture();
  ctl.collapse();
  ctl.open();
  ctl.configure({ ...prefs, enabled: false });
  windows.orb.ready();
  windows.panel.ready();
  main.emit("hide");
  expect(state.dismissals).toBe(1);
  expect(log).not.toContain("+orb");
  expect(log).not.toContain("+panel");
  expect(main.visible).toBe(true);
});

test("прогрев только сферы не меняет режим и фокус, переключения используют одно окно", async () => {
  const { ctl, main, windows, log } = fixture();
  await delay(20);
  const warm = windows.orb;
  expect(warm).toBeDefined();
  warm.ready();
  expect(windows.panel).toBeUndefined();
  expect(ctl.isOrb()).toBe(false);
  expect(main.focused).toBe(true);
  expect(log).toEqual(["+main"]);
  ctl.collapse();
  ctl.expand();
  ctl.collapse();
  expect(windows.orb).toBe(warm);
  expect(log).toEqual(["+main", "-main", "+orb", "-orb", "+main", "-main", "+orb"]);
});

test("прогрев отменяется при отключении и выходе, повторное включение создаёт новую сферу", async () => {
  const off = { ...prefs, enabled: false };
  const f = fixture(off);
  const stopped = fixture();
  stopped.ctl.destroy();
  const canceled = fixture();
  canceled.ctl.configure(off);
  await delay(20);
  for (const item of [f, stopped, canceled]) expect(item.windows.orb).toBeUndefined();
  f.ctl.configure(prefs);
  await delay(20);
  const old = f.windows.orb;
  f.ctl.configure(off);
  expect(old.dead).toBe(true);
  f.ctl.configure(prefs);
  f.ctl.collapse();
  old.ready();
  expect(f.main.visible).toBe(true);
  f.windows.orb.ready();
  expect(f.windows.orb.visible).toBe(true);
});

test("сбой скрытого прогрева не забирает фокус и допускает ручной повтор", async () => {
  const { ctl, main, windows, log } = fixture();
  main.blur();
  await delay(20);
  const old = windows.orb;
  old.webContents.emit("render-process-gone");
  expect(main.focused).toBe(false);
  expect(log).toEqual(["+main"]);
  ctl.collapse();
  expect(windows.orb).not.toBe(old);
  windows.orb.ready();
  expect(windows.orb.visible).toBe(true);
});

test("скрытое окно без события hide не задерживает переключение в обе стороны", () => {
  const { ctl, main, windows, collapse } = fixture();
  main.silent = true;
  collapse();
  expect(windows.orb.visible).toBe(true);
  windows.orb.silent = true;
  ctl.expand();
  expect(main.visible).toBe(true);
  expect(windows.orb.visible).toBe(false);
});

test("пока главное окно видно, сфера ждёт, отмена и страховочный таймер возвращают чат", async () => {
  const { ctl, main, windows, collapse } = fixture();
  main.hide = () => {};
  collapse();
  expect(windows.orb.visible).toBe(false);
  ctl.expand();
  main.emit("hide");
  expect(windows.orb.visible).toBe(false);
  ctl.collapse();
  await delay(340);
  expect(ctl.isOrb()).toBe(false);
  expect(main.visible).toBe(true);
  expect(windows.orb.visible).toBe(false);
});

test("панель закрывается однократно и не появляется после отмены до ready", () => {
  const { ctl, windows, collapse, state } = fixture();
  collapse();
  ctl.open();
  ctl.dismiss();
  windows.panel.ready();
  expect(windows.panel.visible).toBe(false);
  ctl.open();
  windows.panel.emit("sheet-begin");
  windows.panel.blur();
  expect(windows.panel.visible).toBe(true);
  windows.panel.emit("sheet-end");
  windows.panel.blur();
  ctl.dismiss();
  expect(state.dismissals).toBe(2);
  expect(windows.panel.visible).toBe(false);
  expect(windows.orb.visible).toBe(true);
});

test("автосворачивание только при уходе в другое приложение", async () => {
  const auto = () => {
    const f = fixture({ ...prefs, autoCollapse: true });
    f.main.blur();
    return f;
  };
  const normal = auto();
  const modal = auto();
  modal.main.emit("sheet-begin");
  const full = auto();
  full.main.fullscreen = true;
  const min = auto();
  min.main.minimized = true;
  const other = auto();
  other.state.other = other.main.asWindow();
  const hidden = auto();
  hidden.main.hide();
  const focus = auto();
  focus.main.focus();
  const disabled = auto();
  disabled.main.enabled = false;
  const manual = fixture();
  manual.main.blur();
  await delay(165);
  expect(normal.ctl.isOrb()).toBe(true);
  normal.main.focus();
  normal.windows.orb.ready();
  expect(normal.main.visible).toBe(true);
  expect(normal.windows.orb.visible).toBe(false);
  for (const f of [modal, full, min, other, hidden, focus, disabled, manual]) {
    expect(f.ctl.isOrb()).toBe(false);
  }
});

test("сбой панели оставляет сферу, сбой сферы возвращает основное окно", () => {
  const { ctl, main, windows, open, state } = fixture();
  open();
  const old = windows.panel;
  old.webContents.emit("render-process-gone");
  expect(state.dismissals).toBe(1);
  expect(windows.orb.visible).toBe(true);
  ctl.open();
  windows.panel.ready();
  old.emit("closed");
  expect(windows.panel.visible).toBe(true);
  windows.orb.webContents.emit("render-process-gone");
  expect(main.visible).toBe(true);
  expect(windows.panel.visible).toBe(false);
  ctl.collapse();
  windows.orb.webContents.emit("did-fail-load", {}, -2, "", "", true);
  expect(ctl.isOrb()).toBe(false);
  expect(main.visible).toBe(true);
});

function inside(r: Rectangle, area: Rectangle) {
  expect(r.x).toBeGreaterThanOrEqual(area.x);
  expect(r.y).toBeGreaterThanOrEqual(area.y);
  expect(r.x + r.width).toBeLessThanOrEqual(area.x + area.width);
  expect(r.y + r.height).toBeLessThanOrEqual(area.y + area.height);
}
test("края, центр, масштаб, отрицательные координаты и ограничение 590 × 310", () => {
  const { ctl, windows, display, screen, open } = fixture();
  open();
  for (const [size, side] of [
    [44, 80],
    [64, 106],
    [112, 184],
  ] as const) {
    ctl.configure({ ...prefs, size });
    for (const [width, height] of [
      [590, 310],
      [1200, 720],
      [380, 800],
    ] as const) {
      const area = { x: -width, y: 30, width, height };
      display.workArea = area;
      screen.emit("display-metrics-changed");
      for (const [dx, dy] of [
        [-5000, -5000],
        [5000, 0],
        [0, 5000],
        [-5000, 0],
        [width / 2, -height / 2],
      ] as const) {
        ctl.move(dx, dy);
        for (const [w, h] of [
          [620, 640],
          [340, 72],
          [240, 280],
        ] as const) {
          ctl.resize(w, h);
          const a = windows.orb.bounds,
            b = windows.panel.bounds;
          inside(b, area);
          inside(a, area);
          expect(windows.orb.visible).toBe(true);
          expect(a.width).toBe(side);
          expect(
            a.x + side <= b.x || b.x + b.width <= a.x || a.y + side <= b.y || b.y + b.height <= a.y,
          ).toBe(true);
        }
      }
    }
  }
});

test("при нехватке места скрывается только сфера, при возврате размеры восстановлены", () => {
  const { ctl, windows, display, screen, open } = fixture();
  open();
  ctl.resize(620, 640);
  display.workArea = { x: 0, y: 0, width: 340, height: 280 };
  screen.emit("display-removed");
  expect(windows.orb.visible).toBe(false);
  inside(windows.panel.bounds, display.workArea);
  display.workArea = { x: 0, y: 0, width: 1440, height: 900 };
  screen.emit("display-added");
  expect(windows.orb.visible).toBe(true);
  expect(windows.panel.bounds).toMatchObject({ width: 620, height: 640 });
  ctl.resize(Number.NaN, 0);
  expect(windows.panel.bounds.width).toBe(620);
});

test("выход снимает подписки и не показывает главное окно", () => {
  const { ctl, windows, main, open, screen } = fixture();
  open();
  ctl.destroy();
  ctl.destroy();
  expect(windows.orb.dead && windows.panel.dead).toBe(true);
  expect(main.visible).toBe(false);
  expect(screen.eventNames()).toEqual([]);
  expect(main.eventNames()).toEqual([]);
});

test("малые шаги переносят сферу на соседний монитор, отключение возвращает её на основной", () => {
  const { ctl, windows, screen, display, collapse } = fixture();
  const second = { workArea: { x: 1440, y: -300, width: 1280, height: 1280 } };
  screen.getDisplayNearestPoint = ({ x }) => (x >= 1440 ? second : display);
  collapse();
  for (let i = 0; i < 35; i++) ctl.move(3, 0);
  inside(windows.orb.bounds, second.workArea);
  screen.getDisplayNearestPoint = () => display;
  screen.emit("display-removed");
  inside(windows.orb.bounds, display.workArea);
});

test("сдвиг ради панели не меняет позицию после закрытия", () => {
  const { ctl, windows, display, collapse } = fixture({ ...prefs, size: 112 });
  display.workArea = { x: 0, y: 0, width: 590, height: 310 };
  collapse();
  ctl.move(-179, -39);
  const anchor = windows.orb.bounds;
  ctl.open();
  windows.panel.ready();
  ctl.resize(620, 640);
  expect(windows.panel.bounds).toMatchObject({ width: 396, height: 290 });
  expect(windows.orb.bounds).not.toEqual(anchor);
  ctl.dismiss();
  expect(windows.orb.bounds).toEqual(anchor);
});

test("ручное сворачивание ждёт выхода из полного экрана и допускает отмену", () => {
  const { ctl, main, windows, collapse } = fixture();
  main.fullscreen = true;
  collapse();
  expect(main.visible).toBe(true);
  expect(windows.orb.visible).toBe(false);
  ctl.expand();
  main.emit("leave-full-screen");
  expect(main.visible).toBe(true);
  main.fullscreen = true;
  ctl.collapse();
  main.emit("leave-full-screen");
  expect(main.visible).toBe(false);
  expect(windows.orb.visible).toBe(true);
});

test("отключение с открытой панелью освобождает сферу и возвращает фокус чату", () => {
  const { ctl, windows, open, main, state, log } = fixture();
  open();
  ctl.configure({ ...prefs, enabled: false });
  expect(ctl.isOrb()).toBe(false);
  expect(windows.orb.dead).toBe(true);
  expect(windows.panel.visible).toBe(false);
  expect(state.dismissals).toBe(1);
  expect(main.focused).toBe(true);
  expect(log.slice(-3)).toEqual(["-panel", "-orb", "+main"]);
});
