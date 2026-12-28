import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toAbsPath, userConfigDir } from "@luna/core";
import { assistantMessage, ConversationFork, text, userMessage } from "@luna/protocol";
import { channelCommand } from "../src/channels/commands.ts";
import type { ChannelContext } from "../src/channels/context.ts";
import {
  type Button,
  botCommands,
  commandsFor,
  inlineKeyboard,
  trustedBotCommands,
} from "../src/channels/menu.ts";
import { homeMenu, navigate } from "../src/channels/navigation.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { privateMessage } from "../src/channels/telegram-api.ts";
import { ChannelWork } from "../src/channels/work.ts";
import { extensionItems } from "../src/extensions/desktop.ts";
import { setEnabled } from "../src/extensions/switches.ts";
import { ProfileStore } from "../src/profiles/store.ts";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const binding = "owner";
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of close.splice(0)) await done();
});

function setup(
  access: "read" | "edit" = "edit",
  chats = true,
  control: ChannelContext["control"] = "ask",
  mode: "local" | "online" = "local",
) {
  const { tmp, env } = makeEnv("tg-commands-");
  const built: string[] = [];
  const app = makeApp(
    { ...env, LUNA_PLUGIN_MODE: mode, LUNA_PROVIDER: "ollama", LUNA_MODEL: "local-choice" },
    { built },
  );
  close.push(async () => {
    await shutdown(app);
    cleanup(tmp);
  });
  const dir = join(tmp, "orders");
  mkdirSync(dir);
  const path = toAbsPath(dir);
  const { state } = app;
  const routes = new ChannelRoutes(state);
  routes.init(binding, "selected");
  routes.configure(binding, [{ path, access, chats }]);
  routes.setControl(binding, control);
  routes.select(binding, "orders");
  const sessionId = routes.current(binding);
  if (!sessionId) throw Error("Нет чата");
  const replies: { text: string; buttons: Button[]; session?: string | undefined }[] = [];
  function scopeFor(id: string) {
    const info = state.log.info(id);
    return info ? routes.scope(binding, info) : null;
  }
  const scope = scopeFor(sessionId);
  if (!scope) throw Error("Нет разрешения");
  const ctx: ChannelContext = {
    state,
    binding,
    scope,
    control,
    routes,
    sessionId,
    scopeFor,
    command: "",
    arg: "",
    allowed: () => true,
    reply: (text, buttons = [], session) => replies.push({ text, buttons, session }),
  };
  async function run(command: string, arg = "") {
    const n = replies.length;
    expect(await channelCommand({ ...ctx, command, arg })).toBe(true);
    expect(replies.length).toBe(n + 1);
    const last = replies.at(-1);
    if (!last) throw Error("Нет ответа");
    expect(last.session).toBe(ctx.sessionId);
    expect(last.buttons.at(-1)?.data).toBe("/menu");
    return last;
  }
  function turn(id = sessionId, turn_id = "123:1") {
    if (!id) throw Error("Нет чата");
    state.log.append(id, "turn_started", { turn_id });
    state.log.append(id, "user", { message: userMessage("Вопрос") });
    state.log.append(id, "assistant", { message: assistantMessage([text("Ответ")]) });
    return state.log.append(id, "turn_done", { turn_id });
  }
  return { app, ctx, state, path, id: sessionId, routes, run, replies, built, turn };
}

