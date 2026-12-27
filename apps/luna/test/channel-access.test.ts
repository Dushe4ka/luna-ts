import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { toAbsPath } from "@luna/core";
import { ChatAccess } from "../src/channels/access.ts";
import type { Button } from "../src/channels/menu.ts";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of close.splice(0)) await done();
});

async function setup(access: "edit" | "read" = "edit") {
  const { tmp, env } = makeEnv("chat-access-");
  const app = makeApp(env);
  close.push(async () => {
    await shutdown(app);
    cleanup(tmp);
  });
  const { state } = app;
  const routes = new ChannelRoutes(state);
  const binding = "owner";
  const path = toAbsPath(join(tmp, "Reports"));
  mkdirSync(path);
  routes.init(binding, "selected");
  const chats = (on: boolean) => routes.configure(binding, [{ path, access, chats: on }]);
  chats(true);
  routes.select(binding, "Reports");
  const id = routes.current(binding);
  if (!id) throw Error("Нет чата");
  const rt = await state.runtimes.get(id, path);
  const menu = new ChatAccess();
  const run = async (arg: string, callback = false, threadId?: number) => {
    const scopeFor = (target: string) => {
      const info = state.log.info(target);
      return info ? routes.scope(binding, info) : null;
    };
    const scope = scopeFor(id);
    if (!scope) throw Error("Нет доступа");
    const out = { text: "", buttons: [] as Button[] };
    await menu.handle(
      {
        state,
        binding,
        sessionId: id,
        threadId,
        scope,
        control: "session",
        command: "/access",
        arg,
        routes,
        allowed: () => true,
        scopeFor,
        reply: (text, buttons) => {
          out.text = text;
          out.buttons = buttons ?? [];
        },
      },
      callback,
    );
    return out;
  };
  const full = async () => {
    const button = (await run("full")).buttons[0]?.data;
    if (!button?.startsWith("/access ")) throw Error("Нет подтверждения");
    return button.slice(8);
  };
  return { run, rt, full, chats };
}

test("отзыв и возврат истории не восстанавливают кнопку полного доступа", async () => {
  const { full, run, rt, chats } = await setup();
  const key = await full();
  chats(false);
  chats(true);
  expect((await run(key, true)).text).toContain("устарела");
  expect(rt.access()).toBe("ask");
});

test("старое подтверждение не работает после смены режима на компьютере и в чужой теме", async () => {
  const { full, run, rt } = await setup();
  const key = await full();
  rt.setAccess("auto");
  rt.setAccess("ask");
  expect((await run(key, true)).text).toContain("устарела");
  expect((await run(await full(), true, 7)).text).toContain("устарела");
  expect(rt.access()).toBe("ask");
});

test("в проекте с чтением можно посмотреть режим, но нельзя изменить его даже на более низкий", async () => {
  const { run, rt } = await setup("read");
  rt.setAccess("full");
  expect((await run("ask")).text).toContain("только для просмотра");
  expect(rt.access()).toBe("full");
});

test("в занятом чате нельзя повысить права через ранее выданное подтверждение", async () => {
  const { full, run, rt } = await setup();
  const key = await full();
  await rt.lock.run(async () => {
    expect((await run(key, true)).text).toContain("занят");
  });
  expect(rt.access()).toBe("ask");
});
