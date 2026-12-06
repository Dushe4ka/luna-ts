/**
 * Установленные скилы приложения (порт `PY/luna/extensions/skills.py`): каталоги, список,
 * установка и удаление. Общие для `luna skills` и инструмента агента `manage_skills`.
 * Установка, удаление и чтение — ядро (`@luna/core` `install`/`remove`/`discover`): запись
 * идёт внутри каталога назначения без ссылок наружу, проектный скил читается только внутри
 * проекта.
 */
import { join } from "node:path";
import {
  discover,
  install as installCore,
  remove as removeCore,
  type SkillDir,
  SkillError,
  type SkillRunner,
  userConfigDir,
} from "@luna/core";
import { LunaConfigError } from "../config/credentials.ts";
import { resolveSkill } from "./registry.ts";

type Env = Record<string, string | undefined>;

/** Каталоги скилов: пользовательский, затем проектный (проектный перекрывает). */
export function skillDirs(workdir: string, env: Env = process.env): SkillDir[] {
  const configDir = userConfigDir(env);
  return [
    { scope: "user", dir: join(configDir, "skills"), root: configDir },
    { scope: "project", dir: join(workdir, ".luna", "skills"), root: workdir },
  ];
}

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

/**
 * Склонировать `source` и установить скил; строка статуса `<сообщение> (<область>).` без
 * хвоста про `/reload` (его добавляет `luna skills add`). Ошибка — `LunaConfigError`.
 */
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
  return `${message} (${scope}).`;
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
