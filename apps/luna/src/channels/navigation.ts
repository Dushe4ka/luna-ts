import type { ChannelControl } from "@luna/protocol";
import { historyButton, showHistory } from "./history-menu.ts";
import {
  accessButton,
  accessHint,
  type Button,
  chatList,
  chats,
  commandButtons,
  commandsButton,
  help,
  mainButtons,
  maxPage,
  menu,
  pageSuffix,
  projects,
  sessionCommandNames,
  shortTitle,
  taskButtons,
  trustedHelp,
} from "./menu.ts";
import { type ChannelRoutes, type Grant, historyKey, label } from "./routes.ts";

type Reply = (text: string, buttons?: Button[], session?: string) => void;
const pageSize = 6;

function newChat(version: string, label = "Новый чат"): Button {
  return { label, data: `/new ${version.replaceAll("-", "")}`, style: "primary" };
}

function topicButton(binding: string, grant: Grant): Button {
  return { label: "Открыть в теме", data: `/topic ${historyKey(binding, grant)}` };
}

function currentLocation(routes: ChannelRoutes, binding: string) {
  const current = routes.selected(binding);
  if (!current) return;
  const name = label(current.project);
  const project = current.project ? name : "Личное";
  const location = current.grant.session ? routes.location(binding) : undefined;
  const prefix = `${name} · `;
  const chat = location?.startsWith(prefix) ? location.slice(prefix.length) : undefined;
  return { grant: current.grant, project, chat };
}

/** Только данные выбранного чата. Открытие меню не создаёт сессию и не читает историю. */
export function homeMenu(
  routes: ChannelRoutes,
  binding: string,
  control: ChannelControl = routes.control?.(binding) ?? "limited",
): { text: string; buttons: Button[] } {
  const here = currentLocation(routes, binding);
  const trusted = control !== "limited";
  const grant = here?.grant;
  const title = here?.chat
    ? `${here.chat}\n${here.project} · текущий чат`
    : (here?.project ?? "Выберите проект или «Личное».");
  const buttons = mainButtons.flatMap((button) => {
    switch (button.data) {
      case "/chats":
        return grant ? [chatList(grant.version)] : [];
      case "/history":
        return grant ? [historyButton(binding, grant)] : [];
      case "/planner":
        return trusted ? [{ ...button, label: "Расписания" }, ...taskButtons] : [button];
      case "/new":
        return grant ? [newChat(grant.version, button.label)] : [];
      default:
        return [button];
    }
  });
  if (grant?.session) buttons.push(topicButton(binding, grant));
  if (trusted) buttons.push(commandsButton, accessButton);
  return { text: title, buttons };
}

function pager(prefix: string, page: number, more: boolean) {
  const buttons: Button[] = [];
  if (page > 1) buttons.push({ label: "‹ Назад", data: `${prefix}${page - 1}`, row: "paging" });
  if (more && page < maxPage)
    buttons.push({ label: "Дальше ›", data: `${prefix}${page + 1}`, row: "paging" });
  return buttons;
}

