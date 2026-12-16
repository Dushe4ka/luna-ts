/** Управление только пользовательским PATH установленного бинарника Luna. */
import { win32 } from "node:path";
import type { CliDeps } from "../cli.ts";
import { isCompiled } from "../server/executable.ts";
import { openRegistry, type pathRegistry, REG_SZ } from "./path-win32.ts";

const usage = "usage: luna path {add,remove,status} (Windows)\n";
type Action = "add" | "remove" | "status";

function key(entry: string): string {
  const path = entry.trim().replace(/^"(.*)"$/, "$1");
  if (path.includes("%")) return path.toLowerCase();
  return win32.normalize(path).replace(/\\$/, "").toLowerCase();
}

/** Сравниваем нормализованные пути, сохраняем остальные записи дословно, включая %VAR%. */
function planPath(raw: string, dir: string, action: Action) {
  if (!win32.isAbsolute(dir) || dir.includes(";"))
    throw new Error("Недопустимый каталог для PATH.");
  const target = key(dir);
  const entries = raw ? raw.split(";") : [];
  const index = entries.findIndex((entry) => key(entry) === target);
  let next = raw;
  if (action !== "status" && (action === "add" || index >= 0)) {
    const others = entries.filter((entry) => key(entry) !== target);
    if (action === "add") others.unshift(dir);
    next = others.join(";");
  }
  return { next, index };
}

export async function runPath(argv: string[], deps: CliDeps): Promise<number> {
  const [action] = argv;
  if (argv.length === 1 && (action === "-h" || action === "--help")) {
    deps.out(usage);
    return 0;
  }
  if (argv.length !== 1 || (action !== "add" && action !== "remove" && action !== "status")) {
    deps.err(usage);
    return 2;
  }
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !isCompiled() ||
    win32.basename(process.execPath).toLowerCase() !== "luna.exe"
  ) {
    deps.err("luna path доступна только из собранного luna.exe для Windows x64.\n");
    return 1;
  }
  try {
    const root = Object.entries(deps.env).find(
      ([name]) => name.toUpperCase() === "SYSTEMROOT",
    )?.[1];
    const registry = await openRegistry(root);
    try {
      return await applyPath(action, process.execPath, deps, registry);
    } finally {
      registry.close();
    }
  } catch (error) {
    deps.err(`luna path: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export async function applyPath(
  action: Action,
  exe: string,
  deps: CliDeps,
  registry: ReturnType<typeof pathRegistry>,
): Promise<number> {
  try {
    const dir = win32.dirname(exe);
    const snapshot = registry.read();
    const { raw } = snapshot;
    const { next, index } = planPath(raw, dir, action);
    if (action === "status") {
      deps.out(
        `Пользовательский PATH: ${index < 0 ? "отсутствует" : `позиция ${index + 1}`} — ${dir}\n`,
      );
    } else if (next === raw) {
      deps.out(`Пользовательский PATH без изменений: ${dir}\n`);
    } else {
      if (
        action === "add" &&
        (next.length >= 32767 || (snapshot.type !== REG_SZ && /%[^%]+%/.test(dir)))
      )
        throw new Error("Нельзя безопасно добавить каталог в PATH.");
      const warning = !registry.write(snapshot, next);
      deps.out(`${action === "add" ? "Добавлен в" : "Удалён из"} пользовательского PATH: ${dir}\n`);
      deps.out(
        warning ? "Выйдите из Windows и войдите снова.\n" : "Полностью перезапустите терминал.\n",
      );
    }
    if (action !== "remove")
      deps.out(
        "Проверка: where.exe luna вне папки приложения. В cmd текущая папка и системный PATH могут иметь приоритет.\n",
      );
    return 0;
  } catch (error) {
    deps.err(`luna path: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