test("доверенное меню видно в ask и full, ограниченный режим сохраняет прежние команды", () => {
  const { routes, state } = setup();
  const count = state.log.list().length;
  for (const control of ["ask", "full", "limited"] as const) {
    routes.setControl(binding, control);
    const trusted = control !== "limited";
    const home = homeMenu(routes, binding);
    expect(home.buttons.some((b) => b.data === "/help")).toBe(trusted);
    expect(commandsFor(control)).toEqual(trusted ? trustedBotCommands : botCommands);
    expect(commandsFor(control).some((c) => c.command === "queue")).toBe(false);
    expect(home.buttons.some((b) => b.data === "/queue")).toBe(false);
    let calls = 0;
    navigate(routes, binding, "/help", "", (text, buttons = []) => {
      calls++;
      expect(text.length).toBeLessThanOrEqual(1024);
      expect(text).not.toContain("/queue");
      expect(buttons.some((b) => b.data === "/queue")).toBe(false);
      for (const cmd of [
        "profile",
        "model",
        "steer",
        "watch",
        "unwatch",
        "plugins",
        "skills",
        "mcp",
        "agents",
        "branches",
        "fork",
        "usage",
        "context",
        "tools",
      ])
        expect(text.includes(`/${cmd}`)).toBe(trusted);
      for (const cmd of ["tasks", "status", "stop", "planner"]) expect(text).toContain(`/${cmd}`);
      for (const row of inlineKeyboard([...buttons])) {
        expect(row.length).toBeLessThanOrEqual(2);
        for (const b of row) {
          expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
          expect(
            privateMessage(
              {
                callback_query: {
                  id: "1",
                  data: b.callback_data,
                  from: { id: 42 },
                  message: {
                    message_id: 3,
                    chat: { id: 42, type: "private" },
                    from: { id: 123, is_bot: true },
                    reply_markup: { inline_keyboard: inlineKeyboard(buttons) },
                  },
                },
              },
              { id: 123, bot: "test_bot", enabled: true, token: "123:fake" },
            )?.callback?.keyboard,
          ).toBe("menu");
        }
      }
      expect(buttons.some((b) => b.data === "/menu")).toBe(true);
      expect(buttons.some((b) => b.data === "/model")).toBe(trusted);
    });
    expect(calls).toBe(1);
  }
  expect(commandsFor()).toBe(botCommands);
  expect(state.log.list()).toHaveLength(count);
});

test("нет произвольной диспетчеризации, изменения настроек, прав или запуска команд", async () => {
  const { ctx, replies, built } = setup("edit", true, "full");
  for (const command of [
    "/access",
    "/verify",
    "/execute",
    "/custom",
    "/reload",
    "/provider",
    "/settings",
    "/credentials",
    "/add",
    "/plan",
    "/undo",
    "/export",
    "/model\n/access",
  ])
    expect(await channelCommand({ ...ctx, command, arg: "full" })).toBe(false);
  expect(replies).toEqual([]);
  expect(built).toEqual([]);
});

test("локальный список и смена модели только в текущем чате, без глобального конфига", async () => {
  const { state, id, path, run, built } = setup();
  const rt = await state.runtimes.get(id, path);
  const config = join(userConfigDir(state.env), "config.toml");
  const current = await run("/model");
  expect(current.text).toContain("local-choice");
  expect(current.text).toContain("qwen2.5-coder");
  expect(built).toEqual([]);
  for (const invalid of ["other vendor", "qwen2.5-coder --always", "unknown", "/access full"])
    await run("/model", invalid);
  expect(rt.state.model).toBeNull();
  expect((await run("/model", "qwen2.5-coder")).text).toContain("qwen2.5-coder");
  expect(rt.state.model).toBe("qwen2.5-coder");
  expect(rt.state.provider).toBeNull();
  expect(existsSync(config)).toBe(false);
});

test("профиль ограничивает возможности, выбор не открывает доступ к shell и новым получателям", async () => {
  const { state, id, path, run, built } = setup();
  const rt = await state.runtimes.get(id, path);
  expect((await run("/profile")).text).toContain("Аналитик");
  await run("/profile", "Аналитик");
  expect(rt.binding()?.record.ref.id).toBe("analyst");
  const summary = await run("/profile");
  expect(summary.text).toContain("Доступен только просмотр");
  expect(summary.text).not.toContain("Чтобы сменить профиль");
  await run("/profile", "developer");
  await run("/model", "qwen2.5-coder");
  expect(rt.binding()?.record.ref.id).toBe("analyst");
  expect(rt.state.model).toBeNull();
  expect(built).toEqual([]);
});

test("/branches скрывает /fork у Аналитика даже после выгрузки сессии", async () => {
  for (const control of ["ask", "full"] as const) {
    const { run, state, id, turn } = setup("edit", true, control);
    expect((await run("/branches")).text).toContain("/fork");
    await run("/profile", "Аналитик");
    turn();
    await state.runtimes.drop(id);
    expect((await run("/branches")).text).not.toContain("/fork");
    expect(state.runtimes.peek(id)).toBeNull();
    expect((await run("/fork")).text).toContain("права");
    expect(state.log.children(id)).toHaveLength(0);
  }
});

test("нет передачи старой истории без проверенного снимка получателей", async () => {
  const { state, id, path, run, turn } = setup();
  turn();
  await run("/profile", "analyst");
  const rt = await state.runtimes.get(id, path);
  expect(rt.binding()).toBeNull();
});