/** Avoid creating empty sessions while browsing. Page positions are never chat IDs. */
export function navigate(
  routes: ChannelRoutes,
  binding: string,
  command: string,
  arg: string,
  reply: Reply,
  control?: ChannelControl,
) {
  const all = () => routes.mode?.(binding) === "all";
  const mode = () => control ?? routes.control?.(binding) ?? "limited";
  if (command === "/start" || command === "/menu") {
    const { text, buttons } = homeMenu(routes, binding, control);
    reply(text, buttons);
  } else if (command === "/help") {
    const value = mode();
    if (value !== "limited") {
      const grant = routes.selected(binding)?.grant;
      const buttons = grant?.session ? [...commandButtons] : chooseChat(grant);
      const hint = grant?.session ? "" : "\n\nСначала выберите чат или начните новый.";
      reply(`${trustedHelp(value)}${hint}\n\n${accessHint(all())}`, buttons);
    } else reply(`${help}\n\n${accessHint(all())}`, [menu, projects, chats]);
  } else if (sessionCommandNames.has(command) && mode() !== "limited") {
    const grant = routes.selected(binding)?.grant;
    if (grant?.session) return false;
    reply("Сначала выберите чат или начните новый.", chooseChat(grant));
  } else if (command === "/history") {
    showHistory(routes, binding, arg, reply);
  } else if (command === "/projects") {
    const list = routes.list(binding);
    const page = Number(arg || "1");
    const pages = Math.max(1, Math.ceil(list.length / pageSize));
    if ((arg && !/^[1-9]\d{0,6}$/.test(arg)) || page > pages || page > maxPage) {
      reply("Откройте список проектов заново.", [projects]);
      return true;
    }
    const current = routes.selected(binding);
    const rows = list.slice((page - 1) * pageSize, page * pageSize);
    const buttons = rows.map(({ index, name, p }) => ({
      label: `${current?.grant.version === p.version ? "✓ " : ""}${index}. ${name}`,
      data: `/project #${p.version}${pageSuffix(page)}`,
    }));
    const full = all();
    const heading = full ? "Все проекты и чаты" : "Выбранные проекты";
    const hint = list.some(({ index }) => index > 0)
      ? page === 1
        ? "Выберите проект или «Личное»."
        : "Выберите проект."
      : full
        ? "Доверенные проекты появятся здесь автоматически."
        : "Чтобы добавить проект, откройте настройки Telegram в Luna на компьютере.";
    reply(`${heading}${pages > 1 ? ` · ${page} из ${pages}` : ""}\n\n${hint}`, [
      ...buttons,
      ...pager("/projects ", page, page < pages),
      menu,
    ]);
  } else if (command === "/project") {
    const match = /^(#[a-f0-9-]+)\.([1-9]\d{0,6})$/.exec(arg);
    const page = Number(match?.[2] ?? 1);
    const here =
      page <= maxPage &&
      routes.select(binding, match?.[1] ?? arg) &&
      currentLocation(routes, binding);
    if (!here) reply("Проект недоступен. Выберите его из актуального списка.", [projects]);
    else {
      const title = here.chat ? `${here.project} · ${here.chat}` : here.project;
      reply(`${title}\n\nМожно написать задачу или выбрать чат.`, [
        chatList(here.grant.version),
        newChat(here.grant.version),
        page > 1 ? { ...projects, data: `/projects ${page}` } : projects,
        menu,
      ]);
    }
  } else if (command === "/chats") {
    const scoped = /^([a-f0-9]{32})\.([1-9]\d{0,6})$/.exec(arg);
    if (arg && !/^[1-9]\d{0,6}$/.test(arg) && !scoped) {
      reply("Откройте список чатов заново.", [chats, projects, menu]);
      return true;
    }
    if (scoped && scoped[1] !== routes.selected(binding)?.grant.version.replaceAll("-", "")) {
      reply("Проект изменился. Откройте актуальный список.", [projects, menu]);
      return true;
    }
    const page = Number(scoped?.[2] ?? (arg || "1"));
    const list = page <= maxPage ? routes.chats(binding, page, pageSize) : undefined;
    if (!list) reply("Список недоступен. Выберите проект заново.", [projects]);
    else {
      const key = list.grant.version.replaceAll("-", "");
      const hint =
        list.grant.chatVersion || all()
          ? ""
          : list.project
            ? "Для чатов с компьютера включите «Чаты проекта» в настройках Telegram в Luna."
            : "В «Личном» доступны только чаты бота. Личные чаты с компьютера скрыты.";
      const title = list.chats.length
        ? "Выберите чат"
        : page > 1
          ? "Больше чатов нет"
          : "Здесь пока нет чатов";
      const buttons = list.chats.map(({ title, active, key }, i) => ({
        label: `${active ? "✓ " : ""}${(page - 1) * pageSize + i + 1}. ${shortTitle(title, "Чат", 34)}`,
        data: `/chat ${key}${pageSuffix(page)}`,
      }));
      const name = list.project ? label(list.project) : "Личное";
      const position = page > 1 || list.more ? ` · стр. ${page}` : "";
      reply([`${title} · ${name}${position}`, hint].filter(Boolean).join("\n\n"), [
        ...buttons,
        ...pager(`/chats ${key}.`, page, list.more),
        newChat(key),
        projects,
        menu,
      ]);
    }
  } else if (command === "/chat") {
    const match = /^([a-f0-9]{32}\.[a-f0-9]{16})(?:\.([1-9]\d{0,6}))?$/i.exec(arg);
    const page = Number(match?.[2] ?? 1);
    const selected = match?.[1] && page <= maxPage && routes.choose(binding, match[1]);
    const grant = selected && routes.selected(binding)?.grant;
    if (!selected || !grant || grant.session !== selected.info.id)
      reply("Чат больше недоступен. Проверьте выбранный проект и откройте список заново.", [
        chats,
        projects,
      ]);
    else
      reply(
        `Открыт чат «${routes.title(selected.info)}»\n${selected.scope.project ? label(selected.scope.project) : "Личное"}\n\n${
          selected.scope.shared
            ? "Продолжим с учётом последних сообщений. Переписка сохранится и на компьютере."
            : "Напишите сообщение."
        }`,
        [
          historyButton(binding, grant, page),
          topicButton(binding, grant),
          chatList(grant.version, page),
          menu,
        ],
        selected.info.id,
      );
  } else return false;
  return true;
}

function chooseChat(grant?: Grant): Button[] {
  return grant
    ? [chatList(grant.version), newChat(grant.version), projects, menu]
    : [projects, menu];
}
