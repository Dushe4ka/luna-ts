import type { ReadonlyPackage } from "../archive.ts";
import { type Json, type Layout, mcpSources, roots } from "./common.ts";

export function claude(tree: ReadonlyPackage, doc: Json): Layout {
  return {
    skills: [...new Set(["skills", ...roots(doc.skills, true)])],
    mcp: mcpSources(tree, doc.mcpServers, true),
  };
}
