import { join } from "node:path";
import { builtinEnv, userConfigDir } from "@luna/core";
import type { ExtensionItem } from "@luna/protocol";
import { builtinSkills } from "./builtin-skills.ts";
import { discoverPiEnv, piProgramStatus } from "./pi-discovery.ts";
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
  ].map((entry) => {
    const shadowed = items.some(
      (i) => !i.shadowed && i.kind === entry.kind && i.name === entry.name,
    );
    const { name } = entry;
    const programStatus =
      !shadowed && entry.kind === "mcp" && (name === "wireshark" || name === "ida")
        ? piProgramStatus(
            name,
            discoverPiEnv(name, env, builtinEnv(join(userConfigDir(env), "mcp.json"), name, env)),
          )
        : undefined;
    return {
      ...entry,
      enabled: enabled({ ...entry, scope: "builtin" }),
      shadowed,
      programStatus,
      status: undefined as ExtensionItem["status"],
    };
  });
}
