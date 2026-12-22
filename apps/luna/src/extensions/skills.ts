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
import type { RuntimeParts } from "../plugins/runtime.ts";
import { allowsComponent } from "../profiles/capabilities.ts";
import type { ResolvedProfile } from "../profiles/resolve.ts";
import { builtinSkills } from "./builtin-skills.ts";
import { piPack, piSkillContext } from "./pi-pack.ts";
import { resolveSkill } from "./registry.ts";
import { effectiveBuiltin } from "./skill-editor.ts";
import { switches } from "./switches.ts";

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
  onInstalled?: (name: string) => void;
  createOnly?: boolean;
  localFolder?: boolean;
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
        ...(opts.onInstalled ? { onInstalled: opts.onInstalled } : {}),
        createOnly: !!opts.createOnly,
        localFolder: !!opts.localFolder,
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

/** При onlyScope удалять строго из указанной области. CLI сохраняет поиск в обеих. */
export function removeSkill(
  name: string,
  opts: {
    project?: boolean;
    onlyScope?: SkillDir["scope"];
    workdir: string;
    env: Env;
    onRemoved?: (scope: SkillDir["scope"]) => void;
  },
): boolean {
  const dirs = skillDirs(opts.workdir, opts.env);
  try {
    for (const dir of opts.project ? [...dirs].reverse() : dirs) {
      if (opts.onlyScope && dir.scope !== opts.onlyScope) continue;
      if (removeCore(name, [dir])) {
        opts.onRemoved?.(dir.scope);
        return true;
      }
    }
    return false;
  } catch (err) {
    if (err instanceof SkillError) return false;
    throw err;
  }
}

export interface SkillChange {
  scope: SkillDir["scope"];
  name: string;
  removed?: boolean;
}

/** Новые каталоги Desktop видны после пересборки, установки инструментами — сразу. */
export function skillSnapshot(
  workdir: string,
  env: Env,
  enabled: ReturnType<typeof switches>,
  profile?: ResolvedProfile,
  plugins?: RuntimeParts,
) {
  const sources = skillDirs(workdir, env).filter(
    (dir) => dir.scope === "user" || profile?.sources?.root !== null,
  );
  const selected = (scope: SkillDir["scope"] | "builtin", name: string) =>
    !profile || allowsComponent({ kind: "skill", scope, name }, profile);
  const names = { user: new Set<string>(), project: new Set<string>() };
  let active = enabled;
  const updateNames = (change?: SkillChange) => {
    if (change) {
      const scope = names[change.scope];
      if (change.removed || !selected(change.scope, change.name)) scope.delete(change.name);
      else scope.add(change.name);
      return;
    }
    for (const dir of sources) {
      // Отсечь чужие каталоги до чтения SKILL.md и перекрытия имён в discover.
      if (profile) {
        names[dir.scope] = new Set(
          profile.card.available
            .filter(
              (ref) =>
                ref.kind === "skill" && ref.scope === dir.scope && selected(dir.scope, ref.name),
            )
            .map((ref) => ref.name),
        );
      } else {
        names[dir.scope] = new Set(discover([dir]).map((skill) => skill.name));
      }
    }
  };
  updateNames();
  const refresh = (change?: SkillChange) => {
    if (profile) active = switches(workdir, env);
    updateNames(change);
  };
  const embedded = builtinSkills
    .filter(
      ({ name }) => selected("builtin", name) && enabled({ kind: "skill", scope: "builtin", name }),
    )
    .map((skill) => {
      const effective = effectiveBuiltin(skill, env);
      if (!piPack || !skill.path) return effective;
      return {
        ...effective,
        description: `${skill.description} ${piSkillContext(piPack.root, skill.path)}`,
      };
    });
  const dirs = () =>
    sources
      .map((dir) => ({
        ...dir,
        embedded:
          dir.scope === "user"
            ? profile
              ? embedded.filter(({ name }) => active({ kind: "skill", scope: "builtin", name }))
              : embedded
            : [],
        included: names[dir.scope],
        enabled: (name: string) => active({ kind: "skill", scope: dir.scope, name }),
      }))
      .filter((dir) => !profile || dir.embedded.length || dir.included.size);
  // Каталоги субагентов не содержат плагины. В промпт ведущего идёт только описание.
  const pluginSkills = plugins?.skills.map((skill) => skill.info) ?? [];
  const promptSkills = () => {
    const regular = discover(dirs());
    if (pluginSkills.some((s) => regular.some((r) => s.name === r.name)))
      throw new LunaConfigError("Конфликт имён навыков. Выберите источник.");
    return [...regular, ...pluginSkills];
  };
  return { dirs, refresh, promptSkills, pluginSkills };
}
