import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, FakeProvider, ProjectIndex, toAbsPath } from "@luna/core";
import { userMessage } from "@luna/protocol";
import { safeReply } from "../src/channels/files.ts";
import { type Button, botCommands } from "../src/channels/menu.ts";
import { navigate } from "../src/channels/navigation.ts";
import { ChannelRoutes, historyKey } from "../src/channels/routes.ts";
import { privateMessage } from "../src/channels/telegram-api.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, makeApp, makeEnv, seed } from "./support/server.ts";

const binding = "a".repeat(48);
let tmp: string;
let project: string;
let app: LunaApp;
let routes: ChannelRoutes;

beforeEach(() => {
  const fixture = makeEnv("telegram-navigation-");
  tmp = fixture.tmp;
  project = join(canonicalPath(tmp), "Магазин");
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

function callback(data: string, actual = data) {
  return privateMessage(
    {
      callback_query: {
        id: "cb",
        data,
        from: { id: 42 },
        message: {
          message_id: 2,
          from: { id: 123, is_bot: true },
          chat: { type: "private", id: 42 },
          reply_markup: { inline_keyboard: [[{ callback_data: actual }]] },
        },
      },
    },
    { token: "123:fake", id: 123, bot: "test_bot", enabled: true },
  );
}

function open(data: string) {
  const [command, ...args] = data.split(" ");
  const replies: { text: string; buttons: Button[]; session: string | undefined }[] = [];
  expect(
    navigate(routes, binding, command ?? "", args.join(" "), (text, buttons = [], session) => {
      replies.push({ text, buttons, session });
    }),
  ).toBe(true);
  const reply = replies[0];
  if (!reply || replies.length !== 1) throw Error("Ожидалось одно сообщение");
  expect(safeReply(reply.text)).toBe(reply.text);
  for (const button of reply.buttons) {
    expect(Buffer.byteLength(button.data)).toBeLessThanOrEqual(64);
    if (button.data !== "/planner") expect(callback(button.data)?.callback?.keyboard).toBe("menu");
  }
  const button = (label: string) => {
    const item = reply.buttons.find((b) => b.label.includes(label));
    if (!item) throw Error(`Нет кнопки «${label}»`);
    return item.data;
  };
  return { ...reply, button };
}

function record(id: string, body: string, result: string, hidden = false) {
  const { log } = app.state;
  const turn_id = crypto.randomUUID();
  log.append(id, "turn_started", { turn_id, hidden });
  log.append(id, "user", { message: userMessage(body), model_message: userMessage("ВЛОЖЕНИЕ") });
  log.append(id, "assistant", { message: FakeProvider.text(result) });
  log.append(id, "turn_done", { turn_id });
}

test("история доступна из меню, справки и чата только по запросу", () => {
  expect(botCommands.map((c) => c.command)).toContain("history");
  expect(open("/help").text).toContain("/history");
  open("/project 1");
  expect(open("/history").text).toContain("Выберите чат");
  expect(app.state.log.list()).toHaveLength(0);
  const id = seed(app.state.log, project, "Заказы");
  record(id, "Какой итог?", "Доставлено 82");
  record(id, "СКРЫТО", "НЕ ПЕРЕСЫЛАТЬ", true);
  record(id, "<attached:readme>ФАЙЛ", "СЛУЖЕБНОЕ");
  record(id, "password=fake-only", "Путь /tmp/private/test.txt");
  const read = spyOn(app.state.log, "dialoguePairs");
  const chosen = open(open("/chats").button("Заказы"));
  const menu = open("/menu");
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
  const grant = routes.selected(binding)?.grant;
  if (!grant) throw Error("Проект не выбран");
  for (const view of [chosen, menu]) {
    expect(view.text).not.toContain("Доставлено");
    expect(view.button("История")).toBe(`/history ${historyKey(binding, grant)}.1`);
    const page = open(view.button("История"));
    expect(page.session).toBe(id);
    expect(page.text).toContain("Заказы");
    expect(page.text).toContain("Какой итог?");
    expect(page.text).toContain("Доставлено 82");
    expect(page.text).not.toMatch(/СКРЫТО|ПЕРЕСЫЛАТЬ|ВЛОЖЕНИЕ|ФАЙЛ|СЛУЖЕБНОЕ|fake-only|private/);
    expect(page.text).toBe(open("/history").text);
  }
});

test("листание от свежих пар к старым сохраняет порядок и страницу списка чатов", () => {
  open("/project 1");
  for (let i = 1; i <= 8; i++) seed(app.state.log, project, `Чат ${i}`);
  const second = open(open("/chats").button("Дальше"));
  const chosen = open(second.button("7. "));
  const id = chosen.session;
  if (!id) throw Error("Чат не выбран");
  for (let i = 1; i <= 7; i++) record(id, `Вопрос ${i}`, `Ответ ${i}`);
  const newest = open(chosen.button("История"));
  expect(newest.text).toMatch(/Вопрос 5.*Ответ 5.*Вопрос 6.*Ответ 6.*Вопрос 7.*Ответ 7/s);
  expect(newest.text).not.toContain("Вопрос 4");
  const middle = open(newest.button("Раньше"));
  expect(middle.text).toMatch(/Вопрос 2.*Вопрос 3.*Вопрос 4/s);
  expect(open(middle.button("Новее")).text).toBe(newest.text);
  const oldest = open(middle.button("Раньше"));
  expect(oldest.text).toContain("Вопрос 1");
  expect(oldest.buttons.some((b) => b.label === "Раньше")).toBe(false);
  expect(oldest.button("Чаты")).toBe(chosen.button("Чаты"));
  expect(oldest.button("Чаты")).toEndWith(".2");
  expect(open(oldest.button("К последним")).text).toBe(newest.text);
});

test("в all без проектов открывается «Личное», новый пустой проект доступен без новой привязки", () => {
  routes.configure(binding, [], "all");
  const list = open("/projects");
  expect(list.text).toContain("Все проекты и чаты");
  expect(list.text).not.toContain("добавить проект");
  expect(open(list.button("Личное")).text).toContain("Личное");
  expect(open("/help").text).toContain("будущие");
  expect(open("/chats").text).not.toContain("Чаты проекта");
  const index = new ProjectIndex(dbPath(app.state.env));
  try {
    index.trust(toAbsPath(project));
  } finally {
    index.close();
  }
  const next = open(open("/projects").button("Магазин"));
  const empty = open(next.button("Чаты"));
  expect(empty.text).toContain("Здесь пока нет чатов");
  expect(empty.text).not.toContain("включите");
  expect(empty.button("Новый чат")).toStartWith("/new ");
  expect(open("/history").text).toContain("Выберите чат");
  expect(app.state.log.list()).toHaveLength(0);
  const id = routes.current(binding, true);
  const history = open(open("/menu").button("История"));
  expect(history.text).toContain("пока нет");
  expect(history.session).toBe(id);
  expect(app.state.log.list()).toHaveLength(1);
});

test("длинный список проектов возвращается к странице выбора, личный раздел остаётся первым", () => {
  const projects = Array.from({ length: 7 }, (_, i) => {
    const path = join(canonicalPath(tmp), `Отдел ${i + 1}`);
    mkdirSync(path);
    return { path, access: "read" as const };
  });
  routes.configure(binding, projects);
  const first = open("/projects");
  expect(first.buttons[0]?.label).toContain("0. Личное");
  const next = open(first.button("Дальше"));
  expect(next.text).toContain("2 из 2");
  const selected = open(next.button("Отдел 7"));
  expect(open(selected.button("Чаты")).text).toContain("Чаты проекта");
  const back = open(selected.button("Проекты"));
  expect(back.buttons.some((b) => b.label === "✓ 7. Отдел 7")).toBe(true);
  expect(open(back.button("Назад")).text).toBe(first.text);
  expect(open("/projects 0").text).toContain("заново");
  expect(open("/projects 1e1").text).toContain("заново");
});

test("личные чаты с компьютера доступны только в all, после ограничения остаётся чат бота", () => {
  const personal = routes.selected(binding)?.grant;
  if (!personal) throw Error("Нет личного раздела");
  const id = seed(app.state.log, personal.path, "Путешествие");
  record(id, "Куда?", "К морю");
  const phone = routes.current(binding);
  if (!phone) throw Error("Нет чата бота");
  app.state.log.setTitle(phone, "Telegram · Вопросы");
  app.state.log.append(phone, "user", { message: userMessage("Вопросы") });
  expect(open("/chats").text).toContain("только чаты бота");
  expect(open("/help").text).toContain("Выбранные проекты");
  routes.configure(binding, [], "all");
  const chosen = open(open("/chats").button("Путешествие"));
  const history = chosen.button("История");
  expect(open(history).text).toContain("К морю");
  routes.configure(binding, [], "selected");
  expect(open("/projects").text).toContain("Выбранные проекты");
  expect(JSON.stringify(open("/chats"))).not.toContain("Путешествие");
  expect(open(open("/chats").button("Вопросы")).session).toBe(phone);
  expect(open(history).text).not.toContain("К морю");
  expect(open("/history").text).toContain("пока нет");
});

test("устаревшие кнопки не показывают другой чат и не меняют выбор", () => {
  open("/project 1");
  const id = seed(app.state.log, project, "Первый");
  for (let i = 1; i <= 4; i++) record(id, "Вопрос", "Ответ А");
  record(seed(app.state.log, project, "Второй"), "Вопрос", "Ответ Б");
  const first = open(open("/chats").button("Первый")).button("История");
  const older = open(first).button("Раньше");
  open(open("/chats").button("Второй"));
  const read = spyOn(app.state.log, "dialoguePairs");
  for (const data of [first, older, "/history 2", `/history ${"a".repeat(32)}.1`]) {
    expect(open(data).text).toContain("недоступна");
  }
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
  expect(open("/history").text).toContain("Ответ Б");
  expect(callback(older, first)).toBeNull();
  for (const bad of ["0", "01", "-1", "1e2", "1000001", "1.0", "1.2.3"]) {
    expect(callback(`/history ${"a".repeat(32)}.${bad}`)).toBeNull();
  }
});

test("длинные реплики не вытесняют соседние ответы и не раскрывают секреты при обрезке", () => {
  open("/project 1");
  const id = seed(app.state.log, project, "Длинный разговор");
  record(id, "Начало", `Первый ${"🌙".repeat(2000)}`);
  record(id, `СКРЫТЬ ${"x".repeat(3500)} password=fake-only`, "Второй");
  record(id, "Конец", "Третий");
  open(open("/chats").button("Длинный разговор"));
  const { text } = open("/history");
  expect(text.length).toBeLessThanOrEqual(3400);
  expect(text).toMatch(/Первый.*….*Второй.*Третий/s);
  expect(text).not.toMatch(/СКРЫТЬ|fake-only/);
  expect(text.isWellFormed()).toBe(true);
});
