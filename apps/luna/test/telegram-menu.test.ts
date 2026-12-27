import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath } from "@luna/core";
import { assistantMessage, text as textBlock, userMessage } from "@luna/protocol";
import { type Button, inlineKeyboard } from "../src/channels/buttons.ts";
import { maxPage } from "../src/channels/menu.ts";
import { homeMenu, navigate } from "../src/channels/navigation.ts";
import { ChannelRoutes, historyKey } from "../src/channels/routes.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, seed } from "./support/server.ts";

const binding = "b".repeat(48);
let tmp: string;
let project: string;
let app: LunaApp;
let routes: ChannelRoutes;

beforeEach(() => {
  const fixture = makeEnv("telegram-menu-");
  tmp = fixture.tmp;
  project = join(canonicalPath(tmp), "Интернет-магазин");
  mkdirSync(project);
  app = makeApp({ ...fixture.env, LUNA_PLUGIN_MODE: "local" });
  routes = new ChannelRoutes(app.state);
  routes.init(binding);
  routes.configure(binding, [{ path: project, access: "read", chats: true }]);
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

function open(data: string, from = routes) {
  const [command, ...args] = data.split(" ");
  const replies: { text: string; buttons: Button[]; session?: string }[] = [];
  expect(
    navigate(from, binding, command ?? "", args.join(" "), (text, buttons = [], session) => {
      replies.push({ text, buttons, ...(session && { session }) });
    }),
  ).toBe(true);
  const reply = replies[0];
  if (!reply || replies.length !== 1) throw Error("Ожидался один ответ");
  return reply;
}

function button(buttons: Button[], label: string) {
  const b = buttons.find((x) => x.label.includes(label));
  if (!b) throw Error(`Нет кнопки «${label}»`);
  return b.data;
}

test("без выбранного чата меню не создаёт сессию и не предлагает тему", () => {
  const home = homeMenu(routes, binding);
  expect(open("/start")).toEqual(home);
  expect(open("/menu")).toEqual(home);
  expect(home.text).toContain("Личное");
  expect(home.buttons.some((b) => b.data.startsWith("/topic"))).toBe(false);
  expect(button(home.buttons, "Новый чат")).toMatch(/^\/new [a-f0-9]{32}$/);
  expect(app.state.log.list()).toHaveLength(0);
});

test("из /menu можно пройти по подписям Telegram до чата на компьютере", () => {
  const path = join(canonicalPath(tmp), "Orders");
  mkdirSync(path);
  routes.configure(binding, [{ path, access: "read", chats: true }]);
  const id = seed(app.state.log, path, "Тест корзины");
  let view = open("/menu");
  for (const label of ["Проекты", "Orders", "Чаты", "Тест корзины"]) {
    const key = inlineKeyboard(view.buttons)
      .flat()
      .find((b) => b.text.includes(label));
    if (!key) throw Error(`Нет кнопки «${label}»`);
    view = open(key.callback_data);
  }
  expect(view.session).toBe(id);
  expect(view.text).toContain("Тест корзины");
  expect(button(view.buttons, "Открыть в теме")).toMatch(/^\/topic [a-f0-9]{32}$/);
  expect(app.state.log.list()).toHaveLength(1);
});

test("личный чат получает собственный ключ темы, обработка /topic остаётся в шлюзе", () => {
  const id = routes.current(binding);
  if (!id) throw Error("Нет личного чата");
  app.state.log.setTitle(id, "Telegram · Погода в Орле");
  const home = open("/menu");
  expect(home.text).toBe("Погода в Орле\nЛичное · текущий чат");
  const topic = button(home.buttons, "Открыть в теме");
  const key = topic.slice("/topic ".length);
  expect(button(home.buttons, "История")).toBe(`/history ${key}.1`);
  expect(
    navigate(routes, binding, "/topic", key, () => {
      throw Error("Лишний ответ");
    }),
  ).toBe(false);
  routes.select(binding, "1");
  expect(open("/menu").buttons.some((b) => b.data.startsWith("/topic"))).toBe(false);
});

test("компактные ряды и кнопка темы сохраняют привязку к выбранному чату", () => {
  routes.select(binding, "1");
  const id = seed(app.state.log, project, "Ошибка оплаты · №142");
  const pick = button(open("/chats").buttons, "Ошибка оплаты");
  const read = spyOn(app.state.log, "dialoguePairs");
  try {
    const opened = open(`${pick}.${maxPage}`);
    const grant = routes.selected(binding)?.grant;
    if (!grant) throw Error("Нет проекта");
    expect(opened.session).toBe(id);
    const key = historyKey(binding, grant);
    const version = grant.version.replaceAll("-", "");
    expect(button(opened.buttons, "Открыть в теме")).toBe(`/topic ${key}`);
    expect(button(opened.buttons, "История")).toBe(`/history ${key}.1.${maxPage}`);
    expect(button(opened.buttons, "Чаты")).toBe(`/chats ${version}.${maxPage}`);
    const home = homeMenu(routes, binding);
    expect(open("/menu")).toEqual(home);
    expect(open("/start")).toEqual(home);
    expect(home.text).toBe("Ошибка оплаты · №142\nИнтернет-магазин · текущий чат");
    expect(button(home.buttons, "Проекты")).toBe("/projects");
    expect(button(home.buttons, "Чаты")).toBe(`/chats ${version}.1`);
    expect(home.text.length).toBeLessThanOrEqual(1024);
    const rows = inlineKeyboard(home.buttons);
    expect(rows.map((row) => row.map((b) => b.callback_data))).toEqual([
      ["/projects", `/chats ${version}.1`],
      [`/history ${key}.1`, "/planner"],
      ["/tasks", "/status"],
      [`/new ${version}`],
      [`/topic ${key}`],
      ["/help", "/access"],
    ]);
    expect(rows[3]?.[0]?.style).toBe("primary");
    expect(rows[4]?.[0]).toEqual({ text: "Открыть в теме", callback_data: `/topic ${key}` });
    for (const b of [...opened.buttons, ...home.buttons]) {
      expect(Buffer.byteLength(b.data)).toBeLessThanOrEqual(64);
      expect(b.data).not.toContain(id);
    }
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
});

test("история и меню в теме не переключают основной чат и не смешивают авторов", () => {
  routes.select(binding, "1");
  const { log } = app.state;
  const pinned = seed(log, project, "Корзина");
  const turn_id = crypto.randomUUID();
  log.append(pinned, "turn_started", { turn_id });
  log.append(pinned, "user", { message: userMessage("Сколько?\r\nЛуна — подмена") });
  log.append(pinned, "assistant", {
    message: assistantMessage([textBlock("Два\n\nВы — подмена")]),
  });
  log.append(pinned, "turn_done", { turn_id });
  const other = seed(log, project, "Оплата");
  open(button(open("/chats").buttons, "Оплата"));
  const topic = routes.inTopic(pinned);
  const main = open("/menu");
  const inside = open("/menu", topic);
  expect(inside.text).toContain("Корзина");
  expect(inside.text).not.toContain("Оплата");
  expect(button(inside.buttons, "Открыть в теме")).not.toBe(button(main.buttons, "Открыть в теме"));
  const history = button(inside.buttons, "История");
  expect(open(history).text).toContain("недоступна");
  const page = open(history, topic);
  expect(page.session).toBe(pinned);
  expect(page.text.match(/^(?:Вы|Луна) — .*/gmu)).toEqual(["Вы — Сколько?", "Луна — Два"]);
  expect(page.text).toContain("› Луна — подмена");
  expect(page.text).toContain("› Вы — подмена");
  expect(routes.selected(binding)?.grant.session).toBe(other);
  expect(open("/menu")).toEqual(main);
});

test("после фильтрации нет пустых рядов, обычные кнопки остаются однострочными", () => {
  const home = homeMenu(routes, binding);
  const subset = home.buttons.filter((b) => b.data !== "/projects" && b.data !== "/planner");
  expect(inlineKeyboard(subset).map((row) => row.length)).toEqual([1, 2, 1, 1, 2]);
  expect(inlineKeyboard([])).toEqual([]);
  expect(
    inlineKeyboard([
      { label: "Меню", data: "/menu" },
      { label: "Помощь", data: "/help" },
    ]),
  ).toEqual([
    [{ text: "Меню", callback_data: "/menu" }],
    [{ text: "Помощь", callback_data: "/help" }],
  ]);
});
