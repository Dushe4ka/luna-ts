import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { OpenDialogOptions } from "electron";
import { createPluginSourcePicker } from "../src/main/plugin-source.ts";

let tmp: string, folder: string, key: string;
const secret = "a".repeat(64);
const ticket = "7e9ef298-0865-4222-aa6e-b001dc726530";
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "plugin-"));
  folder = join(tmp, "Съёмный диск", "Пакет команды");
  mkdirSync(folder, { recursive: true });
  key = join(tmp, "server-source.key");
  writeFileSync(key, JSON.stringify({ port: 4321, secret }), { mode: 0o600 });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup() {
  const calls: { options: RequestOptions; body: string }[] = [];
  const dialogs: OpenDialogOptions[] = [];
  const state = {
    connection: { url: "http://127.0.0.1:4321", token: "TEST", version: "1" },
    task: { id: "s" },
    trusted: true,
    choose: async (): Promise<string | null> => folder,
    reply: async () => Response.json({ ticket, path: folder, secret }),
  };
  const pick = createPluginSourcePicker({
    server: () => state.connection,
    pluginSession: () => state.task,
    pluginSourceKeyPath: () => key,
    showPluginDialog: async (options) => {
      dialogs.push(options);
      return state.choose();
    },
    request: (options, respond) => {
      const req = new PassThrough();
      req.once("data", async (body) => {
        calls.push({ options, body: body.toString() });
        try {
          const reply = await state.reply();
          const res = Object.assign(new PassThrough(), {
            statusCode: reply.status,
            headers: Object.fromEntries(reply.headers.entries()),
          });
          respond(res as unknown as IncomingMessage);
          res.end(await reply.text());
        } catch (error) {
          req.emit("error", error);
        }
      });
      return req as unknown as ClientRequest;
    },
  });
  return { state, dialogs, calls, pick, current: () => state.trusted };
}

test("в renderer уходят только билет и имя, подтверждение идёт только локальному серверу", async () => {
  const { pick, state, dialogs, calls, current } = setup();
  for (const [kind, name] of [
    ["folder", "Пакет команды"],
    ["zip", "Мой архив.ZIP"],
    ["mcp", ".mcp.json"],
    ["catalog", "catalog.json"],
  ] as const) {
    const path = kind === "folder" ? folder : join(folder, name);
    if (kind !== "folder") writeFileSync(path, "не передавать содержимое");
    state.choose = async () => path;
    expect(await pick("s", kind, current)).toEqual({ ticket, name });
    expect(dialogs.at(-1)?.properties).toContain(kind === "folder" ? "openDirectory" : "openFile");
    const req = calls.at(-1);
    expect(req?.options.hostname).toBe("127.0.0.1");
    expect(req?.options.port).toBe(4321);
    expect(req?.options.path).toBe("/sessions/s/plugins/local-source");
    expect(req?.options.agent).toBe(false);
    expect(req?.options.method).toBe("POST");
    expect(JSON.parse(String(req?.body))).toEqual({ kind, path });
    const headers = new Headers(req?.options.headers as Record<string, string>);
    expect(headers.get("authorization")).toBe("Bearer TEST");
    expect(headers.get("x-luna-source-secret")).toBe(secret);
  }
});

test("отмена, чужая сессия и смена задачи или сервера до ответа диалога не отправляют путь", async () => {
  const { pick, current, state, calls, dialogs } = setup();
  expect(await pick("other", "folder", current)).toBeNull();
  expect(dialogs).toHaveLength(0);
  state.choose = async () => null;
  expect(await pick("s", "folder", current)).toBeNull();
  state.choose = async () => {
    state.task = { id: "s" };
    return folder;
  };
  expect(await pick("s", "folder", current)).toBeNull();
  state.choose = async () => {
    state.connection = { ...state.connection, token: "new" };
    return folder;
  };
  expect(await pick("s", "folder", current)).toBeNull();
  expect(calls).toHaveLength(0);
  expect(dialogs).toHaveLength(3);
});

test("параллельный диалог и запоздалый ответ после смены окна отбрасываются", async () => {
  const { pick, current, state, dialogs } = setup();
  state.reply = async () => {
    state.trusted = false;
    return Response.json({ ticket });
  };
  const waiting = pick("s", "folder", current);
  expect(await pick("s", "folder", current)).toBeNull();
  expect(await waiting).toBeNull();
  expect(dialogs).toHaveLength(1);
});

test("нелокальный сервер, несовпадение порта и неподходящий тип не получают секрет", async () => {
  const { pick, current, state, calls } = setup();
  await expect(pick("s", "zip", current)).rejects.toThrow("заново");
  state.connection.url = "http://127.0.0.1:4322";
  await expect(pick("s", "folder", current)).rejects.toThrow("заново");
  state.connection.url = "https://example.invalid";
  await expect(pick("s", "folder", current)).rejects.toThrow("заново");
  expect(calls).toHaveLength(0);
});

test("ошибки ОС и сервера не раскрывают путь, ключ или посторонний ответ", async () => {
  const { pick, current, state } = setup();
  state.reply = async () => {
    throw new Error(secret + folder);
  };
  await expect(pick("s", "folder", current)).rejects.toThrow(
    /^Не удалось подтвердить выбор. Выберите источник заново\.$/,
  );
  state.reply = async () => Response.json({ ticket: secret });
  await expect(pick("s", "folder", current)).rejects.toThrow("заново");
  state.choose = async () => {
    throw new Error(folder);
  };
  await expect(pick("s", "folder", current)).rejects.toThrow(
    /^Не удалось подтвердить выбор. Выберите источник заново\.$/,
  );
});

test("307 и 308 не передают секрет дальше, даже если ответ содержит билет", async () => {
  const { pick, current, state, calls } = setup();
  for (const status of [307, 308]) {
    state.reply = async () =>
      Response.json({ ticket }, { status, headers: { location: "http://127.0.0.1:9999/" } });
    await expect(pick("s", "folder", current)).rejects.toThrow("заново");
  }
  expect(calls).toHaveLength(2);
});

test("большой ответ с билетом отклоняется", async () => {
  const { pick, current, state } = setup();
  state.reply = async () => Response.json({ ticket, padding: "x".repeat(65536) });
  await expect(pick("s", "folder", current)).rejects.toThrow("заново");
});

test("нулевой порт не приводит к POST на стандартный порт даже при совпадении файла", async () => {
  const { pick, current, state, calls, dialogs } = setup();
  state.connection.url = "http://127.0.0.1:0";
  writeFileSync(key, JSON.stringify({ port: 0, secret }));
  await expect(pick("s", "folder", current)).rejects.toThrow("заново");
  expect(calls).toHaveLength(0);
  expect(dialogs).toHaveLength(0);
});
