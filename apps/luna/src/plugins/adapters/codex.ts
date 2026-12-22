import type { ReadonlyPackage } from "../archive.ts";
import { type Json, json, type Layout, mcpSources, object, relativePath, roots } from "./common.ts";

export function codex(tree: ReadonlyPackage, doc: Json): Layout {
  const path = typeof doc.apps === "string" ? relativePath(doc.apps) : ".app.json";
  const apps = tree.has(path) ? json(tree, path).apps : doc.apps;
  return {
    skills: roots(doc.skills),
    mcp: mcpSources(tree, doc.mcpServers),
    apps: object(apps) || Array.isArray(apps) ? Object.keys(apps).length > 0 : !!apps,
  };
}
