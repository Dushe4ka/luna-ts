import type { BrowserWindow, Point, Rectangle, Size } from "electron";
import type { OrbPrefs } from "../shared/orb.ts";
import { readJson, writeJson } from "./jsonfile.ts";

type Role = "orb" | "panel";
interface Options {
  main: BrowserWindow;
  create: (role: Role) => BrowserWindow;
  prefs: OrbPrefs;
  file: string;
  onDismiss: () => void;
  onLimit?: (width: number, height: number) => void;
}

export type OrbDesktop = {
  screen: {
    getPrimaryDisplay(): { workArea: Rectangle };
    getDisplayNearestPoint(point: Point): { workArea: Rectangle };
    on(event: (typeof changes)[number], listener: () => void): unknown;
    off(event: (typeof changes)[number], listener: () => void): unknown;
  };
  app: { focus(options: { steal: boolean }): void };
  BrowserWindow: Pick<typeof BrowserWindow, "getFocusedWindow">;
};

const changes = ["display-added", "display-removed", "display-metrics-changed"] as const;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v)));

function diameter(size: number): number {
  return size + 2 * Math.max(18, Math.ceil(size * 0.32));
}

// Все координаты в DIP. Прозрачный край окна уже включает зазор до панели.
// Сдвиги на время показа панели не попадают в сохранённый центр сферы.
function layout(area: Rectangle, center: Point, size: number, desired?: Size) {
  const side = Math.min(diameter(size), area.width, area.height);
  const right = area.x + area.width;
  const bottom = area.y + area.height;
  const orb = {
    x: clamp(center.x - side / 2, area.x, right - side),
    y: clamp(center.y - side / 2, area.y, bottom - side),
    width: side,
    height: side,
  };
  if (!desired) return { orb };
  const edge = Math.min(10, Math.floor(Math.min(area.width, area.height) / 4));
  const width = Math.min(area.width - 2 * edge, desired.width);
  const beside = area.width - side - edge;
  const stacked = area.height - side - edge;
  const canFitBeside = beside >= Math.min(width, 316);
  const limitHeight = !canFitBeside && stacked >= 280;
  const height = Math.min(limitHeight ? stacked : area.height - 2 * edge, desired.height);
  const cx = orb.x + side / 2;
  const cy = orb.y + side / 2;
  const above = orb.y - area.y >= bottom - orb.y - side;
  const left = orb.x - area.x >= right - orb.x - side;
  const vertical = (above ? orb.y - area.y : bottom - orb.y - side) - edge;
  const horizontal = (left ? orb.x - area.x : right - orb.x - side) - edge;
  const panel = {
    x: clamp(cx - width / 2, area.x + edge, right - width - edge),
    y: clamp(cy - height / 2, area.y + edge, bottom - height - edge),
    width,
    height,
  };
  if (vertical >= height || (horizontal < Math.min(width, 330) && stacked >= height)) {
    orb.y = above
      ? Math.max(orb.y, area.y + edge + height)
      : Math.min(orb.y, bottom - edge - height - side);
    panel.y = above ? orb.y - height : orb.y + side;
  } else if (canFitBeside) {
    panel.width = Math.min(width, horizontal >= Math.min(width, 330) ? horizontal : beside);
    orb.x = left
      ? Math.max(orb.x, area.x + edge + panel.width)
      : Math.min(orb.x, right - edge - panel.width - side);
    panel.x = left ? orb.x - panel.width : orb.x + side;
  } else {
    return { panel };
  }
  return { orb, panel };
}