test("доступные компоненты выводятся по имени, без запуска, аргументов и содержимого", async () => {
  const { path, run, built } = setup();
  const skill = join(path, ".luna", "skills", "order-list");
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: order-list\ndescription: hidden-description\n---\nhidden-body",
  );
  writeFileSync(
    join(path, ".luna", "mcp.json"),
    JSON.stringify({ mcpServers: { orders: { command: "never-launch", args: ["hidden-arg"] } } }),
  );
  expect((await run("/skills")).text).toContain("order-list");
  expect((await run("/mcp")).text).toContain("orders");
  expect((await run("/agents")).text).toContain("Аналитик");
  for (const c of ["/skills", "/plugins", "/agents", "/mcp"]) {
    expect((await run(c)).text).not.toMatch(/hidden-|never-launch|\/private\//);
    expect((await run(c, "install hidden-arg")).text).not.toContain("hidden-arg");
  }
  await run("/profile", "analyst");
  expect((await run("/skills")).text).not.toContain("order-list");
  expect((await run("/mcp")).text).not.toContain("orders");
  expect(built).toEqual([]);
});

test("read и отсутствие истории блокируют изменения в том числе в full", async () => {
  for (const [access, chats] of [
    ["read", true],
    ["edit", false],
  ] as const) {
    const { run, state, id, built, turn } = setup(access, chats, "full");
    turn();
    for (const [cmd, arg] of [
      ["/fork", ""],
      ["/model", "qwen2.5-coder"],
      ["/profile", "analyst"],
    ] as const)
      expect((await run(cmd, arg)).text).toContain("права");
    expect(state.log.children(id)).toEqual([]);
    expect(state.runtimes.peek(id)).toBeNull();
    expect(built).toEqual([]);
  }
});

test("при отзыве во время получения сессии нет смены модели и позднего ответа", async () => {
  const { ctx, state, id, path, replies } = setup();
  const rt = await state.runtimes.get(id, path);
  let allowed = true;
  const get = spyOn(state.runtimes, "get").mockImplementationOnce(async () => {
    allowed = false;
    return rt;
  });
  try {
    expect(
      await channelCommand({
        ...ctx,
        allowed: () => allowed,
        command: "/model",
        arg: "qwen2.5-coder",
      }),
    ).toBe(true);
  } finally {
    get.mockRestore();
  }
  expect(rt.state.model).toBeNull();
  expect(replies).toEqual([]);
});

test("занятая сессия отклоняет изменения, просмотр расхода и контекста остаётся доступным", async () => {
  const { run, state, id, path } = setup();
  const rt = await state.runtimes.get(id, path);
  await rt.lock.run(async () => {
    expect((await run("/fork")).text).toContain("занят");
    expect((await run("/usage")).text).toContain("Токены");
    expect((await run("/context")).text).toContain("Контекст");
  });
  expect(state.log.children(id)).toEqual([]);
});

test("ветка наследует историю и модель, выбор остаётся явным и повторно проверяет разрешение", async () => {
  const { run, turn, state, id, routes, path } = setup();
  turn();
  await run("/model", "qwen2.5-coder");
  const created = await run("/fork", "Вариант");
  const child = state.log.children(id)[0];
  if (!child) throw Error(created.text);
  expect(child.title).toBe("Вариант");
  expect(state.log.records(child.id).some((r) => r.type === "assistant")).toBe(true);
  expect((await state.runtimes.get(child.id, path)).state.model).toBe("qwen2.5-coder");
  expect(routes.current(binding)).toBe(id);
  const button = created.buttons.find((b) => b.data.startsWith("/chat "));
  if (!button) throw Error("Нет перехода в ветку");
  expect((await run("/branches")).buttons.map((b) => b.data)).toContain(button.data);
  expect(routes.choose(binding, button.data.slice(6))?.info.id).toBe(child.id);
  routes.configure(binding, [{ path, access: "edit" }]);
  expect(routes.choose(binding, button.data.slice(6))).toBeUndefined();
});

test("/fork требует видимого ответа и копирует только до его turn_done", async () => {
  const {
    run,
    turn,
    state: { log },
    id,
  } = setup();
  log.append(id, "turn_started", { turn_id: "cancel" });
  log.append(id, "user", { message: userMessage("Отмена") });
  log.append(id, "cancelled", { turn_id: "cancel" });
  await run("/fork");
  expect(log.children(id)).toHaveLength(0);
  const end = turn();
  turn(id, "newer");
  log.append(id, "rewound", { turn_id: "newer" });
  await run("/fork");
  const first = log.children(id)[0];
  if (!first) throw Error("Нет ветки");
  expect(first).toMatchObject({
    forkSeq: end,
    meta: { thread: { rootId: id, parentId: id, forkTurnId: "123:1" } },
  });
  expect(log.records(first.id).at(-1)?.payload.turn_id).toBe("123:1");
  log.append(id, "restored", { turn_id: "newer" });
  await run("/fork");
  expect(log.children(id).find((c) => c.id !== first.id)).toMatchObject({
    meta: { thread: { forkTurnId: "newer" } },
  });
});

