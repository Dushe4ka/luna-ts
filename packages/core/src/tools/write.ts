import {
  lstat,
  mkdir,
  readFile as readBytes,
  rm,
  stat,
  writeFile as writeBytes,
} from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import { z } from "zod";
import type { RelPath } from "../platform/paths.ts";
import { defineTool, fail, ok } from "./base.ts";
import { splitLines } from "./files.ts";

const usesCrlf = (text: string) => text.includes("\r\n");
const toCrlf = (text: string) => text.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n");
const countOf = (text: string, part: string) => (part ? text.split(part).length - 1 : 0);
const encode = (text: string) => new TextEncoder().encode(text);
/** Строгое UTF-8, BOM остаётся в тексте и записывается обратно. */
const decodeStrict = (data: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);

/** Строка, где стоит первое совпадение `old`, заканчивается на CRLF? */
function matchLineIsCrlf(text: string, old: string): boolean {
  const pos = text.indexOf(old);
  if (pos < 0) return false;
  let after = text.indexOf("\n", pos + old.length);
  if (after === -1) after = text.lastIndexOf("\n", pos);
  return after > 0 && text[after - 1] === "\r";
}

export const writeFile = defineTool({
  name: "write_file",
  description: "Create a file, or overwrite one you have already read.",
  params: z.object({
    file_path: z.string().describe("File relative to the project root."),
    content: z.string().describe("Full new content."),
  }),
  mutating: true,
  describe: (a) => `write ${a.file_path} (${splitLines(a.content).length} lines)`,
  async run({ file_path, content }, { workspace, state }) {
    const target = workspace.resolve(file_path);
    const rel = workspace.rel(target);
    const info = await stat(target).catch(() => null);
    if (info?.isDirectory()) return fail(`${rel} is a directory`);
    if (info && !state.seen.has(rel)) {
      return fail(`${rel} already exists — read it first, then edit_file or write_file`);
    }
    let body = content;
    let bom = false;
    if (info?.isFile()) {
      const old = await readBytes(target);
      // read_file отдаёт модели текст без BOM, поэтому он сохраняется здесь.
      bom = old[0] === 0xef && old[1] === 0xbb && old[2] === 0xbf && !content.startsWith("\uFEFF");
      if (usesCrlf(new TextDecoder().decode(old))) body = toCrlf(content);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeBytes(target, encode(bom ? `\uFEFF${body}` : body));
    state.seen.add(rel);
    return ok(`wrote ${rel} (${splitLines(content).length} lines)`, `wrote ${rel}`);
  },
});

export const editFile = defineTool({
  name: "edit_file",
  description: "Replace exact text in a file.",
  params: z.object({
    file_path: z.string().describe("File relative to the project root."),
    old_string: z.string().describe("Exact text to replace; must be unique unless replace_all."),
    new_string: z.string().describe("Replacement text."),
    replace_all: z.boolean().default(false).describe("Replace every occurrence."),
  }),
  mutating: true,
  describe: (a) =>
    `edit ${a.file_path}: replace ${splitLines(a.old_string).length} line(s) with ${splitLines(a.new_string).length}${a.replace_all ? " (all occurrences)" : ""}\n--- old\n${a.old_string}\n+++ new\n${a.new_string}`,
  async run(args, { workspace, state }) {
    const target = workspace.resolve(args.file_path);
    const rel = workspace.rel(target);
    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) return fail(`file not found: ${rel}`);
    if (args.old_string === args.new_string) return fail("old_string and new_string are identical");
    let text: string;
    try {
      text = decodeStrict(await readBytes(target));
    } catch {
      return fail(`${rel} is not UTF-8 text; edit it with execute instead`);
    }
    let oldText = args.old_string;
    let newText = args.new_string;
    if (usesCrlf(text)) {
      if (oldText.includes("\n")) {
        if (countOf(text, toCrlf(oldText)) > 0) {
          oldText = toCrlf(oldText);
          newText = toCrlf(newText);
        }
      } else if (newText.includes("\n") && matchLineIsCrlf(text, oldText)) {
        newText = toCrlf(newText);
      }
    }
    const count = countOf(text, oldText);
    if (count === 0) return fail(`old_string not found in ${rel}`);
    if (count > 1 && !args.replace_all) {
      return fail(
        `old_string occurs ${count} times in ${rel}; add context to make it unique or set replace_all`,
      );
    }
    // Без String.replace: в нём `$&`, `$1`, `$$` — шаблоны, а нам нужен буквальный текст.
    const updated = args.replace_all
      ? text.split(oldText).join(newText)
      : (() => {
          const at = text.indexOf(oldText);
          return text.slice(0, at) + newText + text.slice(at + oldText.length);
        })();
    await writeBytes(target, encode(updated));
    state.seen.add(rel);
    const n = args.replace_all ? count : 1;
    return ok(`edited ${rel} (${n} replacement${n > 1 ? "s" : ""})`, `edited ${rel}`);
  },
});

export const deleteTool = defineTool({
  name: "delete",
  description: "Delete a file or directory.",
  params: z.object({ file_path: z.string().describe("Path relative to the project root.") }),
  mutating: true,
  describe: (a) => `delete ${a.file_path}`,
  async run({ file_path }, { workspace, state }) {
    // resolveEntry: симлинк удаляется сам, а не каталог, на который он указывает
    const target = workspace.resolveEntry(file_path);
    if (target === workspace.root) return fail("refusing to delete the project root");
    // свой путь записи, а не цели: `workspace.rel` прошёл бы по симлинку
    const rel = (relative(workspace.root, target).split(sep).join("/") || ".") as RelPath;
    const info = await lstat(target).catch(() => null);
    if (!info) return fail(`not found: ${rel}`);
    await rm(target, { recursive: info.isDirectory() && !info.isSymbolicLink(), force: true });
    state.seen.delete(rel);
    return ok(`deleted ${rel}`, `deleted ${rel}`);
  },
});
