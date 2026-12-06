/**
 * `/agents` и `/subagents` (порт `PY/luna/commands/builtin.py`). Тексты — как в Python.
 *
 * Отличие от Python: `/agents` берёт профили из живого каталога бандла
 * (`bundle.subagents.current()`), а не перечитывает файлы заново, поэтому битый
 * `subagents.toml` посреди сессии показывает прежние профили и предупреждение
 * (`catalog.problem()`), а не ошибку вместо списка.
 */
import { pyFixed, pySlice, type SubagentSpec, strip } from "@luna/core";
import { LunaConfigError } from "../config/credentials.ts";
import { AutoProfiles, openJournal, reportLines } from "../extensions/autoprofiles.ts";
import { subagentSummaries } from "../extensions/subagents.ts";
import type { Notice } from "../turn/engine.ts";
import { commandResult } from "./base.ts";
import { register } from "./registry.ts";

const SUBAGENTS_USAGE = "usage: /subagents [distill|history [name]|undo|disable|enable <name>]";

register(
  "/agents",
  "subagents and background work",
  "read",
  (env) => {
    const notices: Notice[] = [];
    let summaries: Array<[string, string]>;
    const catalog = env.bundle?.subagents;
    if (catalog !== undefined) {
      const specs: Readonly<Record<string, SubagentSpec>> = catalog.current();
      summaries = Object.values(specs).map((s): [string, string] => [s.name, s.description]);
      const problem = catalog.problem();
      if (problem !== null) notices.push({ level: "warn", text: problem });
    } else {
      try {
        summaries = subagentSummaries(env.workdir, env.env);
      } catch (err) {
        if (!(err instanceof LunaConfigError)) throw err;
        return commandResult({ notices: [{ level: "error", text: err.message }] });
      }
    }
    const lines = summaries.map(([n, d]) => `- **${n}** — ${d}`);
    if (lines.length === 0) lines.push("(no subagents)");
    const runs = env.manager !== null ? env.manager.list() : [];
    const tasks = env.bundle?.agent.background?.list(env.session.id) ?? [];
    const work = [
      ...runs.map(
        (r) =>
          `- ${pySlice(r.sessionId, 0, 8)} · ${r.label} · ${r.status} · $${pyFixed(r.cost, 3)}`,
      ),
      ...tasks.map((t) => `- ${t.handle} · ${t.label} · ${t.status}`),
    ];
    let text = `**Subagents**\n${lines.join("\n")}`;
    const settings = env.bundle?.runner.dynamic;
    if (settings !== undefined) {
      const mode = !settings.enabled ? "off" : settings.allowWrite ? "may write" : "read-only";
      text += `\n\nDynamic subagents: ${mode} · max_steps ≤ ${settings.maxSteps}`;
    }
    return commandResult({
      text: `${text}\n\n**Background**\n${work.join("\n") || "(no background work)"}`,
      notices,
    });
  },
  { agent: true },
);

register(
  "/subagents",
  "auto-profiles: distill | history | undo|disable|enable <name>",
  "mutate",
  async (env, arg) => {
    const journal = openJournal(env.env);
    const auto = new AutoProfiles(journal, { env: env.env });
    // Python `arg.strip().partition(" ")`
    const stripped = strip(arg);
    const space = stripped.indexOf(" ");
    const cmd = (space < 0 ? stripped : stripped.slice(0, space)) || "history";
    const name = space < 0 ? "" : strip(stripped.slice(space + 1));
    if (cmd === "history") {
      return commandResult({
        text: auto.history(name || null).join("\n") || "no profile changes yet",
      });
    }
    if (cmd === "distill") {
      const agent = env.agent();
      // провайдер агента и его ролей уже идёт через rate gate процесса
      const { provider, model } = agent.roles?.get("fast", agent.provider, agent.model) ?? {
        provider: agent.provider,
        model: agent.model,
      };
      const report = await auto.distill(provider, model, {
        allowWrite: env.config().subagentsAllowWrite,
        ...(env.signal ? { signal: env.signal } : {}),
      });
      return commandResult({ text: reportLines(journal, report).join("\n") });
    }
    if ((cmd === "undo" || cmd === "disable" || cmd === "enable") && name) {
      const text =
        cmd === "undo"
          ? auto.undo(name)
          : auto.setDisabled(name, cmd === "disable", { workdir: env.workdir });
      return commandResult({ text });
    }
    return commandResult({ notices: [{ level: "error", text: SUBAGENTS_USAGE }] });
  },
  { agent: true },
);
