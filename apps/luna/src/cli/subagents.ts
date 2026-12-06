/**
 * `luna agents [list]` и `luna subagents [distill|history|undo|disable|enable] [name]`
 * (порт `_run_agents` / `_run_subagents` из `PY/luna/cli.py`).
 *
 * Отличия от Python, ради безопасности:
 * - `luna agents` читает проектный `.luna/subagents.toml` только в доверенной папке (Python —
 *   всегда): это данные проекта, которым мы не доверяем до подтверждения папки, как
 *   `luna mcp` и `luna skills --project`; в недоверенной — только пользовательский файл.
 * - `luna subagents distill` берёт `.luna.toml` папки только доверенной (как `luna config`):
 *   проектный конфиг недоверенной папки не выбирает провайдера, к которому уйдёт журнал.
 * - Фоновые запуски `luna agents` печатают `session_id` запуска (Python читал `id`, которого
 *   в ответе `GET /agents` нет, и печатал `None`).
 */
import { resolve } from "node:path";
import { LunaClient, ServerError } from "@luna/client";
import { pyFixed, pyStr, RateGate, toAbsPath, userConfigDir } from "@luna/core";
import type { CliDeps, ServerAddress } from "../cli.ts";
import { loadConfig } from "../config/config.ts";
import { AutoProfiles, fastTarget, openJournal, reportLines } from "../extensions/autoprofiles.ts";
import { subagentSummaries } from "../extensions/subagents.ts";
import { isTrusted } from "../trust.ts";
import { type GroupSpec, parseGroup, type SubSpec, UsageError, usageExit } from "./args.ts";
import { liveServer } from "./sessions.ts";

const AGENTS_USAGE = "usage: luna agents [-h] [{list}]";
const AGENTS: GroupSpec = {
  prog: "luna agents",
  usage: AGENTS_USAGE,
  subs: { list: { prog: "luna agents", usage: AGENTS_USAGE } },
  defaultSub: "list",
};

const SUBAGENTS_USAGE = "usage: luna subagents [-h] [{distill,history,undo,disable,enable}] [name]";
const SUBAGENT_CMD: SubSpec = {
  prog: "luna subagents",
  usage: SUBAGENTS_USAGE,
  optional: ["name"],
};
const SUBAGENTS: GroupSpec = {
  prog: "luna subagents",
  usage: SUBAGENTS_USAGE,
  subs: {
    distill: SUBAGENT_CMD,
    history: SUBAGENT_CMD,
    undo: SUBAGENT_CMD,
    disable: SUBAGENT_CMD,
    enable: SUBAGENT_CMD,
  },
  defaultSub: "history",
};

/** Разобрать `argv` или вернуть код выхода (usage, `-h`). */
function parse(
  spec: GroupSpec,
  argv: string[],
  deps: CliDeps,
): ReturnType<typeof parseGroup> | number {
  try {
    return parseGroup(spec, argv);
  } catch (err) {
    const code = usageExit(err, deps);
    if (code === null) throw err;
    return code;
  }
}

/** Python `_server_runs`: запуски живого сервера (нет сервера или не отвечает — пусто). */
async function serverRuns(deps: CliDeps): Promise<Array<Record<string, unknown>>> {
  const server: ServerAddress | null = (deps.liveServer ?? liveServer)(deps.env);
  if (server === null) return [];
  const client = new LunaClient({ baseUrl: server.url, token: server.token });
  try {
    const runs = (await client.agents()).runs;
    return Array.isArray(runs)
      ? runs.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
      : [];
  } catch (err) {
    if (err instanceof ServerError) return [];
    throw err;
  } finally {
    await client.close();
  }
}

export async function runAgents(argv: string[], deps: CliDeps): Promise<number> {
  const parsed = parse(AGENTS, argv, deps);
  if (typeof parsed === "number") return parsed;
  const workdir = resolve(deps.cwd);
  const project = isTrusted(workdir, deps.env);
  for (const [name, desc] of subagentSummaries(workdir, deps.env, { project })) {
    deps.out(`  ${name} — ${desc}\n`);
  }
  const runs = await serverRuns(deps);
  if (runs.length > 0) deps.out("background runs:\n");
  for (const run of runs) {
    const { cost } = run;
    const price = typeof cost === "number" ? ` · $${pyFixed(cost, 4)}` : "";
    const label = run.label || run.title || "";
    const id = run.session_id ?? run.id;
    deps.out(`  ${pyStr(id)} · ${pyStr(label)} · ${pyStr(run.status)}${price}\n`);
  }
  return 0;
}

export async function runSubagents(argv: string[], deps: CliDeps): Promise<number> {
  const parsed = parse(SUBAGENTS, argv, deps);
  if (typeof parsed === "number") return parsed;
  const { cmd } = parsed;
  const name = parsed.args.name;
  const { env } = deps;
  const journal = openJournal(env);
  const auto = new AutoProfiles(journal, { env });
  if (cmd === "history") {
    const lines = auto.history(name || null);
    deps.out(`${(lines.length ? lines : ["no profile changes yet"]).join("\n")}\n`);
    return 0;
  }
  const workdir = resolve(deps.cwd);
  if (cmd === "distill") {
    const trusted = isTrusted(workdir, env);
    const config = loadConfig({
      env,
      cwd: trusted ? toAbsPath(workdir) : userConfigDir(env),
    });
    const base = deps.makeProvider?.(config.provider, null);
    // одна команда — один анализ: свой gate без бакета, как у `luna run`
    const fast = fastTarget(config, env, new RateGate(null), base ? { base } : {});
    const report = await auto.distill(fast.provider, fast.model, {
      allowWrite: config.subagentsAllowWrite,
    });
    // здесь печатается каждое накопленное уведомление: ни одно не повторится после хода
    deps.out(`${reportLines(journal, report).join("\n")}\n`);
    return 0;
  }
  if (!name) {
    return usageExit(
      new UsageError(SUBAGENTS_USAGE, "luna subagents", `${cmd} needs a profile name`),
      deps,
    ) as number;
  }
  let text: string;
  let ok: boolean;
  if (cmd === "undo") {
    text = auto.undo(name);
    ok =
      !text.startsWith("nothing to undo") &&
      !text.startsWith("cannot read") &&
      !text.includes("by hand");
  } else {
    text = auto.setDisabled(name, cmd === "disable", { workdir });
    ok = text.startsWith(`${name}: `);
  }
  deps.out(`${text}\n`);
  return ok ? 0 : 1;
}
