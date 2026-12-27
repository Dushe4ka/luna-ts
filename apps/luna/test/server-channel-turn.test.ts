import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, jsonTool, ok, toAbsPath, Workspace } from "@luna/core";
import { messageText, type TurnEvent, userMessage } from "@luna/protocol";
import {
  approveTelegramFile,
  attachmentTool,
  type SendFile,
  TelegramPolicy,
} from "../src/channels/files.ts";
import { saveAttachmentTool } from "../src/channels/inbox.ts";
import { textFileTool } from "../src/channels/text-file.ts";
import { builtins } from "../src/profiles/presets.ts";
import { resolveProfile } from "../src/profiles/resolve.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { personalDir } from "../src/server/personal.ts";
import type { SessionRuntime } from "../src/server/runtime.ts";
import { RUN_DONE, startChannelTurn, usesSessionAgent } from "../src/server/turns.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let tmp: string;
let app: LunaApp;
let rt: SessionRuntime;
let provider: FakeProvider;
let trusted: boolean;
let allowed: boolean;
let accepted: number;
let events: TurnEvent[];
const answer = FakeProvider.text("готово");
const write = FakeProvider.call("write_file", { file_path: "new.txt", content: "ok" });
const exists = () => existsSync(join(rt.workdir, "new.txt"));
const names = (step = 0) => provider.requests[step]?.tools.map((t) => t.name);

