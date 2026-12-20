/** @jsxImportSource react */
// Шаги инструментов, свёрнутые в одну строку «прочитала 3 файла, изменила 2 · показать шаги»;
// разворот — список шагов с деталью и длительностью.
import type { Item } from "@luna/react";
import { memo, type ReactNode, useId, useState } from "react";
import { modelErrorText } from "../lib/model-error.ts";
import { Icon } from "./Icon.tsx";

export type ToolItem = Extract<Item, { kind: "tool" }>;

type Kind = "read" | "search" | "edit" | "exec" | "other";

const KIND_OF: Readonly<Record<string, Kind>> = {
  read_file: "read",
  ls: "search",
  glob: "search",
  grep: "search",
  edit_file: "edit",
  write_file: "edit",
  delete: "edit",
  execute: "exec",
};

const kindOf = (name: string): Kind => KIND_OF[name] ?? "other";

/** Русское множественное число: `forms` — для 1, 2–4 и 5+. */
export function plural(n: number, forms: readonly [string, string, string]): string {
  const tens = n % 100;
  const ones = n % 10;
  if (ones === 1 && tens !== 11) return forms[0];
  if (ones >= 2 && ones <= 4 && (tens < 12 || tens > 14)) return forms[1];
  return forms[2];
}

/** Готовые шаги по видам, в порядке подписи. */
const DONE: ReadonlyArray<[Kind, (n: number) => string]> = [
  ["read", (n) => `прочитала ${n} ${plural(n, ["файл", "файла", "файлов"])}`],
  ["search", (n) => `искала ${n} ${plural(n, ["раз", "раза", "раз"])}`],
  ["edit", (n) => `изменила ${n}`],
  ["exec", (n) => `выполнила ${n} ${plural(n, ["команду", "команды", "команд"])}`],
  ["other", (n) => `ещё ${n} ${plural(n, ["шаг", "шага", "шагов"])}`],
];

/** Что делает идущий шаг. */
const RUNNING: Readonly<Record<Kind, string>> = {
  read: "читает файл…",
  search: "ищет…",
  edit: "меняет файл…",
  exec: "выполняет команду…",
  other: "работает…",
};

/** Подпись свёрнутых шагов: что сделано, что идёт сейчас, сколько с ошибкой. */
export function stepsSummary(items: readonly ToolItem[]): string {
  const counts = new Map<Kind, number>();
  let failed = 0;
  let running: ToolItem | undefined;
  for (const item of items) {
    if (item.status === "running") {
      running = item;
      continue;
    }
    const kind = kindOf(item.name);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (item.status === "failed") failed += 1;
  }
  const parts = DONE.flatMap(([kind, say]) => {
    const n = counts.get(kind) ?? 0;
    return n > 0 ? [say(n)] : [];
  });
  if (running !== undefined) parts.push(RUNNING[kindOf(running.name)]);
  const text = parts.join(", ");
  return failed > 0 ? `${text} · ${failed} с ошибкой` : text;
}

/** Длительность шага: «0,3 с». */
export function formatDuration(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1).replace(".", ",")} с`;
}

const STATUS_TEXT: Readonly<Record<ToolItem["status"], string>> = {
  running: "идёт",
  ok: "готово",
  failed: "ошибка",
};

function stepDetail(item: ToolItem): string {
  if (item.name !== "task" || item.status !== "failed") return item.detail;
  if (item.detail === "прервано" || item.detail === "task cancelled by the user") return "Прервано";
  // В истории renderResult включает исходное исключение после имени субагента.
  const reason = item.detail.replace(/^subagent .+? failed: /, "");
  return modelErrorText(reason) ?? "Ошибка субагента. Проверьте его чат.";
}

function Step({ item }: { item: ToolItem }) {
  const detail = stepDetail(item);
  const duration =
    item.startedAt !== undefined && item.finishedAt !== undefined
      ? formatDuration(item.finishedAt - item.startedAt)
      : "";
  return (
    <li className={`step step--${item.status}`}>
      <span className="step__mark" aria-hidden="true">
        {item.status === "running" ? (
          <span className="step__pulse" />
        ) : (
          <Icon name={item.status === "ok" ? "check" : "alert"} size={14} />
        )}
      </span>
      <span className="visually-hidden">{`${STATUS_TEXT[item.status]}: `}</span>
      <span className="step__name">{item.name}</span>
      {item.preview !== "" && <span className="step__arg">{item.preview}</span>}
      {detail !== "" && <span className="step__detail">{detail}</span>}
      {duration !== "" && <span className="step__time">{duration}</span>}
    </li>
  );
}

export const ToolSummary = memo(function ToolSummary({
  items,
}: {
  items: readonly ToolItem[];
}): ReactNode {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const running = items.some((i) => i.status === "running");
  const failed = items.some((i) => i.status === "failed");
  const tone = running ? "running" : failed ? "failed" : "ok";
  return (
    <div className="steps">
      <div className={`steps__line steps__line--${tone}`}>
        <span className="steps__mark" aria-hidden="true">
          {running ? (
            <span className="step__pulse" />
          ) : (
            <Icon name={failed ? "alert" : "check"} size={14} />
          )}
        </span>
        <span className="steps__text">{stepsSummary(items)}</span>
        <span className="steps__sep" aria-hidden="true">
          ·
        </span>
        <button
          type="button"
          className="link steps__toggle"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "скрыть шаги" : "показать шаги"}
        </button>
      </div>
      {open && (
        <ul id={listId} className="steps__list" aria-label="Шаги">
          {items.map((item) => (
            <Step key={item.id} item={item} />
          ))}
        </ul>
      )}
    </div>
  );
});
