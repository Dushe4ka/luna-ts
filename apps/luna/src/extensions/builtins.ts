import type { ExtensionItem } from "@luna/protocol";
import { builtinSkills } from "./builtin-skills.ts";
import { piPack } from "./pi-pack.ts";
import { hasProfile } from "./service.ts";
import { switches } from "./switches.ts";

export const builtinMcp = piPack?.servers ?? [];

export function builtinItems(
  workdir: string,
  env: Record<string, string | undefined>,
  items: ExtensionItem[],
) {
  const enabled = switches(workdir, env);
  return [
    ...builtinSkills.map(({ name, title, description }) => ({
      name,
      title,
      description,
      kind: "skill" as const,
    })),
    ...builtinMcp.map((m) => ({
      ...m,
      kind: "mcp" as const,
      ...(m.name === piPack?.service?.name
        ? { configurable: true, configured: hasProfile(env, piPack.service) }
        : {}),
    })),
  ].map((entry) => ({
    ...entry,
    enabled: enabled({ ...entry, scope: "builtin" }),
    shadowed: items.some((i) => !i.shadowed && i.kind === entry.kind && i.name === entry.name),
    status: undefined as ExtensionItem["status"],
  }));
}
