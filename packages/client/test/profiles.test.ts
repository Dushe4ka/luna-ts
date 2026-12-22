import { expect, test } from "bun:test";
import {
  type LeadProfile,
  LunaClient,
  type ProfileCard,
  type ProfileCatalog,
  type ProfileChoice,
  type ProfileEdit,
  type ProfileSpec,
  ServerError,
} from "@luna/client";

function transport(...responses: unknown[]) {
  const requests: { method: string | undefined; path: string; body: unknown }[] = [];
  const client = new LunaClient({
    baseUrl: "http://localhost",
    token: "test",
    async fetch(url, { method, body }) {
      requests.push({
        method,
        path: url.slice("http://localhost".length),
        body: typeof body === "string" ? JSON.parse(body) : undefined,
      });
      const reply = responses.shift();
      if (reply instanceof Error) throw reply;
      return reply instanceof Response ? reply : Response.json(reply);
    },
  });
  return { client, requests };
}

test("сводка уходит дословно с ключом повтора, обычные сообщения не получают флаг", async () => {
  const stream = () => new Response('data: {"event":"cancelled"}\n\n');
  const { client, requests } = transport(stream(), stream(), stream());
  const content = "/reload и @private.md — это текст\n";
  const workdir = "/repo";
  await Array.fromAsync(
    client.send("new", content, {
      workdir,
      clientMessageId: "ef5ede98-f7f3-4a7e-bb21-1d6a5225dafa",
      literalSummary: true,
      expectedProfile: "review-2",
    }),
  );
  await Array.fromAsync(client.send("new", "потом", { workdir, literalSummary: false }));
  await Array.fromAsync(client.send("new", "ещё", { workdir }));
  expect(requests).toEqual([
    {
      method: "POST",
      path: "/sessions/new/messages",
      body: {
        workdir,
        content,
        client_message_id: "ef5ede98-f7f3-4a7e-bb21-1d6a5225dafa",
        literal_summary: true,
        expected_profile: "review-2",
      },
    },
    { method: "POST", path: "/sessions/new/messages", body: { workdir, content: "потом" } },
    { method: "POST", path: "/sessions/new/messages", body: { workdir, content: "ещё" } },
  ]);
});

test("отправка отличает проверенный профиль, чат без привязки и старый вызов", async () => {
  const { client, requests } = transport(new Response(), new Response(), new Response());
  const workdir = "/repo";
  await Array.fromAsync(client.send("s", "A", { workdir, expectedProfile: "review-1" }));
  await Array.fromAsync(client.send("s", "B", { workdir, expectedProfile: null }));
  await Array.fromAsync(client.send("s", "C", { workdir }));
  expect(requests.map(({ body }) => body)).toEqual([
    { content: "A", workdir, expected_profile: "review-1" },
    { content: "B", workdir, expected_profile: null },
    { content: "C", workdir },
  ]);
});

const ref = { scope: "user", id: "notes" } as const;
const revision = "r2";
const choice: ProfileChoice = { ref, revision, reviewId: "review-2" };
const spec: ProfileSpec = {
  name: "Заметки",
  instructions: "Указывай источник.",
  target: "inherit",
  capabilities: ["read", "canvas"],
  components: [{ scope: "builtin", kind: "skill", name: "notes" }],
  plugins: [],
  delegates: [],
};
const record = { ref, revision, spec };
const card: ProfileCard = {
  record,
  recipients: [{ role: "lead", provider: "local", model: "demo", address: "http://localhost" }],
  available: spec.components,
  missing: [],
  blocked: [],
  reviewId: choice.reviewId,
};
const catalog: ProfileCatalog = {
  cards: [card],
  components: [...spec.components, { scope: "user", kind: "mcp", name: "wiki", issue: "Выключен" }],
  delegates: ["reviewer"],
  providers: [{ provider: "local", model: "demo" }],
};

test("выбор профиля передаётся при всех трёх способах создания сессии", async () => {
  const workdir = "/repo";
  const personal = { id: "p", workdir: "/personal" };
  const isolated = { id: "i", workdir: "/copy", projectRoot: workdir };
  const { client, requests } = transport({ id: "s" }, personal, isolated, isolated);
  expect(await client.createSession(workdir, { profile: choice })).toBe("s");
  expect(await client.createPersonalSession({ profile: choice })).toEqual(personal);
  expect(await client.createIsolatedSession(workdir, { profile: choice, access: "ask" })).toEqual(
    isolated,
  );
  await client.createIsolatedSession(workdir);
  expect(requests.map(({ body }) => body)).toEqual([
    { workdir, profile: choice },
    { personal: true, profile: choice },
    { workdir, isolated: true, profile: choice, access: "ask" },
    { workdir, isolated: true },
  ]);
});