beforeEach(async () => {
  const setup = makeEnv("server-channel-");
  tmp = setup.tmp;
  trusted = allowed = true;
  accepted = 0;
  events = [];
  provider = new FakeProvider([answer]);
  app = makeApp(setup.env, { wrap: () => provider, trustCheck: () => trusted });
  const dir = join(tmp, "project");
  mkdirSync(dir);
  rt = await app.state.runtimes.get("chat", toAbsPath(dir));
  rt.setAccess("full");
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

type Options = Parameters<typeof startChannelTurn>[0];
function start(overrides: Partial<Options> = {}) {
  return rt.lock.run(() =>
    startChannelTurn({
      state: app.state,
      runtime: rt,
      content: "Запрос",
      turnId: "123:456",
      materialIds: [],
      allowed: () => allowed,
      onEvent: (event) => events.push(event),
      extraTools: [],
      appendSystem: "ONLY_THIS_TURN",
      access: "ask",
      onAccept: () => {
        accepted++;
      },
      ...overrides,
    }),
  );
}

async function finish() {
  const info = await app.state.manager.wait(rt.id);
  await Promise.all(app.state.finishing);
  return info.status;
}

async function draft() {
  const text = "данные из D8";
  const { materials } = app.state;
  const item = await materials.upload(
    rt.id,
    {
      displayName: "report.txt",
      mediaType: "text/plain",
      requestId: crypto.randomUUID(),
    },
    (async function* () {
      yield Buffer.from(text);
    })(),
  );
  materials.finishExtraction(rt.id, item.id, [{ locator: "text", text }]);
  return item.id;
}

function approve(event: TurnEvent) {
  events.push(event);
  if (event.event === "approval_needed") {
    for (const item of event.value.action_requests)
      rt.session.decide(item.call_id, { type: "approve" });
  }
}

test("один агент, контекст Desktop и afterTurn, без переноса инструментов и промпта канала", async () => {
  provider = new FakeProvider([FakeProvider.call("channel_probe", {}), answer, write, answer]);
  rt.state.model = "session-model";
  rt.session.append("user", { message: userMessage("Локальная история") });
  const { agent } = await rt.bundle();
  const after = spyOn(rt, "afterTurn");
  const notices = spyOn(app.state.turnDeps, "deliverNotices");
  const seen: string[] = [];
  const probe = jsonTool({
    name: "channel_probe",
    description: "test",
    properties: {},
    mutating: false,
    describe: () => "probe",
    async run(_, ctx) {
      seen.push(ctx.agent === agent ? ctx.agent.policy.level : "other");
      return ok("probe");
    },
  });
  const info = await start({ extraTools: [probe] });
  expect(info).toMatchObject({ telegram: true, silent: true, origin: "message" });
  expect(usesSessionAgent(info)).toBe(true);
  expect(await finish()).toBe("done");
  expect(seen).toEqual(["ask"]);
  expect(accepted).toBe(1);
  expect(events[0]).toMatchObject({ event: "turn_started", turn_id: "123:456" });
  expect(events.at(-1)?.event).toBe("turn_done");
  expect(provider.requests[0]?.model).toBe("session-model");
  expect(provider.requests[0]?.messages.map(messageText)).toContain("Локальная история");
  expect(provider.requests[1]?.system).toContain("ONLY_THIS_TURN");
  expect(names()).toContain("channel_probe");
  expect(notices).not.toHaveBeenCalled();
  expect(after).toHaveBeenCalledTimes(1);
  expect(rt.session.records().some((e) => e.type === RUN_DONE)).toBe(false);
  expect(app.state.manager.hasListeners(rt.id)).toBe(false);
  expect((await rt.bundle()).agent).toBe(agent);
  expect(agent.policy.level).toBe("full");
  expect(rt.state.access).toBe("full");
  const count = events.length;
  app.state.manager.start(agent, rt.session, "Desktop");
  expect(await finish()).toBe("done");
  expect(exists()).toBe(true);
  expect(names(2)).not.toContain("channel_probe");
  expect(provider.requests[2]?.system).not.toContain("ONLY_THIS_TURN");
  expect(events).toHaveLength(count);
});

for (const [host, access] of [
  ["full", "ask"],
  ["ask", "full"],
] as const) {
  test(`хост ${host}, канал ${access} — старт сразу, подтверждение через onEvent`, async () => {
    rt.setAccess(host);
    provider = new FakeProvider([write, answer]);
    const ready = Promise.withResolvers<string>();
    const info = await start({
      access,
      onEvent(event) {
        if (event.event === "approval_needed")
          ready.resolve(event.value.action_requests[0]?.call_id ?? "");
      },
    });
    const call = await ready.promise;
    expect(info.status).toBe("waiting");
    expect(rt.lock.locked).toBe(false);
    expect(exists()).toBe(false);
    rt.session.decide(call, { type: "approve", always: "write_file(new.txt)" });
    expect(await finish()).toBe("done");
    expect(exists()).toBe(true);
    expect(rt.currentBundle?.agent.policy.rules.allow).not.toContain("write_file(new.txt)");
  });
}

test("отзыв при подтверждении останавливает пачку до записи и следующего запроса", async () => {
  provider = new FakeProvider([write, answer]);
  await start({
    onEvent(event) {
      if (event.event === "approval_needed") allowed = false;
      approve(event);
    },
  });
  expect(await finish()).toBe("cancelled");
  expect(exists()).toBe(false);
  expect(provider.requests).toHaveLength(1);
});

test("отмена из шлюза во время ожидания снимает решение и подписку", async () => {
  provider = new FakeProvider([write, answer]);
  const ready = Promise.withResolvers<void>();
  await start({
    onEvent(event) {
      if (event.event === "approval_needed") ready.resolve();
    },
  });
  await ready.promise;
  allowed = false;
  app.state.manager.cancel(rt.id);
  expect(await finish()).toBe("cancelled");
  expect(rt.session.pendingApprovals()).toHaveLength(0);
  expect(app.state.manager.hasListeners(rt.id)).toBe(false);
  expect(exists()).toBe(false);
});

test("отзыв во время подготовки освобождает D8, повтор использует исходный turnId", async () => {
  const id = await draft();
  app.state.turnDeps.beforeTurn = async () => {
    allowed = false;
  };
  await expect(start({ materialIds: [id] })).rejects.toThrow("access_changed");
  expect(accepted).toBe(0);
  expect(provider.requests).toHaveLength(0);
  expect(app.state.materials.resolveAttachments(rt.id, [id])).toHaveLength(1);
  allowed = true;
  app.state.turnDeps.beforeTurn = async () => {};
  await start({ materialIds: [id] });
  expect(await finish()).toBe("done");
  await expect(start({ materialIds: [id] })).rejects.toThrow("submission_exists");
  expect(accepted).toBe(1);
});

test("onAccept и приём вложения откатываются вместе с записью пользователя", async () => {
  const id = await draft();
  await start({
    materialIds: [id],
    onAccept() {
      throw Error("lost grant");
    },
  });
  expect(await finish()).toBe("failed");
  expect(app.state.materials.isAcceptedInput(rt.id, id)).toBe(false);
  expect(rt.session.records().some((e) => e.type === "user")).toBe(false);
  expect(provider.requests).toHaveLength(0);
});

test("план хоста сохраняет запрет записи даже для полного управления", async () => {
  rt.setPlan(true);
  provider = new FakeProvider([write, answer]);
  await start({ access: "full" });
  expect(await finish()).toBe("done");
  expect(exists()).toBe(false);
  expect(events).toContainEqual(expect.objectContaining({ event: "tool_finished", ok: false }));
});

for (const personal of [true, false]) {
  test(`D8 в ${personal ? "Личном" : "профиле Аналитик"} — чтение вложения без выдачи новых прав`, async () => {
    if (personal) {
      const dir = personalDir(app.state.env);
      mkdirSync(dir, { recursive: true });
      rt = await app.state.runtimes.get("personal", toAbsPath(dir));
      writeFileSync(join(dir, "note.txt"), "DISK_CONTENT");
    } else {
      const record = builtins().find((r) => r.ref.id === "analyst");
      if (!record) throw Error("analyst");
      const { card, recipientIds } = resolveProfile(record, rt.profileContext());
      await rt.bindProfile({ version: 1, record, reviewId: card.reviewId }, recipientIds);
    }
    const id = await draft();
    provider = new FakeProvider([FakeProvider.call("read_attachment", { id }), write, answer]);
    await start({ access: "full", materialIds: [id], content: personal ? "Прочти @note.txt" : "" });
    expect(await finish()).toBe("done");
    expect(names()).toContain("read_attachment");
    expect(names()).not.toContain("write_file");
    expect(names()).not.toContain("execute");
    expect(exists()).toBe(false);
    const request = provider.requests[0];
    expect(JSON.stringify(request?.messages)).toContain("данные из D8");
    expect(events).toContainEqual(
      expect.objectContaining({ event: "tool_finished", name: "read_attachment", ok: true }),
    );
    if (personal) {
      expect(names()).not.toContain("read_file");
      expect(names()).not.toContain("search_documents");
      expect(JSON.stringify(request)).not.toContain("DISK_CONTENT");
    } else {
      expect(request?.system).toContain("Сравни данные");
      expect(events[0]).toMatchObject({ author: { name: "Аналитик" } });
    }
    expect(app.state.materials.isAcceptedInput(rt.id, id)).toBe(true);
  });
}

test("deny read_file действует на @путь, изображение и закрепление даже после сборки агента", async () => {
  await rt.bundle();
  const dir = join(rt.workdir, ".luna");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "permissions.toml"),
    '[permissions]\ndeny = ["read_file:private.*", "read_file:hidden.txt"]\n',
  );
  for (const name of ["hidden.txt", "private.txt", "private.png", "public.txt", "pinned.txt"])
    writeFileSync(join(rt.workdir, name), `content of ${name}`);
  rt.state.pinned.add("hidden.txt", "pinned.txt");
  await start({ content: "Прочти @./private.txt @private.png @public.txt", access: "full" });
  expect(await finish()).toBe("done");
  const text = JSON.stringify(provider.requests[0]?.messages);
  expect(text).not.toContain("content of hidden.txt");
  expect(text).not.toContain("content of private.txt");
  expect(text).not.toContain('"type":"image"');
  expect(text).toContain("content of public.txt");
  expect(text).toContain("content of pinned.txt");
  expect(rt.state.pinned.paths).toEqual(["hidden.txt", "pinned.txt"]);
});