test("/branches объединяет редакции чата и ветки, не выдавая правку за исходный чат", async () => {
  const {
    app,
    state: { log },
    ctx,
    run,
    id,
    turn,
    path,
  } = setup();
  turn();
  await run("/fork", "Вариант");
  const child = log.children(id)[0];
  if (!child) throw Error("Нет ветки");
  async function edit(parent: string) {
    const response = await app.request(`/sessions/${parent}/fork`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ workdir: path, mode: "edit", turnId: "123:1" }),
    });
    const edited = ConversationFork.parse(await response.json());
    turn(edited.id, "fixed");
    return edited.id;
  }
  async function links(sessionId: string) {
    const scope = ctx.scopeFor(sessionId);
    if (!scope) throw Error("Нет доступа");
    ctx.sessionId = sessionId;
    ctx.scope = scope;
    return (await run("/branches")).buttons.filter((b) => b.data.startsWith("/chat "));
  }
  const edited = await edit(id);
  const updated = await edit(child.id);
  const buttons = await links(edited);
  expect(buttons.map((b) => b.label)).toEqual(["Вариант"]);
  expect(buttons[0]?.data.endsWith(updated)).toBe(true);
  expect((await links(updated)).map((b) => b.label)).toEqual(["Исходный чат"]);
  const original = ctx.scopeFor;
  ctx.scopeFor = (key) => (key === updated ? null : original(key));
  expect((await links(edited))[0]?.data.endsWith(child.id)).toBe(true);
});

test("/fork при запрете read_attachment пропускает текст и проверяет вложения в копируемой части", async () => {
  const {
    run,
    turn,
    path,
    id,
    state: { log },
  } = setup();
  mkdirSync(join(path, ".luna"), { recursive: true });
  writeFileSync(
    join(path, ".luna", "permissions.toml"),
    '[permissions]\ndeny = ["read_attachment:*"]\n',
  );
  const end = turn();
  log.append(id, "turn_started", { turn_id: "file" });
  log.append(id, "user", { message: userMessage("Файл"), materials: [{ id: "doc" }] });
  await run("/fork");
  expect(log.children(id).map((c) => c.forkSeq)).toEqual([end]);
  log.append(id, "assistant", { message: assistantMessage([text("Ответ")]) });
  log.append(id, "turn_done", { turn_id: "file" });
  expect((await run("/fork")).text).toContain("права");
  expect(log.children(id)).toHaveLength(1);
});

test("/fork проверяет также ссылки на материалы в ответе без вложений в вопросе", async () => {
  const {
    run,
    path,
    id,
    state: { log },
  } = setup();
  mkdirSync(join(path, ".luna"), { recursive: true });
  writeFileSync(
    join(path, ".luna", "permissions.toml"),
    '[permissions]\ndeny = ["read_attachment:*"]\n',
  );
  const turn_id = "scan";
  log.append(id, "turn_started", { turn_id });
  log.append(id, "user", { message: userMessage("Скан") });
  log.append(id, "assistant", {
    message: assistantMessage([text("Ответ")]),
    sources: [{ ref: { origin: { kind: "material" } } }],
  });
  log.append(id, "turn_done", { turn_id });
  expect((await run("/fork")).text).toContain("права");
  expect(log.children(id)).toHaveLength(0);
});

test("без текущего чата предлагаем выбор, не создаём сессию", () => {
  const { routes, state } = setup();
  routes.select(binding, "0");
  const count = state.log.list().length;
  for (const cmd of ["/help", "/profile", "/model", "/fork"]) {
    let rows: Button[] = [];
    expect(
      navigate(routes, binding, cmd, "", (_text, buttons = []) => {
        rows = buttons;
      }),
    ).toBe(true);
    expect(rows.some((b) => b.data.startsWith("/new "))).toBe(true);
    expect(rows.some((b) => b.data === "/model")).toBe(false);
  }
  expect(state.log.list().length).toBe(count);
});

