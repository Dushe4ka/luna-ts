import type { App } from "electron";

const BACKGROUND = "--luna-background";

/** Автозапуск настраивает только упакованная Luna с обычным профилем. */
export function loginController(app: App, platform: NodeJS.Platform, argv: string[]) {
  const windows = platform === "win32";
  const available =
    app.isPackaged &&
    (windows || platform === "darwin") &&
    typeof app.getLoginItemSettings === "function" &&
    typeof app.setLoginItemSettings === "function" &&
    !process.env.LUNA_DESKTOP_DATA_DIR?.trim() &&
    !process.env.ELECTRON_RENDERER_URL &&
    !argv.some((arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="));

  function settings() {
    if (!available) return null;
    try {
      const item = windows
        ? app.getLoginItemSettings({ args: [BACKGROUND] })
        : app.getLoginItemSettings();
      if (typeof item.openAtLogin !== "boolean") return null;
      if (!windows) {
        if (item.status === "not-found") return null;
        return {
          autoStart: item.openAtLogin && item.status === "enabled",
          registered: item.openAtLogin || item.status === "requires-approval",
          hidden: item.wasOpenedAtLogin === true,
        };
      }

      // openAtLogin сверяет аргументы, но запись можно отключить в диспетчере задач.
      // executableWillLaunchAtLogin учитывает и другие записи того же exe.
      const own = item.launchItems?.find(
        (entry) => entry.scope === "user" && entry.name === "dev.luna.desktop",
      );
      return {
        autoStart:
          item.openAtLogin &&
          item.executableWillLaunchAtLogin === true &&
          (!item.launchItems?.length || own?.enabled === true),
        registered: item.openAtLogin,
        hidden: argv.includes(BACKGROUND),
      };
    } catch {
      return null;
    }
  }

  return {
    read() {
      const state = settings();
      return { autoStart: state?.autoStart ?? false, supported: state !== null };
    },
    set(enabled: boolean): void {
      const before = settings();
      if (!before) throw new Error("Автозапуск недоступен.");
      if (enabled ? before.autoStart : !before.registered) return;
      if (!windows && enabled && before.registered) {
        throw new Error("Разрешите автозапуск Luna в системных настройках macOS.");
      }
      try {
        app.setLoginItemSettings(
          windows
            ? { openAtLogin: enabled, args: [BACKGROUND], enabled }
            : { openAtLogin: enabled },
        );
      } catch {
        throw new Error("Система не разрешила изменить автозапуск.");
      }
      // Electron может завершить вызов без ошибки даже при отказе ОС.
      const after = settings();
      if (!after || (enabled ? !after.autoStart : after.registered)) {
        throw new Error("Не удалось изменить автозапуск. Проверьте системные настройки.");
      }
    },
    hidden(): boolean {
      return settings()?.hidden ?? false;
    },
  };
}