test("readOnly оставляет отправку проекта и текста с отдельным согласием без права записи", async () => {
  writeFileSync(join(rt.workdir, "note.txt"), "project");
  const workspace = new Workspace(rt.workdir);
  const policy = new TelegramPolicy(workspace, app.state, true);
  const budget = { requests: 0 };
  const sent: string[] = [];
  const send: SendFile = async ({ bytes }) => {
    sent.push(Buffer.from(bytes).toString());
    return true;
  };
  const canSend = () => allowed;
  const extraTools = [
    attachmentTool(workspace, policy, canSend, send, budget),
    textFileTool(app.state, rt.workdir, true, policy, canSend, send, budget),
  ];
  provider = new FakeProvider([
    FakeProvider.call("send_file", { file_path: "note.txt" }),
    FakeProvider.call("send_text_file", { filename: "new.txt", content: "text" }),
    answer,
  ]);
  const before: string[][] = [];
  await start({
    readOnly: true,
    access: "full",
    extraTools,
    onEvent(event) {
      if (event.event !== "approval_needed") return;
      for (const item of event.value.action_requests) {
        before.push([...sent]);
        approveTelegramFile(rt.session, item.call_id);
      }
    },
  });
  expect(await finish()).toBe("done");
  expect(names()).toContain("send_file");
  expect(names()).toContain("send_text_file");
  expect(names()).not.toContain("write_file");
  expect(before).toEqual([[], ["project"]]);
  expect(sent).toEqual(["project", "text"]);
  expect(exists()).toBe(false);
});

