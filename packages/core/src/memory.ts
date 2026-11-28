/** Долговременные заметки в `.luna/memory/<kind>.md` и инструмент `remember` (Python `memory.py`). */

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { LunaError, ToolError } from "./errors.ts";
import { comparePy, pyLower, pyRepr } from "./policy/pystr.ts";
import { argsPreview, defineTool, ok } from "./tools/base.ts";
import { writeProjectFile } from "./util/projectwrite.ts";
import { Workspace } from "./workspace.ts";

export const KINDS = ["project", "conventions", "decisions", "failures"] as const;
export type MemoryKind = (typeof KINDS)[number];

const MEMORY_PARTS = [".luna", "memory"] as const;
const MEMORY_DIR = MEMORY_PARTS.join("/");
/** Python `Path.glob` различает регистр по ОС: без учёта регистра только на Windows. */
const GLOB_FOLDS_CASE = process.platform === "win32";

const isKind = (kind: string): kind is MemoryKind => (KINDS as readonly string[]).includes(kind);

/** Локальная дата `YYYY-MM-DD` (Python `date.today().isoformat()`). */
export function localIsoDate(now: Date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Существующие файлы памяти — отсортированные пути от корня с `/`. Каталог разрешается
 * через `Workspace`: `.luna` или `memory`, ведущие ссылкой наружу, — нет файлов.
 */
export function memoryFiles(root: string): string[] {
  let dir: string;
  try {
    dir = new Workspace(root).resolve(MEMORY_DIR);
  } catch (err) {
    if (err instanceof ToolError) return [];
    throw err;
  }
  let names: string[];
  try {
    if (!statSync(dir).isDirectory()) return [];
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const md = (name: string) => (GLOB_FOLDS_CASE ? pyLower(name) : name).endsWith(".md");
  return names
    .filter(md)
    .map((name) => `${MEMORY_DIR}/${name}`)
    .sort(comparePy);
}

/** Дописать в `.luna/memory/<kind>.md` раздел с датой; возвращает путь к файлу. */
export function appendNote(root: string, kind: string, topic: string, note: string): string {
  if (!isKind(kind)) {
    const kinds = `(${KINDS.map((k) => pyRepr(k)).join(", ")})`;
    throw new LunaError(`kind must be one of ${kinds}, got ${pyRepr(kind)}`);
  }
  writeNote(new Workspace(root), kind, topic, note);
  return join(root, ...MEMORY_PARTS, `${kind}.md`);
}

function writeNote(workspace: Workspace, kind: MemoryKind, topic: string, note: string): string {
  const text = `\n## ${localIsoDate()} — ${topic}\n\n${note}\n`;
  return writeProjectFile(workspace, MEMORY_PARTS, `${kind}.md`, text, "append");
}

export const remember = defineTool({
  name: "remember",
  description: "Save a durable note for future sessions (failures = dead ends not to retry).",
  params: z.object({
    kind: z.enum(KINDS).describe("project, conventions, decisions or failures."),
    topic: z.string().describe("Short heading."),
    note: z.string().describe("The note itself."),
  }),
  mutating: true,
  // Python: у инструмента нет своего описания — диалог показывает `args_preview(args, 80)`
  describe: (a) => argsPreview(a, 80),
  async run(args, ctx) {
    const rel = writeNote(ctx.workspace, args.kind, args.topic, args.note);
    return ok(
      `noted in ${rel}; it is loaded into context from the next session (or /reload)`,
      `noted ${args.kind}`,
    );
  },
});
