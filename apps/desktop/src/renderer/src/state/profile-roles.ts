const roles = new Map([
  ["main", "Ведущий"],
  ["fast", "быстрые задачи"],
  ["plan", "планирование"],
  ["vision", "изображения"],
  ["summarize", "сводки"],
  ["strong", "сложные задачи"],
]);

export function recipientRoles(value: string) {
  return value
    .split(", ")
    .map((role) => roles.get(role) ?? role.replace(/^delegate:/, "исполнитель "))
    .join(", ");
}
