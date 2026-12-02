/** Промпт для `luna init` / `/init` (создать AGENTS.md). Перенос `PY/luna/extensions/initgen.py`. */
import { statSync } from "node:fs";
import { join } from "node:path";

const base = (verb: string): string =>
  `Explore this repository and ${verb} an AGENTS.md at its root. Cover: what the ` +
  "project does in two sentences; the exact build, test, and lint commands; the " +
  "directory/module layout; and the coding conventions a contributor must follow. " +
  "Keep it under ~60 lines. Use your read tools first, then write the file.";

/** `"update"`, если `AGENTS.md` уже есть (обычный файл, по ссылке тоже), иначе `"create"`. */
export function existingAction(workdir: string): "update" | "create" {
  try {
    return statSync(join(workdir, "AGENTS.md")).isFile() ? "update" : "create";
  } catch {
    return "create";
  }
}

/** Инструкция на естественном языке: создать или обновить `AGENTS.md`. */
export function initPrompt(workdir: string): string {
  if (existingAction(workdir) === "update") {
    return `${base("revise the existing")} Preserve anything still accurate; do not blindly overwrite.`;
  }
  return base("create");
}
