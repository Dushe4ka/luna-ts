import type { Material } from "@luna/protocol";
import type { SourceTarget } from "./source-target.ts";

export type PreviewSource =
  | { kind: "local"; file: File }
  | { kind: "material"; material: Material }
  | { kind: "project"; path: string }
  | { kind: "site"; url: string };

export type FileTab = { key: string; title: string; source: PreviewSource; target?: SourceTarget };
export type WorkspaceTab = FileTab | { key: string; docId: string };
let next = 0;
const ids = new WeakMap<File, number>();
export function fileTab(source: PreviewSource): FileTab {
  switch (source.kind) {
    case "local": {
      let id = ids.get(source.file);
      if (!id) {
        id = ++next;
        ids.set(source.file, id);
      }
      return { key: `local:${id}`, title: source.file.name, source };
    }
    case "project":
      return {
        key: `project:${source.path}`,
        title: source.path.split(/[\\/]/).at(-1) ?? source.path,
        source,
      };
    case "material":
      return { key: `material:${source.material.id}`, title: source.material.displayName, source };
    case "site":
      return { key: `site:${source.url}`, title: source.url, source };
  }
}
export function isMarkdown(name: string) {
  return /\.(?:md|markdown)$/i.test(name);
}

export function format(name: string) {
  const ext = name.split(".").at(-1)?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg"].includes(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (["docx", "xlsx", "pptx"].includes(ext)) return "office";
  if (["csv", "tsv"].includes(ext)) return "table";
  if (isMarkdown(name) || ext === "txt" || ext === "log") return "text";
  if (["html", "htm"].includes(ext)) return "html";
  return null;
}
export const previewAccept =
  ".pdf,.docx,.xlsx,.pptx,.csv,.tsv,.txt,.md,.markdown,.log,.html,.htm,.png,.jpg,.jpeg";
