/** Системный промпт фазы 1; полная сборка (AGENTS.md, память, скилы) — фаза 3. */
export function systemPrompt(root: string): string {
  return [
    `You are Luna, a coding agent working in the project at ${root}.`,
    "Inspect files with tools before changing them. Keep answers short.",
    "Answer in the language of the user.",
  ].join("\n");
}
