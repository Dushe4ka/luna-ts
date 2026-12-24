import type { Tool } from "@luna/core";
import type { ComponentRef } from "@luna/protocol";
import type { ResolvedProfile } from "./resolve.ts";

export function isMain({ card }: ResolvedProfile): boolean {
  const { ref } = card.record;
  return ref.scope === "builtin" && ref.id === "main";
}

/** Имя без области не идентифицирует компонент. Проверяем и выбор, и результат разрешения. */
export function allowsComponent(ref: ComponentRef, profile: ResolvedProfile): boolean {
  const same = (item: ComponentRef) =>
    item.scope === ref.scope && item.kind === ref.kind && item.name === ref.name;
  return profile.card.record.spec.components.some(same) && profile.card.available.some(same);
}

/** Только инструменты хоста. MCP проверяются отдельно по фактическому источнику. */
export function filterTools(tools: readonly Tool[], profile: ResolvedProfile): Tool[] {
  if (isMain(profile)) return [...tools];
  const { capabilities, delegates } = profile.card.record.spec;
  const names = new Set<string>();
  if (capabilities.includes("read")) {
    for (const name of ["ls", "read_file", "glob", "grep", "read_attachment", "search_documents"])
      names.add(name);
  }
  if (capabilities.includes("write")) {
    for (const name of ["write_file", "edit_file", "delete"]) names.add(name);
    if (capabilities.includes("read")) names.add("publish_file");
  }
  if (capabilities.includes("shell")) names.add("execute");
  if (capabilities.includes("canvas")) names.add("canvas");
  if (delegates.length) {
    for (const name of ["task", "task_status", "task_cancel"]) names.add(name);
  }
  if (
    profile.plugins?.parts.some(({ part }) => part.kind === "skill") ||
    profile.card.available.some((ref) => ref.kind === "skill" && allowsComponent(ref, profile))
  ) {
    names.add("skill");
  }
  return tools.filter((tool) => names.has(tool.name));
}

/** McpManager помечает мутирующим любой метод без явного readOnlyHint. Не снимаем подтверждений. */
export function filterMcpTools(tools: readonly Tool[], profile: ResolvedProfile): Tool[] {
  if (isMain(profile)) return [...tools];
  const { capabilities } = profile.card.record.spec;
  return tools.filter((tool) =>
    capabilities.includes(tool.mutating || tool.requiresApproval ? "write" : "read"),
  );
}
