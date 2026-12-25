import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { type RunInfo, runArgv, toAbsPath, userConfigDir } from "@luna/core";
import { isCompiled } from "./executable.ts";

type Env = Record<string, string | undefined>;

// Статические команды. Текст не попадает в командную строку, код или разметку.
// AppleScript system attribute искажает UTF-8 даже при LANG=en_US.UTF-8.
const MAC_NOTICE = `
use framework "Foundation"
use scripting additions
set noticeText to (current application's NSProcessInfo's processInfo()'s environment()'s objectForKey:"LUNA_NOTICE") as text
display notification noticeText with title "Luna"
`;

export function detachedNotices(
  env: Env,
  token: string,
  platform = process.platform,
  run = runArgv,
  executable = isCompiled() ? process.execPath : "",
) {
  const dir = userConfigDir(env);
  const file = join(dir, "desktop-server.json");
  const instance = createHash("sha256").update(token).digest("hex");
  return async (info: Pick<RunInfo, "scheduled" | "silent" | "status" | "label" | "text">) => {
    if (!info.scheduled || info.silent || !["done", "failed"].includes(info.status)) return;
    try {
      if (JSON.parse(readFileSync(file, "utf8")).instance !== instance) return;
    } catch {
      return;
    }
    const message =
      info.status === "failed"
        ? `Ошибка запуска · ${info.label}`
        : info.scheduled === "reminder"
          ? info.text || info.label
          : `Готово · ${info.label}`;
    const notice = message
      .replaceAll("\0", " ")
      .replace(/\s+/g, " ")
      .slice(0, 240)
      .replace(/[\uD800-\uDBFF]$/, "");
    const options = {
      cwd: toAbsPath(dir),
      timeoutMs: 5000,
      maxOutput: 256,
    };
    if (platform === "darwin") {
      // В Desktop иконка и разрешения принадлежат Luna. При отказе macOS
      // не повторяем уведомление от другого имени. В dev нет пакета .app.
      if (
        executable.endsWith(".app/Contents/Resources/luna/luna") &&
        posix.isAbsolute(executable)
      ) {
        const helper = posix.resolve(posix.dirname(executable), "../../MacOS/LunaNotify");
        return run([helper], { ...options, env: {}, input: notice, timeoutMs: 30_000 });
      }
      return run(["/usr/bin/osascript", "-e", MAC_NOTICE], {
        ...options,
        env: { LUNA_NOTICE: notice },
      });
    }
    if (platform === "win32") {
      // Используем только файл из комплекта Luna, без поиска по PATH.
      const helper = executable
        ? win32.resolve(win32.dirname(executable), "../LunaNotify.exe")
        : win32.resolve(import.meta.dir, "../../../desktop/resources/native/LunaNotify.exe");
      if (
        executable &&
        (!win32.isAbsolute(executable) ||
          !/[/\\]resources[/\\]luna[/\\]luna\.exe$/i.test(executable))
      )
        return;
      const systemRoot = env.SystemRoot ?? env.SYSTEMROOT;
      return run([helper], {
        ...options,
        input: notice,
        env: systemRoot ? { SystemRoot: systemRoot, WINDIR: systemRoot } : {},
      });
    }
  };
}
