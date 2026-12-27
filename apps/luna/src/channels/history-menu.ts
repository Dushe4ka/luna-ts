import { safeReply } from "./files.ts";
import {
  type Button,
  chatList,
  chats,
  history,
  historyRequest,
  maxPage,
  menu,
  pageSuffix,
  projects,
  shortTitle,
} from "./menu.ts";
import { type ChannelRoutes, type Grant, historyKey } from "./routes.ts";

const pageSize = 3;

function historyData(key: string, page: number, chatPage: number) {
  return `/history ${key}.${page}${pageSuffix(chatPage)}`;
}

// Привязываем первую кнопку к выбранному чату без чтения переписки.
export function historyButton(binding: string, grant: Grant, chatPage = 1): Button {
  return { ...history, data: historyData(historyKey(binding, grant), 1, chatPage) };
}

/** Только сама разметка истории может начинать строку с метки автора. */
function messageText(text: string) {
  return safeReply(text.trim())
    .replace(/\r\n?|[\u2028\u2029]/gu, "\n")
    .replace(/\n(?=[ \t]*(?:Вы|Луна) —)/gu, "\n› ");
}

function transcript(pairs: { body: string; result: string }[]) {
  // Оставляем место заголовку и всем парам до общей проверки safeReply в шлюзе.
  const budget = Math.floor(3000 / pairs.length);
  let clipped = false;
  const clip = (text: string, limit: number) => {
    if (text.length <= limit) return text;
    clipped = true;
    return `${text.slice(0, limit - 1).toWellFormed()}…`;
  };
  const lines = pairs.map(({ body, result }) => {
    const question = messageText(body);
    const answer = messageText(result);
    const half = Math.floor(budget / 2);
    const q = clip(question, budget - Math.min(half, answer.length));
    return `Вы — ${q}\nЛуна — ${clip(answer, budget - q.length)}`;
  });
  if (clipped) lines.push("Полный текст длинных сообщений доступен в Luna на компьютере.");
  return lines.join("\n\n");
}

export function showHistory(
  routes: ChannelRoutes,
  binding: string,
  arg: string,
  reply: (text: string, buttons: Button[], session?: string) => void,
) {
  const request = historyRequest(arg);
  const grant = routes.selected(binding)?.grant;
  if (!grant) return reply("Выберите проект или «Личное».", [projects, menu]);
  if (!grant.session) return reply("Выберите чат или напишите первое сообщение.", [chats, menu]);
  const stale = () => reply("История недоступна. Выберите чат заново.", [chats, projects, menu]);
  if (!request) return stale();
  const { page, chatPage, key } = request;
  const data = routes.history(binding, page, pageSize, key);
  if (!data || data.session !== grant.session || (key && data.key !== key)) return stale();
  const turn = (label: string, n: number): Button => ({
    label,
    data: historyData(data.key, n, chatPage),
    row: "paging",
  });
  const buttons: Button[] = [];
  if (data.more && page < maxPage) buttons.push(turn("‹ Раньше", page + 1));
  if (page > 1) buttons.push(turn("Новее ›", page - 1));
  if (page > 2) buttons.push(turn("К последним", 1));
  buttons.push(chatList(grant.version, chatPage), menu);
  const title = shortTitle(data.title, "Чат");
  const body = data.pairs.length
    ? transcript(data.pairs)
    : page > 1
      ? "Более ранних сообщений нет."
      : "Здесь пока нет завершённых ответов. Напишите сообщение.";
  reply(`История · ${title} · стр. ${page}\n\n${body}`, buttons, data.session);
}
