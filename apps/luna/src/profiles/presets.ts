import type { ProfileRecord, ProfileSpec } from "@luna/protocol";

function preset(
  id: string,
  name: string,
  instructions: string,
  capabilities: ProfileSpec["capabilities"],
): ProfileRecord {
  return {
    ref: { id, scope: "builtin" },
    revision: "1",
    spec: {
      name,
      instructions,
      capabilities,
      target: "inherit",
      components: [],
      plugins: [],
      delegates: [],
    },
  };
}

/** Каждый вызов возвращает независимые шаблоны. Права main вычисляются при просмотре. */
export function builtins(): readonly ProfileRecord[] {
  return [
    preset("main", "Основной", "", ["read", "write", "shell", "canvas"]),
    preset(
      "analyst",
      "Аналитик",
      "Сравни данные, отдели факты от предположений. Укажи источники, листы и строки, опиши пробелы в данных.",
      ["read"],
    ),
    preset(
      "developer",
      "Разработчик",
      "Изучи проект, внеси только нужные изменения, проверь их и опиши результат и ограничения проверки.",
      ["read", "write", "shell", "canvas"],
    ),
    preset(
      "reviewer",
      "Ревьюер",
      "Проверь работу. Сначала перечисли проблемы по важности, укажи файлы, строки и последствия. Предложи проверку.",
      ["read"],
    ),
  ];
}
