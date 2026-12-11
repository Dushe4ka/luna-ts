import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { ToolError } from "../errors.ts";
import { isWithin } from "../util/fsx.ts";
import { ok, type Tool } from "./base.ts";
import { jsonTool, optStr } from "./json.ts";

type PublishSnapshot = (
  sessionId: string,
  metadata: { displayName: string; mediaType: string; turnId: string },
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
) => Promise<{ id: string; displayName: string }>;

async function* readSnapshot(handle: FileHandle, before: Stats, signal: AbortSignal) {
  let remaining = before.size;
  while (remaining > 0) {
    signal.throwIfAborted();
    const buffer = new Uint8Array(Math.min(remaining, 64 * 1024));
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead === 0) throw new ToolError("the file changed while being published");
    remaining -= bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
  const after = await handle.stat();
  if (after.nlink !== 1 || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    throw new ToolError("the file changed while being published");
  }
}

export function publishFileTool(publish: PublishSnapshot, personalRoot: () => string | null): Tool {
  const tool = jsonTool({
    name: "publish_file",
    description: "Publish a snapshot of a completed workspace file for the user to download.",
    properties: { path: { type: "string", description: "Path of the completed file" } },
    required: ["path"],
    mutating: true,
    describe: (args) => `Publish a snapshot of ${JSON.stringify(args.path)}`,
    async run(args, { workspace, sessionId, turnId, signal }) {
      const path = optStr(args, "path");
      if (!path?.trim() || !turnId)
        throw new ToolError("a file path and an active turn are required");

      const entry = workspace.resolveEntry(path);
      const personal = personalRoot();
      const root = personal === null ? workspace.root : join(workspace.root, basename(personal));
      if (!workspace.contains(entry) || !isWithin(entry, root) || entry === root) {
        throw new ToolError("file is outside the allowed workspace");
      }
      let candidate: string = workspace.root;
      try {
        for (const part of relative(workspace.root, entry).split(sep)) {
          candidate = join(candidate, part);
          if ((await lstat(candidate)).isSymbolicLink()) {
            throw new ToolError("symbolic links cannot be published");
          }
        }
        const before = await lstat(entry);
        if (!before.isFile() || before.nlink !== 1 || (await realpath(entry)) !== entry) {
          throw new ToolError("only ordinary workspace files without hard links can be published");
        }
        const flags =
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
        const handle = await open(entry, flags);
        try {
          const opened = await handle.stat();
          const current = await lstat(entry);
          if (
            !opened.isFile() ||
            opened.nlink !== 1 ||
            opened.dev !== before.dev ||
            opened.ino !== before.ino ||
            !current.isFile() ||
            current.nlink !== 1 ||
            current.dev !== opened.dev ||
            current.ino !== opened.ino ||
            (await realpath(entry)) !== entry
          ) {
            throw new ToolError("the file changed before it could be published");
          }
          const displayName = basename(entry);
          const mediaType = Bun.file(entry).type.split(";")[0] || "application/octet-stream";
          const result = await publish(
            sessionId,
            { displayName, mediaType, turnId },
            readSnapshot(handle, opened, signal),
            signal,
          );
          return ok(JSON.stringify(result), result.displayName);
        } finally {
          await handle.close();
        }
      } catch (err) {
        if (err instanceof ToolError) throw err;
        throw new ToolError("could not publish the file");
      }
    },
  });
  return { ...tool, requiresApproval: true };
}
