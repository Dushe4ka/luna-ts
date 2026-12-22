import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ConnectionIdentity,
  canonicalPath,
  connectionKey,
  FileTokenStorage,
  loginGeneration,
  userConfigDir,
} from "@luna/core";
import type { PluginPart, ProfileRef } from "@luna/protocol";
import { mutate, type PluginContext, treeDigest } from "../../src/plugins/store.ts";

export const mainRef = { scope: "builtin", id: "main" } as const;
export const direct: PluginPart = {
  kind: "mcp",
  name: "report",
  server: { type: "http", url: "http://127.0.0.1:9010/private", oauth: true },
};
export const notes: PluginPart = {
  kind: "skill",
  name: "notes",
  path: "skills/notes/SKILL.md",
  description: "Report notes",
};
export function fakeLogin(
  ctx: PluginContext,
  identity: ConnectionIdentity,
  session: string,
  access_token = "fake",
) {
  const issuer = "https://auth.test";
  const key = connectionKey({ ...identity, issuer, clientId: "client" });
  const dir = join(userConfigDir(ctx.env), "mcp-tokens");
  const storage = new FileTokenStorage(join(dir, "connections", `${key}.json`));
  storage.save({
    session,
    client_info: { client_id: "client", issuer },
    tokens: { issuer, access_token, token_type: "Bearer" },
  });
  writeFileSync(join(dir, `${connectionKey(identity)}.binding`), key);
  return storage;
}

export async function seed(
  ctx: PluginContext,
  profiles: ProfileRef[],
  parts: PluginPart[],
  count = 1,
  project = false,
) {
  const signal = new AbortController().signal;
  const tree = new Map<string, Uint8Array>();
  for (const part of parts)
    if (part.path)
      tree.set(
        part.path,
        new TextEncoder().encode("---\nname: notes\ndescription: Report notes\n---\nPRIVATE_BODY"),
      );
  const digest = await treeDigest(tree, signal);
  await mutate(ctx, signal, async (entries) => {
    const root = project && ctx.root ? canonicalPath(ctx.root) : null;
    const logins: Record<string, string> = {};
    for (const part of parts) {
      if (!profiles.length || !part.server?.oauth || !part.server.url) continue;
      const identity = {
        id: part.connectionId ?? `package0:${part.name}`,
        scope: root ? `project:${root}` : "user",
        resource: part.server.url,
      };
      fakeLogin(ctx, identity, `fake-${part.name}`);
      const login = loginGeneration(identity, join(userConfigDir(ctx.env), "mcp-tokens"));
      if (!login) throw Error();
      logins[part.name] = login;
    }
    for (let i = 0; i < count; i++) {
      entries.push({
        id: `package${i}`,
        root,
        favorite: false,
        revision: "1",
        current: {
          origin: "test",
          digest,
          manifest: {
            name: `Reports${i}`,
            version: "1",
            description: "",
            format: "mcp",
            issues: [],
            parts,
          },
        },
        grants:
          i === 0
            ? profiles.map((profile) => ({
                profile,
                logins,
                root: profile.scope === "project" && ctx.root ? canonicalPath(ctx.root) : root,
              }))
            : [],
      });
    }
    return { value: null, object: { tree, digest } };
  });
}
export async function revoke(ctx: PluginContext) {
  await mutate(ctx, new AbortController().signal, async (entries) => {
    for (const entry of entries) entry.grants = [];
    return { value: null };
  });
}
