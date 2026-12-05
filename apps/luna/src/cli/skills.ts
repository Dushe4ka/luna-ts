/**
 * `luna skills list|add|remove` (порт `_run_skills` из `PY/luna/cli.py` и
 * `PY/luna/extensions/skills.py`). Установка, удаление и чтение — ядро
 * (`@luna/core` `install`/`remove`/`discover`): запись идёт внутри каталога назначения без
 * ссылок наружу, проектный скил читается только внутри проекта.
 */
import { resolve } from "node:path";
import {
  discover,
  install as installCore,
  pyRepr,
  remove as removeCore,
  type SkillDir,
  SkillError,
  type SkillRunner,
} from "@luna/core";
import { skillDirs } from "../agent.ts";
import type { CliDeps } from "../cli.ts";
import { LunaConfigError } from "../config/credentials.ts";
import { knownSkills, resolveSkill } from "../extensions/registry.ts";
import { type GroupSpec, parseGroup, usageExit } from "./args.ts";

type Env = Record<string, string | undefined>;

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

/** `(scope, name, description)` каждого установленного скила: сначала user, потом project. */
export function listSkills(workdir: string, env: Env): Array<[string, string, string]> {
  // каждая область отдельно: одноимённые скилы обеих областей видны оба, как у Python
  return skillDirs(workdir, env).flatMap((dir) =>
    discover([dir]).map((s): [string, string, string] => [s.scope, s.name, s.description]),
  );
}

export interface InstallOptions {
  name?: string | undefined;
  project?: boolean;
  workdir: string;
  env: Env;
  run?: SkillRunner | undefined;
}

/** Склонировать `source` и установить скил; строка статуса. Ошибка — `LunaConfigError`. */
export async function installSkill(source: string, opts: InstallOptions): Promise<string> {
  const scope = opts.project ? "project" : "user";
  const { dir, root } = skillDirs(opts.workdir, opts.env)[opts.project ? 1 : 0] as SkillDir;
  let message: string;
  try {
    message = await installCore(
      source,
      { dir, root },
      {
        ...(opts.name ? { name: opts.name } : {}),
        ...(opts.run ? { run: opts.run } : {}),
        resolve: (name) => resolveSkill(name, opts.env),
      },
    );
  } catch (err) {
    if (err instanceof SkillError) throw new LunaConfigError(err.message);
    throw err;
  }
  return `${message} (${scope}). Run /reload to activate.`;
}

/** Удалить скил: сначала из выбранной области, затем из другой. Был ли он. */
export function removeSkill(
  name: string,
  opts: { project?: boolean; workdir: string; env: Env },
): boolean {
  const dirs = skillDirs(opts.workdir, opts.env);
  try {
    return removeCore(name, opts.project ? [...dirs].reverse() : dirs);
  } catch (err) {
    if (err instanceof SkillError) return false;
    throw err;
  }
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
