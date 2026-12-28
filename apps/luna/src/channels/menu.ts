import type { ModelEvent } from "@luna/core";
import type { ChannelControl } from "@luna/protocol";
import type { Button } from "./buttons.ts";
import { safeReply } from "./files.ts";

export { type Button, inlineKeyboard } from "./buttons.ts";

/** One list for Telegram's command picker and the plain-text /help fallback. */
export const botCommands = [
  { command: "menu", description: "Меню Luna" },
  { command: "projects", description: "Выбрать проект или «Личное»" },
  { command: "chats", description: "Продолжить чат" },
  { command: "history", description: "Показать историю текущего чата" },
  { command: "topic", description: "Открыть текущий чат в теме" },
  { command: "new", description: "Начать новый чат" },
  { command: "tasks", description: "Текущие задачи" },
  { command: "stop", description: "Остановить задачу" },
  { command: "planner", description: "Напоминания и расписания" },
  { command: "status", description: "Где я и что сделано" },
  { command: "help", description: "Как пользоваться ботом" },
];

const sessionCommands = [
  { command: "profile", description: "Профиль этого чата" },
  { command: "model", description: "Модель этого чата" },
  { command: "plugins", description: "Доступные плагины" },
  { command: "skills", description: "Навыки профиля" },
  { command: "mcp", description: "Серверы MCP профиля" },
  { command: "agents", description: "Доступные исполнители" },
  { command: "tools", description: "Инструменты текущего агента" },
  { command: "branches", description: "Ветки этого диалога" },
  { command: "fork", description: "Начать ветку диалога" },
  { command: "edit", description: "Изменить вопрос в новой версии чата" },
  { command: "usage", description: "Расход токенов в этом чате" },
  { command: "context", description: "Что закреплено в чате" },
];

export const sessionCommandNames = new Set(sessionCommands.map(({ command }) => `/${command}`));

/** Регистрируются только для владельца в режиме управления чатами. */
export const trustedBotCommands = [
  ...botCommands,
  { command: "agent", description: "Активные исполнители чата" },
  { command: "access", description: "Подтверждение действий в этом чате" },
  { command: "find", description: "Найти проект или чат по названию" },
  { command: "steer", description: "Передать уточнение во время работы" },
  { command: "watch", description: "Получить итог текущей задачи" },
  { command: "unwatch", description: "Отменить уведомление об итоге" },
  ...sessionCommands,
];

export function commandsFor(control?: ChannelControl) {
  return control === "session" || control === "ask" || control === "full"
    ? trustedBotCommands
    : botCommands;
}

export const automationsButton: Button = { label: "Автоматизации", data: "/automations" };
export const menu: Button = { label: "‹ Меню", data: "/menu", row: "browse" };
export const projects: Button = { label: "📁 Проекты", data: "/projects", row: "browse" };
export const chats: Button = { label: "💬 Чаты", data: "/chats", row: "browse" };
export const history: Button = { label: "🕘 История", data: "/history", row: "actions" };
export const accessButton: Button = { label: "Доступ", data: "/access", row: "actions" };
export const queueButton: Button = { label: "Очередь компьютера", data: "/queue", row: "actions" };
export const commandsButton: Button = { label: "Команды чата", data: "/help", row: "actions" };
export const taskButtons: Button[] = [
  { label: "Задачи", data: "/tasks", row: "actions" },
  { label: "Статус", data: "/status", row: "actions" },
];
export const commandButtons: Button[] = [
  ...taskButtons,
  accessButton,
  { label: "Профиль", data: "/profile", row: "browse" },
  { label: "Модель", data: "/model", row: "browse" },
  { label: "Навыки", data: "/skills", row: "browse" },
  { label: "Плагины", data: "/plugins", row: "browse" },
  { label: "Серверы MCP", data: "/mcp", row: "browse" },
  { label: "Исполнители", data: "/agents", row: "browse" },
  { label: "Ветки чата", data: "/branches", row: "browse" },
  { label: "В работе", data: "/agent", row: "browse" },
  menu,
];

export function chatList(version: string, page = 1) {
  return { ...chats, data: `/chats ${version.replaceAll("-", "")}.${page}` };
}

export const maxPage = 1_000_000;

export function pageSuffix(page: number) {
  return page > 1 ? `.${page}` : "";
}

/** Номер страницы чатов в конце нужен для возврата к исходному списку. */
export function historyRequest(arg: string) {
  const match = /^([a-f0-9]{32})\.([1-9]\d{0,6})(?:\.([1-9]\d{0,6}))?$/.exec(arg);
  if (arg && !match) return;
  const page = Number(match?.[2] ?? 1);
  const chatPage = Number(match?.[3] ?? 1);
  if (page > maxPage || chatPage > maxPage) return;
  return { page, chatPage, key: match?.[1] };
}