test("списки без запуска агента, с постраничным выводом, правилами проекта и фильтром секретов", async () => {
  const { path, run, built } = setup();
  const dir = join(path, ".luna");
  mkdirSync(dir, { recursive: true });
  const mcpServers = Object.fromEntries(
    [...Array.from({ length: 12 }, (_, i) => `local-${i}`), "password=hidden-value"].map((k) => [
      k,
      { command: "never-run" },
    ]),
  );
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers }));
  writeFileSync(join(dir, "permissions.toml"), '[permissions]\ndeny = ["skill"]\n');
  expect((await run("/skills")).text).toContain("правилами");
  const first = await run("/mcp");
  expect(first.text).toContain("/mcp 2");
  expect(first.text + (await run("/mcp", "2")).text).not.toContain("hidden-value");
  expect((await run("/tools")).text).toContain("после запуска");
  expect(built).toEqual([]);
});

test("в теме запрещены переходы на другую ветку и смена закреплённого чата", async () => {
  const { ctx, state, turn, run, id } = setup();
  turn();
  ctx.threadId = 42;
  for (const cmd of ["/branches", "/fork"]) {
    const msg = await run(cmd);
    expect(msg.text).toContain("основном диалоге");
    expect(msg.buttons.some((b) => b.data.startsWith("/chat "))).toBe(false);
  }
  expect(state.log.children(id)).toHaveLength(0);
});

function editHarness(f: ReturnType<typeof setup>, accepted = true) {
  const submitted: { id: string; text: string; ids: string[] }[] = [];
  const send = async (arg: string) => {
    await channelCommand({ ...f.ctx, command: "/edit", arg }, (id, text, ids) => {
      submitted.push({ id, text, ids });
      return accepted;
    });
    return f.replies.at(-1);
  };
  const propose = async (arg = "Новый вопрос") => {
    const prompt = await send(arg);
    const approve = prompt?.buttons.find((b) => b.data.startsWith("/edit c"));
    if (!approve) throw Error(`Нет подтверждения: ${prompt?.text}`);
    expect(approve.data).toMatch(/^\/edit c[a-f0-9]{32}$/);
    return approve.data.slice(6);
  };
  return { submitted, send, propose };
}

test("/edit создаёт версию с прежними настройками и отправляет текст один раз после подтверждения", async () => {
  const f = setup("edit", true, "session");
  const {
    ctx,
    id,
    turn,
    state: { log },
    run,
    routes,
  } = f;
  await run("/model", "qwen2.5-coder");
  const first = turn(id, "first");
  turn(id, "second");
  turn(id, "third");
  const original = log.records(id);
  const e = editHarness(f);
  const token = await e.propose("#2 Текст  с\nпереносом");
  expect(log.children(id)).toEqual([]);
  expect(e.submitted).toEqual([]);
  await e.send(token);
  const version = log.children(id)[0];
  if (!version) throw Error(f.replies.at(-1)?.text);
  expect(version).toMatchObject({
    forkSeq: first,
    meta: {
      thread: { rootId: id, chatId: id, editParentId: id, editTurnId: "second", editIndex: 1 },
    },
  });
  expect(log.records(id)).toEqual(original);
  expect(routes.selected(binding)?.grant.session).toBe(version.id);
  const rt = await f.state.runtimes.get(version.id, f.path);
  expect(rt.state.model).toBe("qwen2.5-coder");
  await e.send(token);
  expect(e.submitted).toEqual([{ id: version.id, text: "Текст  с\nпереносом", ids: [] }]);
  const scope = ctx.scopeFor(version.id);
  if (!scope) throw Error("Нет версии");
  ctx.sessionId = version.id;
  ctx.scope = scope;
  expect((await run("/branches", "versions")).buttons.some((b) => b.data.endsWith(id))).toBe(true);
});

test("/edit сохраняет только исходный чат при отказе, отмене и отсутствии интеграции", async () => {
  const f = setup();
  f.turn();
  const e = editHarness(f, false);
  await e.send((await e.propose()).replace(/^c/, "x"));
  expect(e.submitted).toEqual([]);
  await f.run("/edit", "Не отправлять");
  expect(f.state.log.children(f.id)).toEqual([]);
  await e.send(await e.propose());
  expect(e.submitted.length).toBe(1);
  expect(f.state.log.children(f.id)).toEqual([]);
  expect(f.routes.selected(binding)?.grant.session).toBe(f.id);
});

