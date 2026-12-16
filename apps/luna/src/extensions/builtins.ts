import type { ExtensionItem } from "@luna/protocol";
import { builtinSkills } from "./builtin-skills.ts";
import { switches } from "./switches.ts";

export const builtinMcp = [
  {
    name: "luna-wireshark",
    title: "Wireshark · сводка CSV",
    description:
      "Статистика протоколов, размеров и времени по тексту таблицы, экспортированной из Wireshark. Без захвата трафика.",
  },
  {
    name: "luna-ida",
    title: "IDA Pro · инвентаризация",
    description:
      "Сводка по выгруженному списку функций с именами и размерами. Без подключения к открытой базе IDA.",
  },
  {
    name: "luna-stats",
    title: "Описательная статистика",
    description: "Рассчитывает показатели по переданному ряду чисел локально.",
  },
];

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
    ...builtinMcp.map((m) => ({ ...m, kind: "mcp" as const })),
  ].map((entry) => ({
    ...entry,
    enabled: enabled({ ...entry, scope: "builtin" }),
    shadowed: items.some((i) => i.kind === entry.kind && i.name === entry.name),
    status: undefined as ExtensionItem["status"],
  }));
}
