/**
 * Второй процесс для subagents-worktree.test.ts.
 *
 * - `cycle <root> <stateDir> <name> <n>` — `n` раз создаёт worktree, пишет в него файл и
 *   завершает его (гонка двух процессов за один репозиторий Luna);
 * - `one <root> <stateDir> <marker>` — один цикл (ждёт lock, который держит тест), затем
 *   пишет `marker`.
 *
 * Печатает `ok`; сбой — текст ошибки и код 1.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { toAbsPath } from "../../src/platform/paths.ts";
import { SubagentRepo } from "../../src/subagents/worktree.ts";

const [mode = "", root = "", stateDir = "", ...rest] = process.argv.slice(2);

async function cycle(repo: SubagentRepo, subId: string): Promise<void> {
  const wt = await repo.create(subId);
  writeFileSync(join(wt.path, `${subId}.txt`), `${subId}\n`);
  const { diffstat } = await repo.finish(wt, `m ${subId}`);
  if (!diffstat.includes(`${subId}.txt`)) throw new Error(`no changes for ${subId}`);
}

try {
  const repo = await SubagentRepo.open(toAbsPath(root), { stateDir });
  if (mode === "cycle") {
    const [name = "x", n = "1"] = rest;
    for (let i = 0; i < Number(n); i++) await cycle(repo, `${name}${i}`);
  } else if (mode === "one") {
    await cycle(repo, "waiter1");
    writeFileSync(rest[0] ?? "", "done");
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
  process.stdout.write("ok\n");
} catch (err) {
  process.stdout.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
