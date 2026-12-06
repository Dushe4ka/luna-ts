/**
 * `/theme` (порт `_theme` из `PY/luna/commands/builtin.py`, решение R7).
 *
 * Команда выполняется там, где живёт конфиг (для TUI — на сервере): без аргумента просит
 * клиента открыть выбор темы (эффект `pick_theme`), с id темы или `auto` — сохраняет выбор в
 * `ui.theme` и отдаёт эффект `theme`. Применяет тему клиент: у `auto` фон терминала свой.
 */
import { pyRepr } from "@luna/core";
import { setConfigValues } from "../config/config.ts";
import { LunaConfigError } from "../config/credentials.ts";
import type { Notice } from "../turn/engine.ts";
import { AUTO, AUTO_TITLE, loadThemes } from "../ui/themes/index.ts";
import { commandResult } from "./base.ts";
import { register } from "./registry.ts";

/** Ошибка конфига или файловой системы (Python ловит `OSError` и `LunaConfigError`). */
const isSaveError = (err: unknown): err is Error =>
  err instanceof LunaConfigError ||
  (err instanceof Error && typeof (err as NodeJS.ErrnoException).code === "string");

register(
  "/theme",
  "pick the color theme, or /theme <id|auto> to switch directly",
  "mutate",
  (env, arg) => {
    const current = env.config().theme;
    if (!arg) {
      // без уведомления: выбор и так показывает текущую тему (по названию)
      return commandResult({ effects: { pick_theme: { current } } });
    }
    const titles = new Map<string, string>([[AUTO, AUTO_TITLE]]);
    for (const t of loadThemes(env.env).themes) titles.set(t.id, t.title);
    const title = titles.get(arg);
    if (title === undefined) {
      return commandResult({
        notices: [
          {
            level: "error",
            text: `нет темы ${pyRepr(arg)}; есть: ${[...titles.keys()].join(", ")}`,
          },
        ],
      });
    }
    const notices: Notice[] = [{ level: "info", text: `тема → ${title}` }];
    try {
      setConfigValues({ "ui.theme": arg }, env.env);
    } catch (err) {
      if (!isSaveError(err)) throw err;
      notices.unshift({ level: "error", text: `не удалось сохранить: ${err.message}` });
    }
    return commandResult({ notices, effects: { theme: arg } });
  },
);
