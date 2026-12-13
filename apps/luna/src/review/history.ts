import type { Review, ReviewQuery } from "@luna/protocol";
import { changes, diffFlags, previews } from "./diff.ts";
import type { Repo } from "./git.ts";

const PAGE_SIZE = 30;

async function page(repo: Repo, head: string, offset: number) {
  const history: NonNullable<Review["history"]> = [];
  if (!head) return { history };
  const raw = await repo.git([
    "log",
    "--no-show-signature",
    "--no-notes",
    "--no-decorate",
    "--no-patch",
    "--encoding=UTF-8",
    "-z",
    "--format=%H%x00%an%x00%at%x00%s",
    `--skip=${offset}`,
    `--max-count=${PAGE_SIZE + 1}`,
    head,
    "--",
  ]);
  const fields = raw.split("\0");
  if (fields.pop() !== "" || fields.length % 4) throw new Error("git_failed");
  for (let i = 0; i < fields.length; i += 4) {
    if (history.length === PAGE_SIZE)
      return offset + PAGE_SIZE <= 1_000_000
        ? { history, nextOffset: offset + PAGE_SIZE }
        : { history };
    const oid = fields[i];
    const author = fields[i + 1];
    const time = Number(fields[i + 2]);
    const subject = fields[i + 3];
    if (!oid || author === undefined || !Number.isSafeInteger(time) || subject === undefined)
      throw new Error("git_failed");
    history.push({ oid, author, time, subject });
  }
  return { history };
}

export async function historyReview(
  repo: Repo,
  head: string,
  branch: string,
  isolated: boolean,
  query: Exclude<ReviewQuery, { view: "task" }>,
): Promise<Review> {
  const common = {
    branch,
    isolated,
    revision: "",
    commits: 0,
    canPr: false,
    ...(head ? { historyHead: head } : {}),
  };
  if (query.view === "history")
    return {
      ...common,
      files: [],
      truncated: false,
      ...(await page(repo, head, query.offset ?? 0)),
    };

  // --is-ancestor сам раскрывает аннотированные теги. Сначала требуем точный
  // идентификатор объекта commit в формате текущего репозитория.
  const oid = query.oid;
  if (!head || oid.length !== head.length || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))
    throw new Error("invalid_commit");
  const type = await repo.run(["cat-file", "-t", oid]);
  if (
    type.exitCode !== 0 ||
    type.output.trim() !== "commit" ||
    (await repo.run(["merge-base", "--is-ancestor", oid, head])).exitCode !== 0
  )
    throw new Error("invalid_commit");

  const parents = (await repo.git(["rev-list", "--parents", "-1", oid, "--"])).trim().split(" ");
  if (parents[0] !== oid) throw new Error("invalid_commit");
  // Без -w Git вычисляет OID пустого дерева для SHA-1 или SHA-256 только в памяти.
  const base = parents[1] ?? (await repo.git(["hash-object", "-t", "tree", "--stdin"], "")).trim();
  const raw = await repo.git([...diffFlags, "--raw", "--no-abbrev", "-z", base, oid, "--"]);
  return { ...common, ...(await previews(repo, base, changes(raw.split("\0")), oid)) };
}