test("/edit отбрасывает старые подтверждения, скрытые ходы, темы и секреты", async () => {
  const f = setup();
  f.turn();
  const e = editHarness(f);
  const old = await e.propose();
  f.turn(f.id, "new");
  await e.send(old);
  const token = await e.propose();
  const rt = await f.state.runtimes.get(f.id, f.path);
  rt.setAccess("full");
  await e.send(token);
  const undo = await e.propose();
  f.state.log.append(f.id, "rewound", { turn_id: "new" });
  await e.send(undo);
  expect((await e.send("#2 Текст"))?.buttons.some((b) => b.data.startsWith("/edit c"))).toBe(false);
  expect(JSON.stringify(await e.send("api_key=HIDDEN"))).not.toContain("HIDDEN");
  f.ctx.threadId = 12;
  expect((await e.send("Текст"))?.text).toContain("основном диалоге");
  delete f.ctx.threadId;
  const revoke = await e.propose();
  f.routes.configure(binding, [{ path: f.path, access: "edit", chats: false }]);
  f.routes.configure(binding, [{ path: f.path, access: "edit", chats: true }]);
  await e.send(revoke);
  expect(e.submitted).toEqual([]);
  expect(f.state.log.children(f.id)).toEqual([]);
});

test("/fork #2 выбирает предыдущий видимый ответ, не включает более поздние сообщения", async () => {
  const {
    turn,
    id,
    state: { log },
    run,
  } = setup();
  const first = turn(id, "first");
  turn(id, "hidden");
  log.append(id, "rewound", { turn_id: "hidden" });
  turn(id, "last");
  await run("/fork", "#2 Проверка");
  expect(log.children(id)[0]).toMatchObject({
    title: "Проверка",
    forkSeq: first,
    meta: { thread: { forkTurnId: "first" } },
  });
  await run("/fork", "#9 Не найден");
  expect(log.children(id)).toHaveLength(1);
});

test("списки профилей, моделей и инструментов учитывают права текущего чата", async () => {
  const f = setup("read", true, "full");
  for (const cmd of ["/model", "/profile"]) {
    expect((await f.run(cmd, "page 1")).text).toContain("только просмотр");
  }
  const rt = await f.state.runtimes.get(f.id, f.path);
  const bundle = await rt.bundle();
  expect(bundle.agent.toolNames).toContain("execute");
  const tools = (await f.run("/tools")).text;
  expect(tools).toContain("read_file");
  expect(tools).not.toMatch(/execute|write_file|edit_file|task\b/);
  expect((await f.run("/edit", "Новый текст")).text).toContain("права");
  const hidden = setup("edit", false);
  for (const cmd of ["/model", "/profile", "/plugins", "/mcp", "/skills", "/tools", "/agents"])
    expect((await hidden.run(cmd)).text).toContain("доступ к чатам");
  expect(hidden.state.runtimes.peek(hidden.id)).toBeNull();
});

function commandReview(f: ReturnType<typeof setup>) {
  const work = new ChannelWork(f.state);
  const ask = async (command: string, arg: string) => {
    const prompt = await f.run(command, arg);
    const confirm = prompt.buttons.find((b) => b.data.startsWith("/approve w"))?.data;
    if (!confirm) throw Error(prompt.text);
    expect(confirm).toMatch(/^\/approve w[0-9a-f]{32}$/);
    expect(prompt.buttons.some((b) => b.data === confirm.replace("/approve", "/reject"))).toBe(
      true,
    );
    return { prompt, token: confirm.slice(9) };
  };
  const answer = async (arg: string, ok = true, extra: Partial<ChannelContext> = {}) => {
    expect(
      await work.command({ ...f.ctx, ...extra, command: ok ? "/approve" : "/reject", arg }),
    ).toBe(true);
    return f.replies.at(-1);
  };
  return { ask, answer, work };
}

