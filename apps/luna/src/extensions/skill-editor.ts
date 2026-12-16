import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_SKILL,
  parseFrontmatter,
  readTextBounded,
  userConfigDir,
  Workspace,
  withFileLock,
  writeProjectFile,
} from "@luna/core";
import type { SkillDocument, SkillOperation } from "@luna/protocol";
import { builtinSkills } from "./builtin-skills.ts";

type Env = Record<string, string | undefined>;
export class SkillConflict extends Error {}
const normalize = (text: string) => text.replace(/\r\n/g, "\n");
function read(root: string, parts: string[], file: string) {
  let dir = realpathSync(root);
  for (const part of parts) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) throw Error("Invalid skill directory");
  }
  const path = join(dir, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Invalid skill file");
  const text = readTextBounded(path, 4 * MAX_SKILL);
  if (text.length > MAX_SKILL) throw Error("Skill too long");
  return text;
}
function override(env: Env, name: string) {
  try {
    return read(userConfigDir(env), ["skill-overrides"], `${name}.md`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}
export function effectiveBuiltin(skill: (typeof builtinSkills)[number], env: Env) {
  const body = override(env, skill.name);
  return body === undefined ? skill : { ...skill, body };
}
export function editSkill(workdir: string, env: Env, op: SkillOperation): SkillDocument {
  const config = userConfigDir(env);
  const builtin = op.scope === "builtin";
  const original = builtinSkills.find((s) => s.name === op.name);
  if (builtin && !original) throw Error("Unknown skill");
  const root = op.scope === "project" ? workdir : config;
  const parts = builtin
    ? ["skill-overrides"]
    : op.scope === "project"
      ? [".luna", "skills", op.name]
      : ["skills", op.name];
  const file = builtin ? `${op.name}.md` : "SKILL.md";
  function load() {
    const custom = builtin ? override(env, op.name) : undefined;
    const text = builtin ? (custom ?? original?.body ?? "") : read(root, parts, file);
    const parsed = builtin ? null : parseFrontmatter(text);
    if (
      parsed &&
      (typeof parsed.meta.name !== "string" || typeof parsed.meta.description !== "string")
    )
      throw Error("Invalid metadata");
    const body = parsed?.body ?? text;
    const revision = createHash("sha256")
      .update(JSON.stringify([op.scope, op.name, text, custom !== undefined]))
      .digest("hex");
    return {
      doc: { body: normalize(body), revision, customized: custom !== undefined },
      prefix: text.slice(0, text.length - body.length),
      crlf: text.includes("\r\n"),
    };
  }
  if (op.action === "read") return load().doc;
  return withFileLock(join(config, "skill-editor.lock"), () => {
    const { doc, prefix, crlf } = load();
    if (doc.revision !== op.revision) throw new SkillConflict();
    if (op.action === "reset") {
      if (doc.customized) rmSync(join(root, ...parts, file));
    } else {
      const header = prefix && !prefix.endsWith("\n") ? prefix + (crlf ? "\r\n" : "\n") : prefix;
      const text =
        header + (crlf ? normalize(op.body).replaceAll("\n", "\r\n") : normalize(op.body));
      if (text.length > MAX_SKILL) throw Error("Skill too long");
      const workspace = new Workspace(root);
      const tmp = `${randomUUID()}.tmp`;
      writeProjectFile(workspace, parts, tmp, text, "create");
      const from = join(workspace.root, ...parts, tmp);
      try {
        const target = join(workspace.root, ...parts, file);
        if (process.platform !== "win32")
          chmodSync(from, builtin ? 0o600 : lstatSync(target).mode & 0o777);
        if (load().doc.revision !== doc.revision) throw new SkillConflict();
        renameSync(from, target);
      } finally {
        rmSync(from, { force: true });
      }
    }
    return load().doc;
  });
}
