import type { AutomationGraph } from "@luna/protocol";
export type AuthorizedGraph = Pick<AutomationGraph, "nodes" | "edges">;
// Локальный SVG. Ни одного значения из конфигурации, ID, названия или подписи.
export async function renderMap(view: AuthorizedGraph): Promise<Uint8Array> {
  const ids = new Map(view.nodes.map((node, i) => [node.nodeId, i]));
  const height = 40 + view.nodes.length * 78;
  const paths = view.edges.map(({ from, to }, i) => {
    const a = ids.get(from.nodeId),
      b = ids.get(to.nodeId);
    if (a === undefined || b === undefined) return "";
    const y = 44 + a * 78,
      end = 55 + b * 78,
      x = 346 + (i % 8) * 12;
    return `<path d="M310 ${y} H${x} V${end} H310" fill="none" stroke="#22c55e" stroke-width="3" marker-end="url(#arrow)"/>`;
  });
  const titles = new Map([
    ["manual", "Вручную"],
    ["signal", "Сигнал"],
    ["notify", "Сообщение"],
    ["telegram", "Telegram"],
    ["schedule", "Расписание"],
    ["interval", "Интервал"],
    ["read", "Чтение"],
    ["write", "Запись"],
    ["if", "Условие"],
    ["delay", "Задержка"],
    ["model", "Модель"],
  ]);
  const nodes = view.nodes.map(
    (node, i) =>
      `<rect x="20" y="${20 + i * 78}" width="284" height="58" rx="10" fill="#1e293b"/><text x="42" y="${58 + i * 78}" font-size="26" fill="#f8fafc">${i + 1}. ${titles.get(node.type) ?? "Шаг"}</text>`,
  );
  return new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="460" height="${height}" viewBox="0 0 460 ${height}"><defs><marker id="arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill="#22c55e"/></marker></defs><rect width="460" height="${height}" fill="#0f172a"/>${nodes.join("")}${paths.join("")}</svg>`,
  );
}
