import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { LunaClient, type SendTurnOptions } from "@luna/client";
import { FakeProvider, Session, toAbsPath } from "@luna/core";
import { type MaterialReading, messageText } from "@luna/protocol";
import { acceptedReading } from "../src/materials/passages.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, type MakeAppOptions, makeApp, makeEnv } from "./support/server.ts";

const csv: MaterialReading = { encoding: "windows-1251", separator: ";", header: false };
const tsv: MaterialReading = { encoding: "utf-16be", separator: "\t", header: true };

async function draft(app: LunaApp, session: string, mediaType: string, bytes: Uint8Array) {
  const store = app.state.materials;
  const { id } = await store.upload(
    session,
    { requestId: crypto.randomUUID(), displayName: "table.csv", mediaType },
    (async function* () {
      yield bytes;
    })(),
  );
  store.finishExtraction(session, id, [{ locator: "text", text: "auto index" }]);
  return id;
}

function post(app: LunaApp, session: string, body: unknown) {
  return app.request(`/sessions/${session}/messages`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("CSV и TSV: настройки в контексте, продолжение, повторы, форк и повторное открытие", async () => {
  const { tmp, env } = makeEnv();
  const providers = new Map<string, FakeProvider>();
  const scripts: NonNullable<MakeAppOptions["scripts"]> = {};
  let app = makeApp(env, { providers, scripts });
  const client = new LunaClient({
    baseUrl: "http://local.test",
    token: "t",
    fetch: async (url, init) => app.request(url, init),
  });
  try {
    const session = Session.create(app.state.log, toAbsPath(tmp));
    const id = session.id;
    const bytes = Buffer.concat([Buffer.alloc(40000, 0xc0), Buffer.from([0x3b, 0xdf])]);
    const a = await draft(app, id, "text/csv", bytes);
    const b = await draft(
      app,
      id,
      "text/tab-separated-values",
      Buffer.from("\ufeffЯ\t🐈", "utf16le").swap16(),
    );
    scripts[id] = [
      FakeProvider.call("read_attachment", { id: a, offset: 39999 }, "read"),
      FakeProvider.text("готово"),
    ];
    const options: SendTurnOptions = {
      workdir: tmp,
      clientMessageId: crypto.randomUUID(),
      materialIds: [a, b],
      materialReadings: { [b]: tsv, [a.toUpperCase()]: csv },
    };
    const events = await Array.fromAsync(client.send(id, "таблицы", options));
    expect(events.at(-1)?.event).toBe("turn_done");
    const requests = providers.get(id)?.requests;
    const message = requests?.[0]?.messages.at(-1);
    if (!message) throw new Error("Нет запроса к модели");
    const context = messageText(message);
    expect([...context].length).toBeLessThanOrEqual(8000 + "таблицы".length);
    expect(context).toContain(JSON.stringify(csv));
    expect(context).toContain(JSON.stringify(tsv));
    expect(context).toContain("А".repeat(200));
    expect(context).toContain("[S2] Я\t[S3] 🐈");
    expect(context).not.toContain("auto index");
    const page = /Attachment [\w-]+:\n\[S1\] (А+)\nUse read_attachment with offset (\d+)/u.exec(
      context,
    );
    expect(page?.[1]?.length).toBe(Number(page?.[2]));
    expect(requests?.[1]?.messages.find(({ role }) => role === "tool")?.content[0]).toMatchObject({
      content: [{ type: "text", text: '{"text":"[S4] А;[S5] Я","nextOffset":null}' }],
    });
    const repeat = (materialReadings: Record<string, MaterialReading>) =>
      client.background(id, "таблицы", tmp, { ...options, materialReadings });
    await expect(
      repeat({ [a]: { header: false, separator: ";", encoding: "windows-1251" }, [b]: tsv }),
    ).rejects.toMatchObject({ status: 409, code: "submission_exists" });
    for (const change of [{ header: true }, { separator: "|" }, { encoding: "utf-8" }] as const) {
      await expect(repeat({ [a]: { ...csv, ...change }, [b]: tsv })).rejects.toMatchObject({
        status: 409,
        code: "submission_conflict",
      });
    }
    await expect(repeat({})).rejects.toMatchObject({ code: "submission_conflict" });
    expect(requests).toHaveLength(2);
    expect(Buffer.from(await app.state.materials.readBytes(id, a))).toEqual(bytes);
    const child = session.fork();
    await shutdown(app);
    app = makeApp(env);
    expect(app.state.log.delete(id)).toBe(true);
    const fork = Session.open(app.state.log, child.id);
    expect(acceptedReading(fork, a)).toEqual(csv);
    expect(acceptedReading(fork, b)).toEqual(tsv);
    expect(await app.state.materials.readIndex(child.id, b)).toEqual([
      { locator: "text", text: "Я\t🐈" },
    ]);
    expect((await app.state.materials.readIndex(child.id, a))[0]?.text.endsWith("А;Я")).toBe(true);
  } finally {
    await client.close();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("настройки запрещены для чужих, неотправленных и нетабличных вложений", async () => {
  const { tmp, env } = makeEnv();
  const built: string[] = [];
  const app = makeApp(env, { built });
  try {
    const id = app.state.log.create(toAbsPath(tmp));
    const other = app.state.log.create(toAbsPath(tmp));
    const text = await draft(app, id, "text/plain", Buffer.from("abc"));
    const foreign = await draft(app, other, "text/csv", Buffer.from("abc"));
    const body = { workdir: tmp, content: "проверка", client_message_id: crypto.randomUUID() };
    const readings = { [text]: csv };
    for (const request of [
      { workdir: tmp, content: "a", material_readings: readings },
      { ...body, material_readings: readings },
      { ...body, material_ids: [text], material_readings: readings },
      { ...body, material_ids: [text], material_readings: { [foreign]: csv } },
    ])
      expect((await post(app, id, request)).status).toBe(400);
    expect(
      (
        await post(app, id, {
          ...body,
          material_ids: [foreign],
          material_readings: { [foreign]: csv },
        })
      ).status,
    ).toBe(404);
    expect(built).toEqual([]);
    expect(app.state.materials.getSubmission(id, body.client_message_id)).toBeNull();
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("старый отпечаток совместим с отсутствующими и пустыми настройками", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp(env);
  try {
    const id = app.state.log.create(toAbsPath(tmp));
    const store = app.state.materials;
    const a = await draft(app, id, "text/csv", Buffer.from("raw"));
    const key = crypto.randomUUID();
    const body = { workdir: tmp, content: "как раньше", material_ids: [a], client_message_id: key };
    const hash = createHash("sha256")
      .update(JSON.stringify([body.content, [a], []]))
      .digest("hex");
    store.reserveSubmission(id, key, hash, [a], "turn");
    store.acceptSubmission(id, key, "turn");
    for (const request of [body, { ...body, material_readings: {} }]) {
      expect(await (await post(app, id, request)).json()).toMatchObject({
        error: "submission_exists",
      });
    }
    expect(await store.readIndex(id, a)).toEqual([{ locator: "text", text: "auto index" }]);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});
