import type { Tool } from "./base.ts";
import { glob, grep, ls, readFile } from "./files.ts";
import { execute } from "./shell.ts";
import { writeTodos } from "./todos.ts";
import { deleteTool, editFile, writeFile } from "./write.ts";

export function builtinTools(): Tool[] {
  return [ls, readFile, writeFile, editFile, deleteTool, glob, grep, execute, writeTodos];
}