function projectSkill(
  f: ReturnType<typeof setup>,
  body = "PRIVATE_BODY",
  scope: "user" | "project" = "project",
) {
  const dir = join(
    scope === "project" ? join(f.path, ".luna") : userConfigDir(f.state.env),
    "skills",
    "orders",
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: orders\ndescription: PRIVATE_DESCRIPTION\n---\n${body}`,
  );
}

function isEnabled(
  f: ReturnType<typeof setup>,
  kind: "mcp" | "skill",
  scope: "user" | "project" = "project",
) {
  return extensionItems(f.path, f.state.env).find(
    (i) => i.scope === scope && i.kind === kind && i.name === "orders",
  )?.enabled;
}

test("перед переключением навыка проверяется очередь даже выгруженного чата проекта", async () => {
  const f = setup("edit", true, "session");
  projectSkill(f);
  const { ask, answer } = commandReview(f);
  const request = await ask("/skills", "off orders");
  const store = f.state.log.channels();
  const other = f.state.log.create(f.path);
  const seq = store.putLocal(other, "tui", "one", "Итоги", "{}");
  if (seq === null) throw Error("Нет ожидающего сообщения");
  store.pauseQueue(other, "На паузе");
  expect((await answer(request.token))?.text).toContain("Проект занят");
  expect(isEnabled(f, "skill")).toBe(true);
  expect(f.state.runtimes.peek(other)).toBeNull();
  store.setPending(other, seq, "remove");
  const unrelated = f.state.log.create(toAbsPath(join(f.path, "another")));
  store.putLocal(unrelated, "desktop", "two", "Итоги", "{}");
  await answer((await ask("/skills", "off orders")).token);
  expect(isEnabled(f, "skill")).toBe(false);
});

test("Telegram · проектный навык переключается один раз после подтверждения, глобальный остаётся прежним", async () => {
  const f = setup("edit", true, "session");
  const { ask, answer } = commandReview(f);
  projectSkill(f, "USER_BODY", "user");
  projectSkill(f);
  const other = f.state.log.create(f.path);
  const rt = await f.state.runtimes.get(other, f.path);
  const invalidate = spyOn(rt, "invalidateExtensions");
  try {
    expect((await f.run("/skills")).text).toContain("/skills off");
    const a = await ask("/skills", "off orders");
    expect(a.prompt.text).toContain("всех чатов проекта");
    expect(isEnabled(f, "skill")).toBe(true);
    await answer(a.token, false);
    await answer(a.token);
    expect(isEnabled(f, "skill")).toBe(true);
    const b = await ask("/skills", "off orders");
    await answer(b.token, true, { threadId: 42 });
    expect(isEnabled(f, "skill")).toBe(true);
    await answer(b.token);
    expect(isEnabled(f, "skill")).toBe(false);
    expect(isEnabled(f, "skill", "user")).toBe(true);
    expect((await f.run("/skills")).text).toContain("orders · выключено");
    await answer((await ask("/skills", "on orders")).token);
    await answer(b.token);
    expect(isEnabled(f, "skill")).toBe(true);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.replies)).not.toMatch(/USER_BODY|PRIVATE_|\.luna\//);
    expect(f.built).toEqual([]);
  } finally {
    invalidate.mockRestore();
  }
});

test("Telegram · переключатель привязан к версии файла, разрешению, режиму и открытому чату", async () => {
  const f = setup();
  projectSkill(f);
  const { ask, answer, work } = commandReview(f);
  const first = await ask("/skills", "off orders");
  projectSkill(f, "CHANGED");
  await answer(first.token);
  expect(isEnabled(f, "skill")).toBe(true);
  const rt = await f.state.runtimes.get(f.id, f.path);
  const mode = await ask("/skills", "off orders");
  rt.setAccess("full");
  await answer(mode.token);
  expect(isEnabled(f, "skill")).toBe(true);
  const revoked = await ask("/skills", "off orders");
  work.revoke(binding);
  await answer(revoked.token);
  expect(isEnabled(f, "skill")).toBe(true);
  const blocked = await ask("/skills", "off orders");
  writeFileSync(
    join(f.path, ".luna", "permissions.toml"),
    '[permissions]\ndeny=["manage_skills:*"]\n',
  );
  await answer(blocked.token);
  expect(isEnabled(f, "skill")).toBe(true);
  expect(
    (await f.run("/skills", "off orders")).buttons.some((b) => b.data.startsWith("/approve")),
  ).toBe(false);
});

test("Telegram · запрет изменений в read, без истории, при привязанном профиле и вне проекта", async () => {
  for (const f of [setup("read", true, "full"), setup("edit", false), setup()]) {
    projectSkill(f);
    if (f.ctx.scope.access === "edit" && f.ctx.scope.history) await f.run("/profile", "developer");
    expect(
      (await f.run("/skills", "off orders")).buttons.some((b) => b.data.startsWith("/approve")),
    ).toBe(false);
    expect(isEnabled(f, "skill")).toBe(true);
  }
  const f = setup();
  projectSkill(f, "PRIVATE_BODY", "user");
  for (const arg of ["off orders", "on ../orders", "install orders", "on unknown"]) {
    expect((await f.run("/skills", arg)).buttons.some((b) => b.data.startsWith("/approve"))).toBe(
      false,
    );
  }
  expect(isEnabled(f, "skill", "user")).toBe(true);
});

test("Telegram · MCP возвращается только в прежнем составе, без подключения и раскрытия аргументов", async () => {
  const f = setup("edit", true, "full");
  const { ask, answer } = commandReview(f);
  const dir = join(f.path, ".luna");
  mkdirSync(dir, { recursive: true });
  const configure = (arg: string) =>
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({ mcpServers: { orders: { command: "never-run", args: [arg] } } }),
    );
  configure("PRIVATE_ARGS");
  const item = { kind: "mcp" as const, scope: "project" as const, name: "orders" };
  setEnabled(f.path, f.state.env, item, false);
  expect(
    (await f.run("/mcp", "on orders")).buttons.some((b) => b.data.startsWith("/approve")),
  ).toBe(false);
  setEnabled(f.path, f.state.env, item, true);
  await answer((await ask("/mcp", "off orders")).token);
  expect(isEnabled(f, "mcp")).toBe(false);
  const on = await ask("/mcp", "on orders");
  expect(on.prompt.text).toContain("передавать ему данные");
  await answer(on.token);
  expect(isEnabled(f, "mcp")).toBe(true);
  await answer((await ask("/mcp", "off orders")).token);
  const changed = await ask("/mcp", "on orders");
  configure("CHANGED_ARGS");
  await answer(changed.token);
  expect(isEnabled(f, "mcp")).toBe(false);
  expect(
    (await f.run("/mcp", "on orders")).buttons.some((b) => b.data.startsWith("/approve")),
  ).toBe(false);
  expect(f.built).toEqual([]);
  expect(JSON.stringify(f.replies)).not.toMatch(/never-run|PRIVATE_ARGS|CHANGED_ARGS/);
});

test("Telegram · новый адресат профиля подтверждается только в пустом чате", async () => {
  const f = setup("edit", true, "full");
  const { ask, answer } = commandReview(f);
  new ProfileStore(f.state.env).save(f.path, "project", {
    name: "Помощник",
    instructions: "PRIVATE_PROMPT",
    capabilities: ["read"],
    components: [],
    delegates: [],
    plugins: [],
    target: { provider: "ollama", model: "qwen3-coder" },
  });
  const rt = await f.state.runtimes.get(f.id, f.path);
  const change = await ask("/profile", "Помощник");
  expect(change.prompt.text).toContain("qwen3-coder");
  expect(rt.binding()).toBeNull();
  f.turn();
  await answer(change.token);
  expect(rt.binding()).toBeNull();
  expect((await f.run("/profile", "Помощник")).text).toContain("/new");
  f.state.log.setTitle(f.id, "Первый вопрос");
  const empty = f.routes.current(binding, true);
  expect(empty).not.toBe(f.id);
  if (!empty) throw Error("Не создан новый чат");
  const scope = f.ctx.scopeFor(empty);
  if (!scope) throw Error("Нет чата");
  f.ctx.sessionId = empty;
  f.ctx.scope = scope;
  const approved = await ask("/profile", "Помощник");
  await answer(approved.token);
  expect(f.state.runtimes.peek(empty)?.binding()?.record.spec.name).toBe("Помощник");
  expect(JSON.stringify(f.replies)).not.toContain("PRIVATE_PROMPT");
  expect(f.built).toEqual([]);
});

test("Telegram · подтверждение прежнего маршрута старого чата сверяет учётку заново", async () => {
  // The host policy is fixed at startup. This fixture needs a provider-capable host.
  const f = setup("edit", true, "ask", "online");
  const { ask, answer } = commandReview(f);
  const env = f.state.env;
  env.LUNA_PROVIDER = "anthropic";
  env.LUNA_MODEL = "local-choice";
  env.ANTHROPIC_API_KEY = "MOCK_ACCOUNT_FIRST";
  const rt = await f.state.runtimes.get(f.id, f.path);
  f.turn();
  f.state.log.setMeta(f.id, { initialRoute: rt.routeKey(rt.baseConfig()) });
  const first = await ask("/profile", "analyst");
  expect(first.prompt.text).toContain("истории чата");
  env.ANTHROPIC_API_KEY = "MOCK_ACCOUNT_SECOND";
  await answer(first.token);
  expect(rt.binding()).toBeNull();
  await answer((await ask("/profile", "analyst")).token);
  expect(rt.binding()?.record.ref.id).toBe("analyst");
  expect(JSON.stringify(f.replies)).not.toContain("MOCK_ACCOUNT");
  expect(f.built).toEqual([]);
});
