import type { Tool } from "./base.ts";
import { glob, grep, ls, readFile } from "./files.ts";
import { execute } from "./shell.ts";
import { deleteTool, editFile, writeFile } from "./write.ts";

export function builtinTools(): Tool[] {
  return [ls, readFile, glob, grep, writeFile, editFile, deleteTool, execute];
}