export const mainButtons: Button[] = [
  projects,
  chats,
  history,
  { label: "⏰ Задачи", data: "/planner", row: "actions" },
  { label: "＋ Новый чат", data: "/new", style: "primary" },
];

export const help = [
  "Напишите задачу или выберите команду.",
  "",
  ...botCommands.map(({ command, description }) => `/${command} — ${description}`),
  "",
  "Выберите проект в /projects или отправьте /project 1. Чтобы вернуться в «Личное», отправьте /project 0.",
  "Выберите чат в /chats. Чтобы увидеть переписку, нажмите «История» или отправьте /history. Каждую правку нужно подтвердить отдельно.",
].join("\n");

export function trustedHelp(control: "ask" | "full" | "session") {
  return [
    control === "session"
      ? "Команды Luna"
      : control === "ask"
        ? "Управление с подтверждением"
        : "Полное управление",
    "",
    "Чаты",
    "/menu · /projects · /chats · /new",
    "/find название — поиск проектов и чатов",
    "/history — показать переписку",
    "/topic — открыть чат в теме",
    "/branches — ветки · /fork — создать · /edit — изменить вопрос",
    "",
    "Работа",
    "/tasks — задачи · /status — результат",
    "/agent — исполнители чата",
    "/steer текст — уточнить задачу",
    "/stop — остановить задачу",
    "/watch — получить итог · /unwatch — отключить",
    "/planner — напоминания и расписания",
    "",
    "Настройки чата",
    "/access — подтверждение действий",
    "/profile — профиль · /model — модель",
    "/skills · /plugins · /mcp · /agents · /tools",
    "/context — закреплённые файлы · /usage — расход",
    "",
    "Для изменений нужны права на правки и доступ к чатам проекта.",
  ].join("\n");
}

export function accessHint(all: boolean) {
  return all
    ? "Все проекты и чаты\nДоступны текущие и будущие доверенные проекты и чаты, включая «Личное». Ограничить доступ можно в Luna на компьютере в разделе «Настройки → Telegram»."
    : "Выбранные проекты\nВ «Личном» доступны только чаты бота. Чтобы открыть переписку проекта с компьютера, включите «Чаты проекта» в Luna в разделе «Настройки → Telegram».";
}

export function shortTitle(value: string, fallback: string, length = 42) {
  const clean = value
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!clean || safeReply(clean) !== clean) return fallback;
  const chars = Array.from(clean);
  return chars.length > length ? `${chars.slice(0, length - 1).join("")}…` : clean;
}

/** Labels from older builds are transport metadata, never part of a model reply. */
export function cleanAnswer(text: string, project: string | null) {
  const names = new Set(["Личное", project]);
  let result = text.trim();
  for (;;) {
    const first = /^([^\r\n]+?) · №\d+\s*?\r?\n/u.exec(result);
    if (!first || !names.has(first[1] ?? "")) return result;
    result = result.slice(first[0].length).trimStart();
  }
}

/** Drop only complete legacy headers, even when split across provider chunks.
 * Release the very first ordinary token immediately. */
export async function* cleanStream(
  events: AsyncIterable<ModelEvent>,
  project: string | null,
): AsyncGenerator<ModelEvent> {
  const labels = ["Личное", project].filter(Boolean).map((name) => `${name} · №`);
  let prefix = "";
  let reading = true;
  for await (const event of events) {
    if (reading && event.type === "text_delta") {
      prefix += event.text;
      for (;;) {
        const text = prefix.trimStart();
        const label = labels.find((s) => text.startsWith(s));
        if (label) {
          const complete = /^\d+[ \t]*\r?\n/.exec(text.slice(label.length));
          if (complete) {
            prefix = text.slice(label.length + complete[0].length);
            continue;
          }
        }
        if (
          prefix.length < 256 &&
          (labels.some((s) => s.startsWith(text)) ||
            (label && /^\d*[ \t]*\r?$/.test(text.slice(label.length))))
        )
          break;
        reading = false;
        yield { type: "text_delta", text: prefix };
        prefix = "";
        break;
      }
      continue;
    }
    if (prefix && (event.type === "stop" || event.type === "tool_call_start")) {
      yield { type: "text_delta", text: prefix };
      prefix = "";
      reading = false;
    }
    yield event;
  }
  if (prefix) yield { type: "text_delta", text: prefix };
}
