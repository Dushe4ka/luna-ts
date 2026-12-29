/** @jsxImportSource react */
import { Icon, type IconName } from "../../components/Icon.tsx";

const paths = {
  near: "M4 4h15v9H4zM9 13l3 8 2-4 5-1-10-3Z",
  dock: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM14 4v16",
  folder:
    "M2.5 18V6a2 2 0 0 1 2-2H9l2.5 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2ZM3 10h18",
  right: "m9 6 6 6-6 6",
  history: "M3 4v5h5M3.5 9a9 9 0 1 1 .4 7M12 7v5l3 2",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2",
  file: "M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 0v6h6M8 12h7m-7 4h5",
  bars: "M4 19h16M6 15V9m6 6V4m6 11v-3",
  table:
    "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm-1 5h18M3 14h18M9 9v11",
  bell: "M5 10a7 7 0 1 1 14 0v4l2 3H3l2-3v-4M9 20q3 3 6 0",
  flask: "M9 3h6m-5 0v7L4 19q-.8 2 2 2h12q2.8 0 2-2l-6-9V3M8 14h8",
  tg: "M3 10 20 3q2-1 1.4 1l-3 16q-.2 1-1.4.3L10 15l7-7-9 6-5-2q-2-1 0-2Z",
  dot: "M4 12h.2m7.8 0h.2m7.8 0h.2",
  repeat: "M4 11V8q0-3 3-3h13m-3-3 3 3-3 3M20 13v3q0 3-3 3H4m3-3-3 3 3 3",
  news: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3c-5 4-5 14 0 18 5-4 5-14 0-18",
  undo: "m9 5-6 6 6 6M3 11h11q7 0 7 7",
  list: "M4 6h.1m0 6H4m0 6h.1M9 6h11M9 12h11M9 18h11",
  spark: "M10 4c1 6 2 7 8 8-6 1-7 2-8 8-1-6-2-7-8-8 6-1 7-2 8-8ZM19 2v6m-3-3h6",
  minus: "M5 12h14",
  fit: "M9 4H4v5m11-5h5v5M9 20H4v-5m11 5h5v-5",
  redo: "m15 5 6 6-6 6M21 11H10q-7 0-7 7",
  save: "M5 3h12l4 4v13H3V3zM8 3v6h8V3M8 20v-6h8v6",
  branch: "M12 21v-5c0-7-8-3-8-11m-3 3 3-4 4 4m4 8c0-7 8-3 8-11m-4 3 4-4 3 4",
  star: "m12 3 2.8 5.9 6.5.9-4.7 4.6 1.1 6.5-5.7-3-5.7 3 1.1-6.5-4.7-4.6 6.5-.9z",
};

type SymbolName = keyof typeof paths | IconName;

export function Glyph({ name, size = 18 }: { name: SymbolName; size?: number }) {
  if (!(name in paths)) return <Icon name={name as IconName} size={size} />;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={name === "tg" ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={name === "dot" ? 3.2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name as keyof typeof paths]} />
    </svg>
  );
}

const symbols = new Map<string, SymbolName>([
  ["manual", "play"],
  ["file", "folder"],
  ["form", "tasks"],
  ["webhook", "news"],
  ["records", "table"],
  ["approval", "check"],
  ["Сигналы и сервисы", "news"],
  ["Задачи и даты", "tasks"],
  ["Списки и циклы", "repeat"],
  ["Текст", "edit"],
  ["table", "table"],
  ["csv", "table"],
  ["schedule", "calendar"],
  ["interval", "repeat"],
  ["delay", "clock"],
  ["wait", "clock"],
  ["web", "news"],
  ["rss", "news"],
  ["telegram", "tg"],
  ["loop", "repeat"],
  ["log", "journal"],
  ["Логика", "branch"],
  ["Сервисы", "news"],
  ["Уведомления", "bell"],
  ["Файлы", "file"],
  ["Данные", "table"],
  ["Мои плагины", "plugin"],
  ["MCP", "plugin"],
  ["Luna и ИИ", "spark"],
  ["Навыки", "spark"],
  ["События и время", "clock"],
]);

export function BlockIcon({
  type,
  category,
  size = 20,
}: {
  type: string;
  category?: string | undefined;
  size?: number;
}) {
  if (["model", "ai", "agent"].includes(type))
    return (
      <span
        className="ae-planet"
        aria-hidden="true"
        style={{ width: size * 1.3, height: size * 1.3 }}
      />
    );
  const name = symbols.get(type) ?? symbols.get(category ?? "") ?? "automation";
  const color =
    category === "Логика"
      ? "warning"
      : name === "spark" || name === "plugin" || category === "Сервисы"
        ? "ai"
        : ["file", "folder", "table", "calendar", "play", "repeat", "news"].includes(name)
          ? "success"
          : "accent";
  return (
    <span
      className="ae-symbol"
      data-color={color}
      data-symbol={name}
      aria-hidden="true"
      style={{ color: category ? `var(--${color})` : "inherit" }}
    >
      <Glyph name={name} size={size} />
    </span>
  );
}
