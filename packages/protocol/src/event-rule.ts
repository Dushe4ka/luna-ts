import { z } from "zod";

const clean = (value: string) =>
  !Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const field = (limit: number) => z.string().trim().min(1).max(limit).refine(clean);
const signalName = field(100);

/** Проверка формата. Разрешённость конечного адреса проверяет сетевой адаптер. */
function publicUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      /^https:\/\//i.test(value) &&
      url.hostname !== "localhost" &&
      !url.hostname.endsWith(".local") &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !Array.from(url.searchParams.keys()).some((k) =>
        /key|password|secret|token|auth|signature|^sig$/i.test(k),
      )
    );
  } catch {
    return false;
  }
}
const source = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("file"),
    folder: field(512).refine(
      (v) =>
        v === "." ||
        (!v.includes(":") &&
          v.split(/[/\\]/).every((part) => part !== "" && part !== ".." && part !== ".")),
    ),
    pattern: field(128)
      .refine((v) => !/[\\/:]/.test(v) && v !== "." && v !== "..")
      .default("*"),
    event: z.enum(["created", "changed", "deleted", "written"]),
    recursive: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("web"),
    url: field(2048).refine(publicUrl),
    mode: z.enum(["posts", "change"]),
  }),
  z.strictObject({ type: z.literal("signal"), name: signalName }),
]);
const condition = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("always") }),
  z.strictObject({ type: z.enum(["any", "all", "contains"]), text: field(512) }),
  z.strictObject({ type: z.literal("semantic"), text: field(512) }),
  z.strictObject({ type: z.literal("csv"), threshold: z.number().min(0).max(100) }),
]);
export const EventRule = z
  .strictObject({ type: z.literal("event"), source, condition, intervalSeconds: z.int() })
  .refine(
    ({ source: s, intervalSeconds: n }) =>
      s.type === "web"
        ? n >= 60 && n <= 604800
        : s.type === "file"
          ? n >= 10 && n <= 86400
          : n === 60,
    {
      path: ["intervalSeconds"],
      message: "Для файлов задайте от 10 секунд до суток, для сайтов от минуты до недели.",
    },
  )
  .refine(
    ({ source: s, condition: c }) =>
      c.type !== "csv" || (s.type === "file" && s.event !== "deleted"),
    { path: ["condition"], message: "Сравнение с планом требует доступную таблицу CSV." },
  )
  .refine(
    ({ condition: c }) =>
      (c.type !== "any" && c.type !== "all") ||
      (c.text.split(",").length <= 32 && c.text.split(",").every((word) => word.trim())),
    { path: ["condition"], message: "Перечислите от 1 до 32 значений через запятую." },
  );
export type EventRule = z.output<typeof EventRule>;

export const EventPreview = z.strictObject({
  status: z.enum(["match", "skip", "empty", "error"]),
  detail: z.string(),
  examples: z.array(z.string()).max(5),
});
export type EventPreview = z.output<typeof EventPreview>;

export const PlannerSignal = z.strictObject({
  name: signalName,
  id: field(128),
  text: z.string().trim().max(4096),
});
export type PlannerSignal = z.output<typeof PlannerSignal>;

export function describeEvent(rule: EventRule): string {
  const { source: s, condition: c } = rule;
  const what =
    s.type === "signal"
      ? s.name
      : s.type === "file"
        ? {
            created: "Новый файл",
            changed: "Изменён файл",
            written: "Новый или изменённый файл",
            deleted: "Удалён файл",
          }[s.event] +
          " · " +
          (s.folder === "." ? "" : `${s.folder}/`) +
          (s.recursive ? "**/" : "") +
          s.pattern
        : (s.mode === "posts" ? "Новые публикации" : "Изменения страницы") +
          " · " +
          new URL(s.url).host;
  if (c.type === "always") return what;
  if (c.type === "semantic") return `${what} · по смыслу «${c.text}»`;
  if (c.type === "csv") return `${what} · отставание > ${c.threshold}%`;
  return (
    what +
    " · " +
    { any: "любое из", all: "все слова", contains: "содержит" }[c.type] +
    " «" +
    c.text +
    "»"
  );
}
