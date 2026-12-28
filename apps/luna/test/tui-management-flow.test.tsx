/** Живой OpenTUI без TTY, HTTP или профиля пользователя. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider } from "@luna/core";
import { ChannelChange, type ChannelStatus } from "@luna/protocol";
import { TextAttributes } from "@opentui/core";
import { MockTreeSitterClient } from "@opentui/core/testing";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { shutdown } from "../src/server/app.ts";
import { LunaApp } from "../src/tui/app.tsx";
import { TreeSitterContext } from "../src/tui/messages.tsx";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  seed,
} from "./support/server.ts";

let tmp: string, env: Env, workdir: string;
let app: ReturnType<typeof makeApp>;
let screen: Awaited<ReturnType<typeof testRender>>;
let channel: ChannelStatus;
let requests: string[];
let tokenAccepted: boolean;
let exits: number[];
let backgrounds: unknown[];
let profile: string | null;
const secret = "fake-secret-only";
beforeEach(() => {
  ({ tmp, env } = makeEnv("luna-management-"));
  workdir = join(realpathSync.native(tmp), "проект");
  mkdirSync(workdir);
  channel = { state: "off", projects: [] };
  tokenAccepted = false;
  requests = [];
  backgrounds = [];
  profile = null;
  exits = [];
});
function close() {
  act(() => screen.renderer.destroy());
}
afterEach(async () => {
  if (screen && !screen.renderer.isDestroyed) close();
  await shutdown(app);
  cleanup(tmp);
});

function client() {
  return new LunaClient({
    baseUrl: "http://127.0.0.1:3210",
    token: "t",
    fetch: async (url, init) => {
      const req = new Request(url, init);
      const path = new URL(url).pathname;
      if (req.method !== "GET" || path === "/channels") requests.push(path);
      if (path === "/channels") {
        if (req.method === "POST") {
          const body = ChannelChange.parse(await req.json());
          if (body.action === "setup") {
            tokenAccepted = body.token === secret && init.redirect === "error";
            channel = {
              state: "pairing",
              projects: [],
              bot: "luna_test",
              link: "https://t.me/luna_test?start=one-use",
              expiresAt: Date.now() + 300000,
            };
          } else if (
            body.action === "control" &&
            body.binding === channel.binding &&
            body.expectedRevision === channel.revision
          ) {
            channel = { ...channel, control: body.control, revision: "changed" };
          } else if (body.action === "confirm" && body.account === channel.account) {
            channel = {
              ...channel,
              state: "connected",
              binding: "one",
              projectMode: body.projectMode ?? "all",
            };
          }
        }
        return Response.json(channel);
      }
      if (typeof init.body === "string" && init.body.includes(secret))
        throw Error("Неверный маршрут секрета");
      if (path.endsWith("/background")) backgrounds.push(await req.clone().json());
      if (profile && path.endsWith("/state")) {
        return Response.json({
          offline: false,
          lead_profile: {
            ref: { id: "editor", scope: "user" },
            revision: "r",
            name: "Редактор",
            reviewId: profile,
            status: "ready",
          },
        });
      }
      return app.fetch(req);
    },
  });
}
async function frame(text: string, ready = () => true) {
  for (let i = 0; i < 120; i++) {
    await act(async () => {
      await Bun.sleep(12);
      await screen.renderOnce();
    });
    const value = screen.captureCharFrame();
    if (value.includes(text) && ready()) return value;
  }
  throw Error(`Нет строки «${text}»\n${screen.captureCharFrame()}`);
}
async function open(theme = "moonlight", width = 80) {
  screen = await testRender(
    <TreeSitterContext.Provider value={new MockTreeSitterClient({ autoResolveTimeout: 0 })}>
      <LunaApp
        client={client()}
        env={env}
        workdir={workdir}
        provider="fake"
        model="m"
        sessionId="1"
        language="ru"
        motion={false}
        darkTerminal
        themeChoice={theme}
        onExit={(code) => exits.push(code)}
        pollMs={60}
      />
    </TreeSitterContext.Provider>,
    { width, height: 24, exitOnCtrlC: false },
  );
  // Первый кадр уже содержит plan: off. До ответа /channels планировщик
  // ещё считает сайты недоступными. В закрытой сети этого запроса нет.
  await frame(
    "plan: off",
    () => env.LUNA_PLUGIN_MODE === "local" || requests.includes("/channels"),
  );
}
async function start(options: MakeAppOptions = {}) {
  app = makeApp(env, options);
  await open();
}
async function key(fn: () => void | Promise<void>) {
  await act(async () => {
    await fn();
    await Bun.sleep(10);
  });
}
const type = (text: string) => key(() => screen.mockInput.typeText(text));
const enter = () => key(() => screen.mockInput.pressEnter());
const tab = () => key(() => screen.mockInput.pressTab());
const pressEscape = () =>
  key(async () => {
    screen.mockInput.pressEscape();
    await Bun.sleep(40);
  });
async function send(text: string) {
  await type(text);
  await enter();
}

test("/queue · пауза, правка, отдельное удаление и очистка с отказом", async () => {
  app = makeApp(env);
  seed(app.state.log, workdir, "вопрос", "1");
  const api = client();
  await api.queueAction("1", { action: "pause" });
  for (const content of ["первая", "вторая"]) {
    await api.queueAction("1", {
      action: "send",
      requestId: content,
      source: "desktop",
      body: { workdir, content },
    });
  }
  await open("daymoon", 60);
  await frame("/queue · 2");
  await send("/queue");
  await frame("Очередь · 2");
  await enter();
  const item = await frame("Отправить сейчас");
  expect(item).toContain("Desktop");
  expect(item).not.toContain("Уточнить");
  await enter();
  await frame("Изменить · №");
  await type(" + 1  ");
  await enter();
  await frame("Сообщение изменено.");
  expect((await api.messageQueue("1")).items[0]?.content).toBe("первая + 1  ");
  await tab();
  await enter();
  await frame("вторая");
  await tab();
  await tab();
  await enter();
  await frame("Удалить сообщение");
  await tab();
  await enter();
  await frame("Очередь · 1");
  for (const allow of [false, true]) {
    for (let i = 0; i < 3; i++) await tab();
    await enter();
    await frame("Очистить очередь?");
    if (allow) await tab();
    await enter();
    await frame(allow ? "Очередь пуста" : "Очередь · 1");
    expect((await api.messageQueue("1")).items).toHaveLength(allow ? 0 : 1);
  }
  expect(requests).not.toContain("/sessions/1/messages");
});

test("/queue · SSE обновляет открытый список, а устаревшая кнопка не действует на соседа", async () => {
  app = makeApp(env);
  seed(app.state.log, workdir, "первый", "1");
  const api = client();
  await open("moonlight", 60);
  await key(() => screen.resize(36, 12));
  await send("/queue");
  await frame("Очередь пуста");
  await key(async () => {
    await api.queueAction("1", { action: "pause" });
  });
  await frame("Возобновить");
  await key(async () => {
    for (const content of ["письмо", "проверка"]) {
      await api.queueAction("1", {
        action: "send",
        requestId: content,
        source: "orb",
        body: { workdir, content },
      });
    }
  });
  await frame("проверка");
  await enter();
  const detail = await frame("Отправить сейчас");
  expect(detail).toContain("Orb");
  expect(detail).toContain("Удалить");
  const first = (await api.messageQueue("1")).items[0];
  if (!first) throw Error("Нет первого");
  await key(async () => {
    await api.queueAction("1", { action: "remove", id: first.id });
  });
  await frame("Очередь изменилась");
  await enter();
  await frame("проверка");
  expect((await api.messageQueue("1")).items.map((i) => i.content)).toEqual(["проверка"]);
});

test("/queue · внешняя правка оставляет черновик в редакторе и блокирует перезапись", async () => {
  app = makeApp(env);
  seed(app.state.log, workdir, "вопрос", "1");
  const api = client();
  await api.queueAction("1", { action: "pause" });
  const { items } = await api.queueAction("1", {
    action: "send",
    requestId: "draft",
    source: "desktop",
    body: { workdir, content: "текст" },
  });
  const item = items[0];
  if (!item) throw Error("Нет сообщения");
  await open("moonlight", 60);
  await send("/queue");
  await frame("Очередь · 1");
  await enter();
  await frame("Отправить сейчас");
  await enter();
  await frame("Изменить · №");
  await type(" черновика");
  await frame("текст черновика");
  await key(() => screen.resize(36, 12));
  await key(async () => {
    await api.queueAction("1", { action: "edit", id: item.id, content: "из другого окна" });
  });
  const conflict = await frame("Скопируйте черновик");
  expect(conflict).toContain("текст черновика");
  expect(conflict).toContain("Esc выйти без сохранения");
  const writes = () => requests.filter((path) => path.endsWith("/queue")).length;
  const count = writes();
  await enter();
  expect(await frame("Скопируйте черновик")).toContain("текст черновика");
  expect(writes()).toBe(count);
  await pressEscape();
  await frame("из другого окна");
  expect((await api.messageQueue("1")).items[0]?.content).toBe("из другого окна");
});

test("/queue · Отправить сейчас передаёт ID, исходное сообщение и ответ попадают в чат один раз", async () => {
  app = makeApp(env, { default: [FakeProvider.text("ответ по очереди")] });
  seed(app.state.log, workdir, "первый", "1");
  const api = client();
  await api.queueAction("1", { action: "pause" });
  const content = "Уточни: @файл  не менять";
  await api.queueAction("1", {
    action: "send",
    requestId: "one",
    source: "tui",
    body: { workdir, content },
  });
  await open("moonlight", 74);
  await frame("/queue · 1");
  await send("/queue");
  await frame("Очередь · 1");
  await enter();
  await frame("Отправить сейчас");
  await tab();
  await enter();
  await frame("Очередь пуста");
  await pressEscape();
  const transcript = await frame("ответ по очереди");
  expect(transcript.split(content)).toHaveLength(2);
  expect(requests.filter((p) => p.endsWith("/messages"))).toEqual([]);
  expect((await api.messageQueue("1")).items).toEqual([]);
});

test("/queue · режим из настроек общий для чатов, смена в меню без отправки", async () => {
  await start();
  await send("/settings");
  await frame("Когда Luna занята");
  for (let i = 0; i < 6; i++) await tab();
  await enter();
  await frame("Для всех чатов");
  await tab();
  await enter();
  await frame("plan: off");
  expect((await client().messageQueue("_")).mode).toBe("interrupt");
  await send("/queue");
  await frame("Прерывать и отправлять");
  await enter();
  await frame("Для всех чатов");
  await key(() => screen.mockInput.pressArrow("up"));
  await enter();
  await frame("Режим изменён");
  expect((await client().messageQueue("_")).mode).toBe("queue");
  expect(requests.some((p) => /\/(command|messages|background)$/.test(p))).toBe(false);
});

test("/queue · смена режима в другом окне обновляет выбор, Enter не возвращает старый режим", async () => {
  await start();
  await send("/queue");
  await frame("Когда Luna занята");
  await enter();
  await frame("Для всех чатов · В очередь");
  const other = client();
  await key(async () => {
    await other.queueAction("_", { action: "mode", mode: "interrupt" });
  });
  await frame("Для всех чатов · Прерывать и отправлять");
  await enter();
  await frame("Очередь пуста");
  expect((await other.messageQueue("_")).mode).toBe("interrupt");
  expect(requests.filter((path) => path.endsWith("/queue"))).toHaveLength(1);
});

test("/access · настройки показывают уровень чата, старые автоправки сохраняются до выбора", async () => {
  app = makeApp(env);
  await open("moonlight", 76);
  await send("/access edits");
  await frame("plan: off · Автоправки (старый режим)");
  await send("/settings");
  await frame("Доступ в чате · Автоправки (старый режим)");
  for (let i = 0; i < 5; i++) await tab();
  await enter();
  const menu = await frame("Сейчас · Автоправки (старый режим)");
  expect(menu).toContain("Запрашивать разрешение");
  expect(menu).toContain("Подтверждать за меня");
  expect(menu).toContain("Полный доступ");
  expect(menu).toContain("перед правками");
  await tab();
  await frame("рискованные");
  await pressEscape();
  expect((await client().state("1", workdir)).access).toBe("edits");
  await send("/access");
  await frame("Сейчас · Автоправки (старый режим)");
  await tab();
  await enter();
  await frame("plan: off · Подтверждать за меня");
  expect((await client().state("1", workdir)).access).toBe("auto");
  await send("/access");
  await frame("Сейчас · Подтверждать за меня");
  await tab();
  await frame("включая файлы вне проекта");
  await pressEscape();
  expect((await client().state("1", workdir)).access).toBe("auto");
});

for (const theme of ["moonlight", "daymoon"]) {
  test(`/access · 36×12 · ${theme} · видны три уровня, предупреждение и отказ по Enter`, async () => {
    app = makeApp(env);
    await open(theme, 60);
    await key(() => screen.resize(36, 12));
    for (const allow of [false, true]) {
      await send("/access");
      const menu = await frame("перед правками");
      for (const label of ["Запрашивать разрешение", "Подтверждать за меня", "Полный доступ"])
        expect(menu).toContain(label);
      await tab();
      await frame("рискованные");
      await tab();
      await frame("вне проекта");
      await enter();
      const question = (await frame("Откат")).replace(/[\s▌]+/gu, " ");
      expect(question).toContain("Включить полный доступ?");
      expect(question).toContain("вне проекта");
      expect(question).toContain("без запросов");
      expect(question).toContain(" Да ");
      expect(question).toContain(" Нет ");
      if (allow) await tab();
      await enter();
      await frame(allow ? "В этом чате" : "Доступ не изменён");
      expect((await client().state("1", workdir)).access).toBe(allow ? "full" : "ask");
    }
  });
}

test("80×24 · Tab, скрытый токен, привязка, Esc и возврат фокуса в чат", async () => {
  await start({ default: [FakeProvider.text("ответ после выхода")] });
  await type("/chan");
  await frame("/channels  Telegram");
  await tab();
  await enter();
  await frame("Подключить Telegram");
  await enter();
  await frame("@BotFather");
  await key(() => screen.mockInput.pasteBracketedText(secret));
  expect(await frame("••••")).not.toContain(secret);
  await enter();
  expect(await frame("/start one-use")).not.toContain(secret);
  expect(tokenAccepted).toBe(true);
  channel = {
    state: "confirm",
    bot: "luna_test",
    account: "@owner · 84",
    projects: [],
    expiresAt: Date.now() + 60000,
  };
  await enter();
  await frame("Сверить аккаунт");
  await enter();
  const verify = await frame("Привязать этот личный чат?");
  for (const text of [
    "@owner · 84",
    "будущие",
    "Личное",
    "по запросу",
    "/access",
    "Привязать · Все проекты и чаты",
    "Привязать · Выбранные проекты",
  ])
    expect(verify).toContain(text);
  await tab();
  await enter();
  expect(await frame("Сейчас · Все проекты и чаты")).toContain("Выбранные проекты");
  await pressEscape();
  expect(requests.some((p) => /\/(command|messages|background)$/.test(p))).toBe(false);
  await send("привет");
  const chat = await frame("ответ после выхода");
  for (const text of [secret, "one-use", "@owner"]) expect(chat).not.toContain(text);
  expect(requests.filter((p) => p.endsWith("/messages"))).toHaveLength(1);
});

test("36×12 · при прокрутке условий привязки выбранное действие остаётся на экране", async () => {
  app = makeApp(env);
  channel = { state: "confirm", bot: "luna_test", account: "@owner · 84", projects: [] };
  await open();
  await key(() => screen.resize(36, 12));
  await send("/channels");
  await frame("Сверить аккаунт");
  await enter();
  const initial = await frame("Привязать этот личный чат?");
  expect(initial).toContain("@owner · 84");
  expect(initial).toContain("доверенные проекты");
  expect(initial).toContain("«Личное»");
  expect(initial).toContain("Отмена");
  expect(initial).toContain("PgDn");
  const selected = async (label: string) => {
    const action = `Привязать · ${label}`;
    await frame(action);
    const span = screen
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((part) => part.text.includes(action));
    expect((span?.attributes ?? 0) & TextAttributes.BOLD).toBeTruthy();
  };
  requests.length = 0;
  await tab();
  await selected("Все проекты и чаты");
  await key(() => screen.mockInput.pressKey("\x1b[6~")); // PgDn
  await frame("по запросу");
  await selected("Все проекты и чаты");
  await tab();
  await selected("Выбранные проекты");
  await key(() => screen.mockInput.pressKey("\x1b[5~")); // PgUp
  await frame("@owner · 84");
  await selected("Выбранные проекты");
  expect(requests).toEqual([]);
  await key(() => screen.mockInput.pressArrow("up"));
  await selected("Все проекты и чаты");
  await enter();
  await frame("подключён");
  expect(channel.projectMode).toBe("all");
  expect(requests).toEqual(["/channels"]);
});

test("36×12 · переход на «Как в Luna» требует согласия, Enter по умолчанию отменяет", async () => {
  app = makeApp(env);
  channel = {
    state: "connected",
    binding: "one",
    revision: "seen",
    bot: "luna_test",
    account: "@owner · 84",
    projects: [],
    projectMode: "all",
    control: "limited",
  };
  await open("daymoon", 60);
  await key(() => screen.resize(36, 12));
  await send("/channels");
  await frame("Выбранные проекты");
  requests.length = 0;
  for (const save of [false, true]) {
    await tab();
    await frame("Подключение · Ограниченный");
    await enter();
    const menu = await frame("Подключение Telegram");
    expect(menu).toContain("Как в Luna");
    expect(menu).toContain("Ограниченный");
    await key(() => screen.mockInput.pressArrow("up"));
    await enter();
    const warning = await frame("@owner · 84");
    expect(warning).toContain("Отмена");
    expect(warning).toContain("Сохранить режим");
    expect(requests).toEqual([]);
    if (save) await tab();
    await enter();
    await frame("Выбранные проекты");
    expect(channel.control).toBe(save ? "session" : "limited");
  }
  expect(requests).toEqual(["/channels"]);
});

test("60×24 · различимы проекты с длинным общим началом пути и одинаковыми правами", async () => {
  app = makeApp(env);
  const projects = ["Магазин", "Блог"].map((name) => ({
    path: join(workdir, "общая папка с очень длинным названием", name),
    access: "read" as const,
    chats: true,
  }));
  for (const { path } of projects) {
    mkdirSync(path, { recursive: true });
    await client().addProject(path);
  }
  channel = { state: "connected", binding: "one", projectMode: "selected", projects };
  await open("daymoon", 60);
  await send("/channels");
  await frame("Доступ к проектам");
  await enter();
  const list = await frame("Проверить и сохранить");
  for (const name of ["Магазин", "Блог"])
    expect(
      list.split("\n").some((row) => row.includes(name) && row.includes("Чтение · чаты вкл.")),
    ).toBe(true);
});

test("60×24 · у одинаковых названий видны разные папки в списке и при выборе прав", async () => {
  app = makeApp(env);
  const projects = ["Магазин", "Блог"].map((name) => ({
    path: join(
      workdir,
      "общая папка с очень длинным названием",
      name,
      "services",
      "telegram-gateway",
    ),
    access: "read" as const,
    chats: true,
  }));
  for (const { path } of projects) {
    mkdirSync(path, { recursive: true });
    await client().addProject(path);
  }
  channel = { state: "connected", binding: "one", projectMode: "selected", projects };
  await open("daymoon", 60);
  await send("/channels");
  await frame("Доступ к проектам");
  await enter();
  const list = await frame("Проверить и сохранить");
  expect(list).toContain("Магазин");
  expect(list).toContain("Блог");
  await enter();
  const detail = await frame("Права на проект");
  expect(detail).toMatch(/Права на проект · №1 (Магазин|Блог)/);
});

test("60×24 · ограниченная привязка с клавиатуры оставляет только личный чат бота", async () => {
  app = makeApp(env);
  channel = {
    state: "confirm",
    bot: "luna_test",
    account: "@owner · 84",
    projects: [],
    revision: "shown",
  };
  await open("daymoon", 60);
  await send("/channels");
  await frame("Сверить аккаунт");
  await enter();
  const verify = await frame("Привязать этот личный чат?");
  for (const text of [
    "@owner · 84",
    "доверенные проекты",
    "Личное",
    "Как в Luna",
    "/access",
    "без подтверждения",
    "по умолчанию",
    "Привязать · Выбранные проекты",
    "Esc",
  ])
    expect(verify).toContain(text);
  // Стартовый GET приложения и открытие /channels уже завершились.
  requests.length = 0;
  await tab();
  await tab();
  await enter();
  expect(await frame("Сейчас · Выбранные проекты")).toContain("только личный чат бота");
  expect(channel.projectMode).toBe("selected");
  expect(requests).toEqual(["/channels"]);
});

test("60×24 · Чаты проекта показывают папку и контекст, до сохранения доступ не меняется", async () => {
  workdir = join(workdir, "Мои отчеты");
  mkdirSync(workdir);
  app = makeApp(env);
  await client().addProject(workdir);
  channel = {
    state: "connected",
    bot: "luna_test",
    account: "@owner · 84",
    binding: "one",
    revision: "v1",
    projects: [{ path: workdir, access: "read" }],
  };
  await open("daymoon", 60);
  await send("/channels");
  expect(await frame("Доступ к проектам")).not.toContain("Все проекты и чаты");
  requests.length = 0;
  await enter();
  await frame("Проверить и сохранить");
  await enter();
  await frame("Чаты проекта · выкл.");
  for (let i = 0; i < 3; i++) await tab();
  await enter();
  const prompt = await frame("Включить");
  for (const text of ["@owner · 84", "отчеты", "/chats", "без вложений", "сохранения", "Отмена"])
    expect(prompt).toContain(text);
  await tab();
  await enter();
  await frame("чаты вкл.");
  await tab();
  await tab();
  await enter();
  expect(await frame("Применить доступ?")).toContain("чаты вкл.");
  await pressEscape();
  await frame("Проверить и сохранить");
  await pressEscape();
  await frame("plan: off");
  expect(requests).not.toContain("/channels");
});

test("офлайн · нет GET, подсказки и отправки через Enter или Ctrl+G", async () => {
  env.LUNA_PLUGIN_MODE = "local";
  await start();
  await send(`/channels ${secret}`);
  expect(await frame("без аргументов")).not.toContain(secret);
  for (const input of [
    `/channels ${secret}`,
    `/background /channels ${secret}`,
    ` /BACKGROUND  /background /Channels ${secret}`,
  ]) {
    await type(input);
    await key(() => screen.mockInput.pressKey("g", { ctrl: true }));
    expect(await frame("без аргументов")).not.toContain(secret);
  }
  await send(`/background /background /channels ${secret}`);
  await send("/channels");
  expect(await frame("Канал недоступен")).not.toContain(secret);
  expect(requests.some((p) => /\/(channels|command|messages|background)$/.test(p))).toBe(false);
});

for (const reviewId of [null, "profile-v1"]) {
  test(`Ctrl+G отправляет ожидаемый профиль · ${reviewId}`, async () => {
    profile = reviewId;
    await start({ default: [FakeProvider.text("готово")] });
    await type("проверить изменения");
    await key(() => screen.mockInput.pressKey("g", { ctrl: true }));
    expect(backgrounds).toEqual([
      { content: "проверить изменения", workdir, expected_profile: reviewId },
    ]);
    if (reviewId) {
      const result = await frame("Профиль чата изменился");
      expect(result).not.toContain("отправлено в фон");
      expect(await client().history("1", workdir)).toEqual([]);
    }
  });
}

test("LUNA_PERSONAL_DIR=HOME не меняет доверие при выборе личного чата", async () => {
  env.LUNA_PERSONAL_DIR = env.HOME;
  await start();
  await send("/projects");
  await frame("Новый личный чат");
  await tab();
  await enter();
  await frame("отдельную папку");
  expect(requests).not.toContain("/sessions");
  expect(await client().listProjects()).toEqual([]);
});

test("новый личный чат в служебной папке открывается без дополнительного подтверждения", async () => {
  await start();
  await send("/projects");
  await frame("Новый личный чат");
  await tab();
  await enter();
  await frame("personal");
  expect(requests.filter((path) => path === "/sessions")).toHaveLength(1);
  const [personal] = await client().listProjects();
  expect(personal?.kind).toBe("personal");
  expect(personal?.workdir).toBe(
    realpathSync.native(join(String(env.XDG_STATE_HOME), "luna", "personal")),
  );
});

test("/stop не отменяет новый запуск из того же чата после смены activeRunId", async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let count = 0;
  await start({
    default: [FakeProvider.text("один"), FakeProvider.text("два")],
    wrap: (provider) => ({
      name: "fake",
      async *stream(request) {
        await (++count === 1 ? first : second).promise;
        yield* provider.stream(request);
      },
    }),
  });
  const remote = client();
  const current = async () =>
    (await remote.listAllSessions()).find((r) => r.id === "job")?.activeRunId;
  const waitForRun = async (active: boolean) => {
    for (let i = 0; i < 100; i++) {
      const id = await current();
      if (!!id === active) return id;
      await Bun.sleep(10);
    }
    throw Error("Не сменился статус запуска");
  };
  try {
    const oldId = await act(async () => {
      await remote.background("job", "первая", workdir);
      return await waitForRun(true);
    });
    await send("/stop");
    await frame("Остановить задачу");
    await enter();
    await frame("Остановить текущий ход?");
    const nextId = await act(async () => {
      first.resolve();
      await waitForRun(false);
      await remote.background("job", "вторая", workdir);
      return await waitForRun(true);
    });
    expect(nextId).not.toBe(oldId);
    await tab();
    await enter();
    await frame("Ход уже завершён.");
    expect(await current()).toBe(nextId);
    expect(requests.filter((path) => path.endsWith("/cancel"))).toEqual(["/sessions/job/cancel"]);
  } finally {
    await act(async () => {
      first.resolve();
      second.resolve();
      await waitForRun(false);
    });
    await remote.close();
  }
});

test("смена проекта заменяет подсказки и сессию, тема и ввод работают в 60 колонках", async () => {
  const other = join(realpathSync.native(tmp), "новый");
  for (const [path, name] of [
    [workdir, "oldonly"],
    [other, "newonly"],
  ] as const) {
    const dir = join(path, ".luna", "commands");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), "test");
  }
  app = makeApp(env, { default: [FakeProvider.text("новая папка")] });
  await client().addProject(other);
  await open("daymoon", 60);
  await type("/old");
  await frame("/oldonly");
  await pressEscape();
  for (let i = 0; i < 4; i++) await key(() => screen.mockInput.pressBackspace());
  await send("/projects");
  await frame("Проекты");
  await enter();
  await frame("Новый чат");
  await enter();
  await frame("plan: off");
  await type("/newon");
  expect(await frame("/newonly")).not.toContain("/oldonly");
  await pressEscape();
  for (let i = 0; i < 6; i++) await key(() => screen.mockInput.pressBackspace());
  await send("тест");
  await frame("новая папка");
  expect((await client().listSessions(other)).length).toBe(1);
});

test("повторный вход по SSH · /exit отсоединяет окно, итог приходит без второго запроса", async () => {
  const gate = Promise.withResolvers<void>();
  let started = false;
  await start({
    default: [FakeProvider.text("результат с сервера")],
    wrap: (provider) => ({
      name: "fake",
      async *stream(request) {
        started = true;
        await gate.promise;
        yield* provider.stream(request);
      },
    }),
  });
  try {
    await send("начало");
    await frame("Luna думает");
    for (let i = 0; i < 40 && !started; i++) await Bun.sleep(10);
    expect(started).toBe(true);
    await send("/exit");
    expect(exits).toEqual([0]);
    close();
    await open();
    await frame("начало");
    gate.resolve();
    await frame("результат с сервера");
    expect(requests.filter((p) => p.endsWith("/messages"))).toHaveLength(1);
    expect(requests.some((p) => p.endsWith("/cancel"))).toBe(false);
  } finally {
    gate.resolve();
  }
});

test("SSH · /approvals открывает живое разрешение другой сессии и принимает его один раз", async () => {
  await start({
    scripts: {
      job: [
        FakeProvider.call("write_file", { file_path: "approval.txt", content: "ok" }, "one"),
        FakeProvider.text("работа подтверждена"),
      ],
    },
  });
  await act(async () => {
    await client().background("job", "проверка доступа", workdir);
    for (let i = 0; i < 80; i++) {
      const rows = await client().listAllSessions();
      if (rows.some((r) => r.id === "job" && r.status === "waiting")) break;
      await Bun.sleep(12);
    }
  });
  await send("/approvals");
  await frame("Ждут решения");
  await enter();
  await frame("Разрешить всегда");
  await enter();
  await frame("работа подтверждена");
  expect(requests.filter((p) => p.endsWith("/approve"))).toEqual(["/sessions/job/approve"]);
});

test("D9.3 · 60×24 · сигнал в /planner, Enter по умолчанию отменяет сохранение", async () => {
  app = makeApp(env);
  seed(app.state.log, workdir, "Чат", "1");
  await open("daymoon", 60);
  await send("/planner");
  await frame("Создать в этом чате");
  await enter();
  await frame("Напоминание");
  await enter();
  await frame("Название");
  await send("Релиз");
  await frame("Текст напоминания");
  await send("Обновите сборку");
  await frame("По событию");
  await tab();
  await tab();
  await tab();
  await enter();
  const sources = await frame("Источник события");
  await tab();
  if (sources.includes("Публичный сайт")) await tab();
  await enter();
  await frame("Точное имя сигнала");
  await send("BuildOK");
  await frame("Каждое событие");
  await enter();
  await frame("Проверить условие");
  await enter();
  const review = await frame("Сохранить расписание?");
  expect(review).toContain("BuildOK");
  expect(review).toContain("Обновите сборку");
  await enter();
  await frame("Проверить условие");
  expect(requests.some((p) => /\/(preview|schedules|messages)$/.test(p))).toBe(false);
  await enter();
  await frame("Сохранить расписание?");
  await tab();
  await enter();
  await frame("Расписание сохранено");
  expect(requests.filter((p) => /\/(preview|schedules|messages)$/.test(p))).toEqual([
    "/sessions/1/schedules",
  ]);
});

test("D9.3 · 36×12 · смысловая проба файла по кнопке без переписки и запуска поручения", async () => {
  const provider = new FakeProvider([FakeProvider.text('[[0,true,"release","Вышел релиз."]]')]);
  app = makeApp(env, { wrap: () => provider });
  seed(app.state.log, workdir, "Приватная история", "1");
  writeFileSync(join(workdir, "news.txt"), "Вышел новый релиз");
  await client().createSchedule("1", {
    title: "Релиз",
    kind: "agent",
    text: "Собери отчёт",
    zone: "UTC",
    miss: "skip",
    notify: true,
    rule: {
      type: "event",
      intervalSeconds: 60,
      source: { type: "file", folder: ".", pattern: "*.txt", event: "created", recursive: false },
      condition: { type: "semantic", text: "Новый релиз, исключи слухи" },
    },
  });
  await open("daymoon", 60);
  await send("/planner");
  await frame("По смыслу");
  for (let i = 0; i < 3; i++) await tab();
  await enter();
  await frame("Показать задание");
  await tab();
  await tab();
  await enter();
  await frame("Проба с моделью");
  await key(() => screen.resize(36, 12));
  const small = await frame("Проба с моделью");
  expect(small).toContain("Модель чата");
  expect(small).toContain("PgDn");
  await tab();
  await tab();
  expect(provider.requests).toHaveLength(0);
  await enter();
  await frame("Условие выполнено");
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0]?.tools).toEqual([]);
  expect(JSON.stringify(provider.requests[0]?.messages)).not.toMatch(
    /Приватная история|Собери отчёт/,
  );
  expect((await client().planner()).history).toHaveLength(0);
  expect(requests.filter((p) => /\/(preview|messages)$/.test(p))).toEqual([
    "/sessions/1/schedules/preview",
  ]);
});

test("D9.3 · 60×24 · перед правкой из чата видны критерий и доступ модели, Enter отклоняет", async () => {
  let id = "";
  app = makeApp(env, {
    default: [
      FakeProvider.call("list_schedules", {}, "list"),
      FakeProvider.call(
        "change_schedule",
        {
          get id() {
            return id;
          },
          revision: 1,
          action: "edit",
          text: "Пора проверить релиз",
        },
        "edit",
      ),
      FakeProvider.text("Оставила как было"),
    ],
  });
  seed(app.state.log, workdir, "Чат", "1");
  const runtime = await app.state.runtimes.get("1", workdir);
  runtime.setAccess("ask");
  const task = await client().createSchedule("1", {
    title: "Релиз",
    kind: "reminder",
    text: "Проверить сборку",
    zone: "UTC",
    miss: "skip",
    notify: true,
    rule: {
      type: "event",
      intervalSeconds: 60,
      source: { type: "signal", name: "BuildOK" },
      condition: { type: "semantic", text: "Только стабильные версии" },
    },
  });
  id = task.id;
  await open("moonlight", 60);
  await send("Измени текст напоминания");
  const review = await frame("Изменение расписания");
  expect(review).toContain("Модель чата");
  expect(review).toContain("BuildOK");
  expect(review).toContain("стабильные");
  expect(review).not.toContain("Разрешить всегда");
  await enter();
  await frame("Оставила как было");
  expect(app.state.log.planner().get(id)?.revision).toBe(1);
});

test("планировщик · поле ввода не отправляет текст в чат, Esc восстанавливает фокус", async () => {
  await start();
  await send("/planner");
  await frame("Создать в этом чате");
  await enter();
  await frame("Напоминание");
  await enter();
  await frame("Название");
  await send("Проверить заявку");
  await frame("Текст напоминания");
  await pressEscape();
  await type("текст в чате");
  const result = await frame("│  текст в чате");
  expect(result).not.toContain("Проверить заявку");
  expect(requests.filter((p) => p.endsWith("/messages"))).toEqual([]);
});
