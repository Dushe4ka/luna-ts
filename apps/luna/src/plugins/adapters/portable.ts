import type { ReadonlyPackage } from "../archive.ts";
import { invalid, type Json, type Layout, relativePath, roots } from "./common.ts";

const base = "https://agent-plugins.org/schemas/";
const metadata = [
  "$schema",
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "dependencies",
  "displayName",
  "icon",
];

export function portable(tree: ReadonlyPackage, doc: Json): Layout {
  const defaults = tree.has("mcp.json") ? ["mcp.json"] : [];
  const unknown = (known: string[]) =>
    Object.keys(doc).filter((k) => !metadata.includes(k) && !known.includes(k));
  if (doc.$schema === `${base}1.0.0/plugin.schema.json`) {
    return {
      schema: `${base}1.0.0/mcp.schema.json`,
      skills: doc.skills === undefined ? ["skills"] : [],
      mcp: doc.mcp === undefined && doc.mcpServers === undefined ? defaults : [],
      unsupported: unknown([]),
    };
  }
  if (doc.$schema === `${base}1.1.0/plugin.schema.json`) {
    const mcp =
      doc.mcp === undefined
        ? doc.mcpServers === undefined
          ? defaults
          : []
        : [typeof doc.mcp === "string" ? relativePath(doc.mcp) : invalid()];
    return {
      schema: `${base}1.1.0/mcp.schema.json`,
      skills: roots(doc.skills),
      mcp,
      unsupported: unknown(["skills", "mcp"]),
    };
  }
  return {
    skills: [],
    mcp: [],
    blocked: "Неизвестная схема Agent Plugins. Поддерживаются 1.0.0 и 1.1.0.",
  };
}
