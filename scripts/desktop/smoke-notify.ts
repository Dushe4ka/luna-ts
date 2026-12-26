import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** Запускает помощник без PATH, проверяя регистрацию и создание toast без показа. */
export function checkWindowsNotice(folder: string, mode: "portable" | "installed") {
  const resources = join(folder, "resources");
  const helper = join(resources, "LunaNotify.exe");
  if (!existsSync(helper) || !existsSync(join(resources, "icon.png"))) {
    throw new Error("В комплекте нет LunaNotify.exe или иконки");
  }
  const check = Bun.spawnSync([helper, `--check-${mode}`], {
    cwd: resources,
    stdin: Buffer.from('Luna · Напоминание ☕️ <текст> & "кавычки"'),
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: "" },
    timeout: 5000,
  });
  if (check.exitCode !== 0) throw new Error(`LunaNotify не создал уведомление Windows (${mode})`);
}

if (import.meta.main) {
  const [dir, mode] = process.argv.slice(2);
  if (!dir || (mode !== "portable" && mode !== "installed")) {
    throw new Error("Укажите папку Luna и тип поставки portable или installed");
  }
  checkWindowsNotice(resolve(dir), mode);
}