export class OrbWindows {
  private prefs: OrbPrefs;
  private readonly windows: Partial<Record<Role, BrowserWindow>> = {};
  private readonly ready = new Set<BrowserWindow>();
  private center?: Point;
  private desired: Size;
  private floating = false;
  private opened = false;
  private started = false;
  private wizard: boolean | null = null;
  private restoreOrb = true;
  private disposed = false;
  private sheet = false;
  private automatic = false;
  private cancelHide: (() => void) | undefined;
  private warmTimer?: ReturnType<typeof setTimeout>;
  private blurTimer?: ReturnType<typeof setTimeout>;
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly options: Options,
    private readonly desktop: OrbDesktop,
  ) {
    this.prefs = options.prefs;
    this.desired = { width: this.prefs.width, height: this.prefs.height };
  }

  start(showMain = false): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const { main, file } = this.options;
    const { x, y, mode } = readJson(file);
    if (
      typeof x === "number" &&
      typeof y === "number" &&
      Number.isSafeInteger(x) &&
      Number.isSafeInteger(y) &&
      Math.abs(x) < 1e7 &&
      Math.abs(y) < 1e7
    )
      this.center = { x, y };
    main.on("blur", this.blur);
    main.on("focus", this.focus);
    main.on("sheet-begin", this.beginSheet);
    main.on("sheet-end", this.endSheet);
    main.once("closed", this.destroyOnClose);
    for (const event of changes) this.desktop.screen.on(event, this.reflow);
    this.restoreOrb &&= !showMain && mode === "orb" && this.prefs.enabled && !main.isMinimized();
    if (this.restoreOrb && !this.blocked) {
      this.collapse();
      return;
    }
    if (!main.isMinimized()) this.showMain();
    if (!this.restoreOrb) this.scheduleSave();
    this.warmOrb();
  }

  // До первого ответа renderer и при его перезагрузке мастер может быть активен.
  get blocked(): boolean {
    return this.wizard !== false;
  }

  setFirstRun(wizard: boolean | null): void {
    if (this.disposed || this.wizard === wizard) return;
    this.wizard = wizard;
    if (wizard) this.restoreOrb = false;
    if (!this.started) return;
    if (this.blocked) {
      clearTimeout(this.blurTimer);
      clearTimeout(this.warmTimer);
      if (this.floating) this.expand();
      return;
    }
    // Запуск сразу в сфере допустим только если мастер не понадобился и пользователь
    // ещё не запросил полное окно через Dock, уведомление или второй запуск.
    if (this.restoreOrb && this.prefs.enabled && !this.options.main.isMinimized()) this.collapse();
    else this.warmOrb();
    this.restoreOrb = false;
  }

  // Создаём только скрытую сферу после показа чата. Панель ждёт явного запроса.
  private warmOrb(): void {
    if (!this.started || this.blocked || !this.prefs.enabled || this.windows.orb) return;
    clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(() => {
      if (
        !this.disposed &&
        this.prefs.enabled &&
        !this.floating &&
        !this.options.main.isDestroyed()
      )
        this.ensure("orb");
    }, 0);
  }

  private releaseDisabledOrb(): void {
    const orb = this.windows.orb;
    if (this.prefs.enabled || !orb || orb.isDestroyed() || orb.isVisible()) return;
    delete this.windows.orb;
    this.ready.delete(orb);
    orb.destroy();
  }

  private readonly beginSheet = () => {
    this.sheet = true;
  };
  private readonly endSheet = () => {
    this.sheet = false;
  };
  private readonly destroyOnClose = () => this.destroy();

  private readonly focus = () => {
    clearTimeout(this.blurTimer);
    // Пользователь успел вернуться, пока первый рендер сферы ещё загружался.
    if (this.automatic) this.expand();
  };

  private readonly blur = () => {
    const { main } = this.options;
    if (
      this.blocked ||
      this.floating ||
      this.cancelHide ||
      !this.prefs.enabled ||
      !this.prefs.autoCollapse ||
      this.sheet
    )
      return;
    clearTimeout(this.blurTimer);
    this.blurTimer = setTimeout(() => {
      if (
        this.disposed ||
        this.floating ||
        this.cancelHide ||
        !this.prefs.enabled ||
        !this.prefs.autoCollapse ||
        this.sheet ||
        main.isDestroyed() ||
        !main.isEnabled() ||
        main.isMinimized() ||
        main.isFullScreen() ||
        !main.isVisible() ||
        main.isFocused() ||
        this.desktop.BrowserWindow.getFocusedWindow()
      )
        return;
      this.automatic = true;
      this.collapse();
    }, 120);
  };

  isOrb(): boolean {
    return this.floating;
  }

  collapse(): void {
    if (!this.started || this.blocked || this.disposed || !this.prefs.enabled || this.floating)
      return;
    this.restoreOrb = false;
    clearTimeout(this.blurTimer);
    this.cancelHide?.();
    this.dismiss();
    clearTimeout(this.warmTimer);
    this.floating = true;
    this.scheduleSave();
    this.ensure("orb");
    this.reflow();
  }

  expand(): void {
    if (this.disposed) return;
    this.restoreOrb = false;
    clearTimeout(this.blurTimer);
    this.cancelHide?.();
    this.automatic = false;
    this.floating = false;
    this.scheduleSave();
    this.hideBefore(this.windows.panel, () => {
      this.dismiss();
      this.hideBefore(this.windows.orb, () => this.showMain());
    });
  }

  private showMain(): void {
    const { main } = this.options;
    if (main.isDestroyed()) return;
    this.releaseDisabledOrb();
    if (main.isMinimized()) main.restore();
    main.show();
    if (process.platform === "darwin") this.desktop.app.focus({ steal: true });
    main.focus();
  }

  configure(prefs: OrbPrefs): void {
    if (this.disposed) return;
    if (prefs.width !== this.prefs.width || prefs.height !== this.prefs.height)
      this.desired = { width: prefs.width, height: prefs.height };
    const wasEnabled = this.prefs.enabled;
    this.prefs = prefs;
    if (!prefs.enabled) {
      this.restoreOrb = false;
      clearTimeout(this.warmTimer);
      if (this.floating) this.expand();
      else if (!this.cancelHide) this.releaseDisabledOrb();
      return;
    }
    if (!wasEnabled) this.warmOrb();
    this.reflow();
  }

  move(dx: number, dy: number): void {
    if (!this.floating || !this.center || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const x = this.center.x + dx;
    const y = this.center.y + dy;
    if (Math.abs(x) >= 1e7 || Math.abs(y) >= 1e7) return;
    this.center = { x, y };
    this.reflow();
    this.scheduleSave();
  }

  // Атомарная запись на диск не должна блокировать показ окна. destroy сохраняет сразу.
  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 150);
  }

  private save(): void {
    clearTimeout(this.saveTimer);
    writeJson(this.options.file, {
      mode: this.floating ? "orb" : "main",
      ...(this.center && { x: Math.round(this.center.x), y: Math.round(this.center.y) }),
    });
  }

  open(): void {
    if (!this.floating) return;
    this.opened = true;
    this.ensure("panel");
    this.reflow();
    if (this.windows.panel?.isVisible()) this.windows.panel.focus();
  }

  resize(width: number, height: number): void {
    if (
      !this.opened ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 1 ||
      height < 1
    )
      return;
    this.desired = {
      width: clamp(Math.ceil(width), 200, 680),
      height: clamp(Math.ceil(height), 44, 700),
    };
    this.reflow();
  }

  dismiss(): void {
    if (!this.opened) return;
    this.opened = false;
    if (this.windows.panel?.isVisible()) this.windows.panel.hide();
    this.options.onDismiss();
    this.reflow();
  }

  private ensure(role: Role): void {
    if (this.windows[role]) return;
    const failed = () => {
      const win = this.windows[role];
      delete this.windows[role];
      if (win) this.ready.delete(win);
      if (role === "panel") this.dismiss();
      else if (this.floating) this.expand();
      if (win && !win.isDestroyed()) win.destroy();
    };
    try {
      const win = this.options.create(role);
      this.windows[role] = win;
      const lost = () => {
        if (this.windows[role] === win) failed();
      };
      win.once("closed", lost);
      win.webContents.once("render-process-gone", lost);
      win.webContents.on("did-fail-load", (_event, code, _message, _url, mainFrame) => {
        if (mainFrame && code !== -3) lost();
      });
      win.once("ready-to-show", () => {
        if (this.windows[role] !== win) return;
        this.ready.add(win);
        this.reflow();
      });
      if (role === "panel") {
        let sheet = false;
        win.on("sheet-begin", () => {
          sheet = true;
        });
        win.on("sheet-end", () => {
          sheet = false;
        });
        win.on("blur", () => {
          if (
            !sheet &&
            this.windows.panel === win &&
            !win.isDestroyed() &&
            win.isEnabled() &&
            !win.isFocused()
          )
            this.dismiss();
        });
      }
    } catch {
      failed();
    }
  }

  private readonly reflow = () => {
    const { orb, panel } = this.windows;
    if (!this.floating || !orb || this.cancelHide || this.options.main.isDestroyed()) return;
    const { screen } = this.desktop;
    const area = (
      this.center
        ? screen.getDisplayNearestPoint({
            x: Math.round(this.center.x),
            y: Math.round(this.center.y),
          })
        : screen.getPrimaryDisplay()
    ).workArea;
    const inset = diameter(this.prefs.size) / 2 + 24;
    this.center ??= { x: area.x + area.width - inset, y: area.y + area.height - inset };
    // Центр может дойти до границы дисплея, даже когда окно уже упёрлось в край.
    this.center.x = Math.max(area.x, Math.min(area.x + area.width - 1, this.center.x));
    this.center.y = Math.max(area.y, Math.min(area.y + area.height - 1, this.center.y));
    const showPanel = this.opened && panel && this.ready.has(panel);
    const bounds = layout(area, this.center, this.prefs.size, showPanel ? this.desired : undefined);
    if (bounds.orb) orb.setBounds(bounds.orb);
    if (!this.ready.has(orb)) return;
    this.automatic = false;
    if (this.options.main.isVisible()) {
      this.hideBefore(this.options.main, this.reflow);
      return;
    }
    if (!bounds.orb) orb.hide();
    else if (!orb.isVisible()) orb.showInactive();
    if (panel && bounds.panel) {
      panel.setBounds(bounds.panel);
      this.options.onLimit?.(
        bounds.panel.width < this.desired.width ? bounds.panel.width : 0,
        bounds.panel.height < this.desired.height ? bounds.panel.height : 0,
      );

      if (!panel.isVisible()) {
        panel.show();
        panel.focus();
      }
    }
  };

  private hideBefore(win: BrowserWindow | undefined, show: () => void): void {
    if (!win || win.isDestroyed() || !win.isVisible()) {
      show();
      return;
    }
    const cancel = () => {
      clearTimeout(timer);
      win.off("leave-full-screen", hide);
      win.off("hide", finish);
      win.off("closed", finish);
      this.cancelHide = undefined;
    };
    const finish = () => {
      if (this.cancelHide !== cancel || (!win.isDestroyed() && win.isVisible())) return;
      cancel();
      show();
    };
    const fallback = () => {
      if (this.cancelHide !== cancel) return;
      if (!win.isDestroyed() && win.isVisible()) {
        if (win === this.options.main) return this.expand();
        win.destroy();
      }
      finish();
    };
    let timer: ReturnType<typeof setTimeout>;
    const hide = () => {
      if (this.cancelHide !== cancel || win.isDestroyed()) return;
      clearTimeout(timer);
      timer = setTimeout(fallback, 300);
      win.hide();
      // hide может уже завершиться без события. finish проверяет видимость и отмену.
      finish();
    };
    this.cancelHide = cancel;
    win.once("hide", finish);
    win.once("closed", finish);
    if (win === this.options.main && win.isFullScreen()) {
      // Системный выход из полного экрана на macOS может быть дольше самого hide.
      timer = setTimeout(fallback, 2000);
      win.once("leave-full-screen", hide);
      win.setFullScreen(false);
    } else hide();
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.saveTimer);
    clearTimeout(this.warmTimer);
    if (this.started && !this.restoreOrb) this.save();
    this.floating = false;
    this.opened = false;
    clearTimeout(this.blurTimer);
    this.cancelHide?.();
    const { main } = this.options;
    main.off("blur", this.blur);
    main.off("focus", this.focus);
    main.off("sheet-begin", this.beginSheet);
    main.off("sheet-end", this.endSheet);
    main.off("closed", this.destroyOnClose);
    for (const event of changes) this.desktop.screen.off(event, this.reflow);
    for (const role of ["orb", "panel"] as const) {
      const win = this.windows[role];
      delete this.windows[role];
      if (win && !win.isDestroyed()) win.destroy();
    }
    this.ready.clear();
  }
}
