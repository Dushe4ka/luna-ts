/**
 * `luna skills list|add|remove` (порт `_run_skills` из `PY/luna/cli.py`). Список, установка
 * и удаление — `extensions/skills.ts` (общие с инструментом агента `manage_skills`).
 */
import { resolve } from "node:path";
import { pyRepr } from "@luna/core";
import type { CliDeps } from "../cli.ts";
import { loadConfig } from "../config/config.ts";
import { knownSkills } from "../extensions/registry.ts";
import {
  type InstallOptions,
  installSkill as installExtension,
  listSkills,
  removeSkill,
} from "../extensions/skills.ts";
import { isRemoteSource, OFFLINE_REFUSAL } from "../offline.ts";
import { type GroupSpec, parseGroup, usageExit } from "./args.ts";

export { type InstallOptions, listSkills, removeSkill };

const SKILLS: GroupSpec = {
  prog: "luna skills",
  usage: "usage: luna skills [-h] {list,add,remove} ...",
  subs: {
    list: { prog: "luna skills list", usage: "usage: luna skills list [-h]" },
    add: {
      prog: "luna skills add",
      usage: "usage: luna skills add [-h] [--name NAME] [--project] source",
      required: ["source"],
      options: { "--name": { kind: "value" }, "--project": { kind: "flag" } },
    },
    remove: {
      prog: "luna skills remove",
      usage: "usage: luna skills remove [-h] [--project] name",
      required: ["name"],
      options: { "--project": { kind: "flag" } },
    },
  },
};

/** `luna skills add`: установка и подсказка про `/reload` (текст Python). */
export async function installSkill(source: string, opts: InstallOptions): Promise<string> {
  return `${await installExtension(source, opts)} Run /reload to activate.`;
}

export async function runSkills(argv: string[], deps: CliDeps): Promise<number> {
  let parsed: ReturnType<typeof parseGroup>;
  try {
    parsed = parseGroup(SKILLS, argv);
  } catch (err) {
    const code = usageExit(err, deps);
    if (code === null) throw err;
    return code;
  }
  const workdir = resolve(deps.cwd);
  const { env } = deps;
  const project = parsed.options["--project"] === true;
  switch (parsed.cmd) {
    case "list": {
      for (const [scope, name, desc] of listSkills(workdir, env)) {
        deps.out(`  ${name} (${scope}) — ${desc}\n`);
      }
      deps.out(`known: ${knownSkills(env).join(", ")}\n`);
      return 0;
    }
    case "remove": {
      const name = parsed.args.name as string;
      const ok = removeSkill(name, { project, workdir, env });
      deps.out(ok ? `removed ${pyRepr(name)}\n` : `${pyRepr(name)} is not installed\n`);
      return 0;
    }
    default: {
      const source = parsed.args.source as string;
      if (loadConfig({ env, cwd: workdir }).offline && isRemoteSource(source)) {
        deps.err(
          `luna: ${OFFLINE_REFUSAL}installing skills from the network is off; install from a local folder\n`,
        );
        return 2;
      }
      const name = parsed.options["--name"];
      deps.out(
        `${await installSkill(parsed.args.source as string, {
          name: typeof name === "string" ? name : undefined,
          project,
          workdir,
          env,
          run: deps.skillRunner,
        })}\n`,
      );
      return 0;
    }
  }
}
