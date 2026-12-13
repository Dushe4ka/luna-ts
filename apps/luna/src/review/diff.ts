import type { ReviewFile } from "@luna/protocol";
import type { Repo } from "./git.ts";

export const MAX_FILES = 100;
const MAX_DIFF = 64000;
const MAX_TOTAL = 512000;

export interface Change {
  oid: string;
  path: string;
  status: string;
  entry: string;
}
export function changes(raw: string[]) {
  const result: Change[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , oid, status] = raw[i]?.split(" ") ?? [];
    const path = raw[i + 1];
    if (!mode || !oid || !status || !path || path.includes("\uFFFD")) throw new Error("git_failed");
    result.push({ oid, path, status, entry: `${mode} ${oid}\t${path}\0` });
  }
  return result;
}

export const diffFlags = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];
export const diff = [...diffFlags, "--cached"];
export async function previews(repo: Repo, head: string, list: Change[], target?: string) {
  let remaining = MAX_TOTAL;
  const files: ReviewFile[] = [];
  for (const { path, status } of list.slice(0, MAX_FILES)) {
    if (remaining <= 0) break;
    const r = await repo.run(
      [
        ...(target ? diffFlags : diff),
        "--patch",
        ...(head ? [head] : []),
        ...(target ? [target] : []),
        "--",
        path,
      ],
      Math.min(remaining, MAX_DIFF),
    );
    if (r.exitCode !== 0) throw new Error("git_failed");
    const patch = r.output.slice(0, remaining);
    files.push({
      path,
      status,
      diff: patch,
      binary: /^Binary files .* differ$/m.test(patch),
      truncated: r.truncated || patch.length < r.output.length,
    });
    remaining -= patch.length;
  }
  return { files, truncated: files.length < list.length || files.some((f) => f.truncated) };
}