for (const [id, path] of [
  [null, "/settings/profiles"],
  ["s/1", "/sessions/s%2F1/profiles"],
] as const) {
  test(`каталог, предпросмотр, запись и удаление через ${path}`, async () => {
    const { client, requests } = transport(catalog, card, record, { ok: true });
    const edit: ProfileEdit = { scope: "user", spec, previous: { id: "notes", revision: "r1" } };
    expect(await client.profiles(id)).toEqual(catalog);
    expect(await client.previewProfile(id, spec)).toEqual(card);
    expect(await client.saveProfile(id, edit)).toEqual(record);
    expect(await client.removeProfile(id, ref, revision)).toBeUndefined();
    expect(requests).toEqual([
      { method: "GET", path, body: undefined },
      { method: "POST", path: `${path}/preview`, body: { spec } },
      { method: "POST", path: `${path}/save`, body: edit },
      { method: "POST", path: `${path}/remove`, body: { ref, revision } },
    ]);
  });
}

test("смена профиля требует явного согласия на доступ к истории", async () => {
  const { client, requests } = transport(card, card);
  expect(await client.applyProfile("s/1", choice, null)).toEqual(card);
  expect(await client.applyProfile("s/1", choice, "review-1", true)).toEqual(card);
  const path = "/sessions/s%2F1/profiles/apply";
  expect(requests).toEqual([
    { method: "POST", path, body: { choice, expected: null, confirmHistory: false } },
    { method: "POST", path, body: { choice, expected: "review-1", confirmHistory: true } },
  ]);
});

test("state сохраняет старые поля и проверяет привязку, если сервер её вернул", async () => {
  const lead_profile: LeadProfile = { ...choice, name: spec.name, status: "changed" };
  const legacy = { running: false };
  const { client } = transport(
    legacy,
    { ...legacy, lead_profile },
    { lead_profile: { name: "X" } },
  );
  expect(await client.state("s", "/repo")).toEqual(legacy);
  expect(await client.state("s", "/repo")).toEqual({ ...legacy, lead_profile });
  await expect(client.state("s", "/repo")).rejects.toThrow(ServerError);
});

test("пустые ревизии и посторонние поля отклоняются до отправки", async () => {
  const { client, requests } = transport();
  const invalid = { ...choice, reviewId: "" };
  const extra = { ...spec, workdir: "/other" };
  await expect(client.createSession("/repo", { profile: invalid })).rejects.toThrow(ServerError);
  await expect(client.previewProfile(null, extra)).rejects.toThrow(ServerError);
  await expect(client.saveProfile(null, { scope: "user", spec: extra })).rejects.toThrow(
    ServerError,
  );
  await expect(client.removeProfile(null, ref, "")).rejects.toThrow(ServerError);
  await expect(client.applyProfile("s", invalid, null)).rejects.toThrow(ServerError);
  await expect(client.applyProfile("s", choice, "")).rejects.toThrow(ServerError);
  expect(requests).toHaveLength(0);
});

test("клиент отклоняет повреждённые ответы профилей, включая отказ в удалении", async () => {
  const { client } = transport(
    { cards: [] },
    record,
    card,
    { ok: false },
    { ...card, reviewId: "" },
  );
  await expect(client.profiles(null)).rejects.toThrow(ServerError);
  await expect(client.previewProfile("s", spec)).rejects.toThrow(ServerError);
  await expect(client.saveProfile("s", { scope: "project", spec })).rejects.toThrow(ServerError);
  await expect(client.removeProfile("s", ref, revision)).rejects.toThrow(ServerError);
  await expect(client.applyProfile("s", choice, null)).rejects.toThrow(ServerError);
});

test("клиент различает конфликт, отсутствие маршрута и обрыв связи", async () => {
  const { client } = transport(
    Response.json({ error: "profile_conflict" }, { status: 409 }),
    new Response("Not found", { status: 404 }),
    new Error("offline"),
  );
  await expect(client.applyProfile("s", choice, null)).rejects.toMatchObject({
    status: 409,
    code: "profile_conflict",
  });
  await expect(client.profiles(null)).rejects.toMatchObject({ status: 404 });
  await expect(client.profiles(null)).rejects.toThrow("cannot reach");
});

test("runCommand передаёт ожидаемую привязку, включая null, и сохраняет старое тело", async () => {
  const reply = { text: "ок", notices: [], choice: null, confirm: null, prompt: null, effects: {} };
  const { client, requests } = transport(reply, reply, reply);
  const line = "/btw вопрос";
  const workdir = "/repo";
  const path = "/sessions/s%2F1/command";
  await client.runCommand("s/1", line, workdir, "review-1");
  await client.runCommand("s/1", line, workdir, null);
  await client.runCommand("s/1", line, workdir);
  expect(requests).toEqual([
    { method: "POST", path, body: { line, workdir, expected_profile: "review-1" } },
    { method: "POST", path, body: { line, workdir, expected_profile: null } },
    { method: "POST", path, body: { line, workdir } },
  ]);
});