test("save_attachment требует разовое подтверждение при full и недоступен в readOnly", async () => {
  const id = await draft();
  const tool = saveAttachmentTool(
    app.state,
    rt.id,
    [id],
    { binding: "pair", version: "v", project: rt.workdir, access: "edit", shared: true },
    new TelegramPolicy(new Workspace(rt.workdir), app.state, true),
    () => allowed,
  );
  const save = FakeProvider.call("save_attachment", { index: 1, file_path: "new.txt" });
  provider = new FakeProvider([save, answer, save, answer]);
  await start({ access: "full", onEvent: approve, extraTools: [tool], materialIds: [id] });
  expect(await finish()).toBe("done");
  expect(events.filter((e) => e.event === "approval_needed")).toHaveLength(1);
  expect(readFileSync(join(rt.workdir, "new.txt"), "utf8")).toBe("данные из D8");
  await start({
    turnId: "123:457",
    access: "full",
    readOnly: true,
    extraTools: [tool],
    materialIds: [await draft()],
  });
  expect(await finish()).toBe("done");
  expect(names(2)).not.toContain("save_attachment");
  expect(names(2)).not.toContain("write_file");
});

for (const native of [true, false]) {
  test(`расписание в теме, ${native ? "meta.telegram с историей" : "общий чат Desktop"}`, async () => {
    const binding = "a".repeat(48);
    const version = "project";
    const historyVersion = "chats";
    if (native)
      app.state.log.setMeta(rt.id, { telegram: { binding, project: rt.workdir, version } });
    app.state.planner.setDelivery({
      resolve: (_id, _dir, shared) => ({ id: binding, version: shared ? historyVersion : version }),
      historyVersion: () => historyVersion,
      async send() {
        throw Error("delivery not expected");
      },
    });
    provider = new FakeProvider([
      FakeProvider.call("schedule_task", {
        kind: "reminder",
        task_title: "Ревью",
        text: "Начать",
        type: "once",
        in_seconds: 60,
      }),
      answer,
    ]);
    await start({ threadId: 42, historyVersion: native ? historyVersion : undefined });
    expect(await finish()).toBe("done");
    expect(app.state.log.planner().forSession(rt.id)).toMatchObject([
      {
        origin: "telegram",
        state: "active",
        turnId: "123:456",
        binding: {
          id: binding,
          threadId: 42,
          version: native ? version : historyVersion,
          ...(native && { historyVersion }),
        },
      },
    ]);
  });
}

test("недоверенный проект отклоняется до сборки агента", async () => {
  trusted = false;
  await expect(start()).rejects.toThrow("access_changed");
  expect(rt.currentBundle).toBeNull();
});
