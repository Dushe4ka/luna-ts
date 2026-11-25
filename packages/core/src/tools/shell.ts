import { z } from "zod";
import { runCommand } from "../platform/process.ts";
import { defineTool } from "./base.ts";

export const DEFAULT_EXEC_TIMEOUT_S = 120;
export const MAX_EXEC_TIMEOUT_S = 600;

export const execute = defineTool({
  name: "execute",
  description: "Run a shell command in the project directory (sh; Git Bash on Windows).",
  params: z.object({
    command: z.string().min(1).describe("Shell command line."),
    timeout: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_EXEC_TIMEOUT_S)
      .describe(`Seconds before the command is killed (max ${MAX_EXEC_TIMEOUT_S}).`),
  }),
  mutating: true,
  describe: (a) => `$ ${a.command}`,
  async run({ command, timeout }, { workspace, signal }) {
    const seconds = Math.min(timeout, MAX_EXEC_TIMEOUT_S);
    const result = await runCommand(command, {
      cwd: workspace.root,
      timeoutMs: seconds * 1000,
      signal,
    });
    let text = `${result.output.trimEnd()}\n[exit code ${result.exitCode ?? "none"}]`.trimStart();
    if (result.timedOut) text += `\n[timed out after ${seconds}s]`;
    if (result.aborted) text += "\n[cancelled by the user]";
    const first = (command.trim().split("\n")[0] ?? "").slice(0, 60);
    const failed = result.exitCode !== 0 || result.timedOut || result.aborted;
    return {
      content: [{ type: "text", text }],
      isError: failed,
      detail: failed ? `exit ${result.exitCode ?? "none"}: ${first}` : `ran ${first}`,
    };
  },
});
