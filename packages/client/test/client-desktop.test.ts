import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { LunaClient, ServerError } from "@luna/client";

// Заглушки живут на 127.0.0.1: `fetch` Bun иначе отправил бы их через `HTTP_PROXY`.
const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
beforeAll(() => {
  const value = [process.env.NO_PROXY, "127.0.0.1"].filter(Boolean).join(",");
  process.env.NO_PROXY = value;
  process.env.no_proxy = value;
});
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

interface Call {
  method: string;
  path: string;
  params: Record<string, string>;
  body: unknown;
}

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const clients: LunaClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.stop(true);
});

function setup(handler: (request: Request, body: unknown) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const raw = await request.text();
      const body: unknown = raw ? JSON.parse(raw) : null;
      calls.push({
        method: request.method,
        path: url.pathname,
        params: Object.fromEntries(url.searchParams),
        body,
      });
      return handler(request, body);
    },
  });
  servers.push(server);
  const client = new LunaClient({ baseUrl: `http://127.0.0.1:${server.port}`, token: "tok" });
  clients.push(client);
  return { client, calls };
}

const status = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  workdir: "/w",
  title: "t",
  status: "running",
  updated: 1,
  ...extra,
});
const project = {
  workdir: "/w",
  name: "w",
  kind: "project",
  exists: true,
  counts: { running: 0, queued: 0, waiting: 0, done: 0, error: 0 },
};
const sse = (...events: unknown[]): string =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

test("stream() разбирает события и прекращается по signal", async () => {
  const { client } = setup(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode(": ping\n\n"));
            controller.enqueue(enc.encode(sse({ event: "snapshot", sessions: [status("a")] })));
            controller.enqueue(
              enc.encode(
                sse({ event: "session_status", session: status("a", { status: "done" }) }),
              ),
            );
            // поток остаётся открытым: заканчивается только по signal
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const abort = new AbortController();
  const seen: string[] = [];
  for await (const event of client.stream(abort.signal)) {
    seen.push(event.event);
    if (seen.length === 2) abort.abort();
  }
  expect(seen).toEqual(["snapshot", "session_status"]);
});

test("stream() пропускает неизвестное событие и читает дальше", async () => {
  const { client } = setup(
    () =>
      new Response(
        sse(
          { event: "snapshot", sessions: [] },
          { event: "foo_changed", x: 1 },
          { event: "projects_changed" },
        ),
      ),
  );
  const seen: string[] = [];
  for await (const event of client.stream()) seen.push(event.event);
  expect(seen).toEqual(["snapshot", "projects_changed"]);
});

test("stream() с известным событием кривой формы — ServerError malformed", async () => {
  const { client } = setup(() => new Response(sse({ event: "snapshot" })));
  const run = async () => {
    for await (const _ of client.stream()) {
      /* читаем до ошибки */
    }
  };
  await expect(run()).rejects.toThrow(/malformed event/);
});

test("checkProvider не кладёт ключ в URL", async () => {
  const reply = {
    ok: true,
    latency_ms: 5,
    models: ["m"],
    tools: "yes",
    context: null,
    error: null,
  };
  const { client, calls } = setup(() => Response.json(reply));
  const result = await client.checkProvider({ base_url: "http://x:1/v1", key: "sk-secret" });
  expect(result.ok).toBe(true);
  const call = calls[0];
  expect(call?.method).toBe("POST");
  expect(call?.path).toBe("/providers/check");
  expect(call?.params).toEqual({});
  expect(call?.body).toEqual({ base_url: "http://x:1/v1", key: "sk-secret" });
});

test("patchSettings 400 → ServerError с code invalid_setting и detail", async () => {
  const { client } = setup(() =>
    Response.json({ error: "invalid_setting", detail: "max_cost" }, { status: 400 }),
  );
  const err = await client.patchSettings({ max_cost: -1 }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ServerError);
  expect((err as ServerError).code).toBe("invalid_setting");
  expect((err as ServerError).status).toBe(400);
  expect((err as ServerError).detail).toBe("max_cost");
});

test("проекты: список, добавление с trust, удаление по workdir", async () => {
  const { client, calls } = setup((request) =>
    request.method === "GET"
      ? Response.json({ projects: [project] })
      : request.method === "POST"
        ? Response.json(project)
        : Response.json({ ok: true }),
  );
  expect(await client.listProjects()).toHaveLength(1);
  expect((await client.addProject("/w")).workdir).toBe("/w");
  await client.removeProject("/w");
  expect(calls.map((c) => [c.method, c.path])).toEqual([
    ["GET", "/projects"],
    ["POST", "/projects"],
    ["DELETE", "/projects"],
  ]);
  expect(calls[1]?.body).toEqual({ workdir: "/w", trust: true });
  expect(calls[2]?.params).toEqual({ workdir: "/w" });
});

test("listAllSessions, markSeen, deleteSession с files", async () => {
  const { client, calls } = setup((request) => {
    const url = new URL(request.url);
    if (url.pathname === "/sessions" && request.method === "GET") {
      return Response.json({ sessions: [status("a", { access: "ask" })] });
    }
    if (request.method === "DELETE") return Response.json({ deleted: true, files_deleted: true });
    return Response.json({ ok: true });
  });
  expect((await client.listAllSessions())[0]?.id).toBe("a");
  await client.markSeen("a/b");
  const result = await client.deleteSession("a", { files: "delete" });
  expect(result).toEqual({ deleted: true, files_deleted: true });
  expect(calls[0]?.params).toEqual({ all: "1" });
  expect(calls[1]?.path).toBe("/sessions/a%2Fb/seen");
  expect(calls[2]?.params).toEqual({ files: "delete" });
});

test("createPersonalSession шлёт personal и access, возвращает id и workdir", async () => {
  const { client, calls } = setup(() => Response.json({ id: "p1", workdir: "/home/p" }));
  const made = await client.createPersonalSession({ access: "full", confirmFull: true });
  expect(made).toEqual({ id: "p1", workdir: "/home/p" });
  expect(calls[0]?.body).toEqual({ personal: true, access: "full", confirm_full: true });
  await client.createPersonalSession({ expectedPersonalDir: "/home/p" });
  expect(calls[1]?.body).toEqual({ personal: true, expected_personal_dir: "/home/p" });
});

test("getSettings отдаёт настройки; patchSettings шлёт PATCH", async () => {
  const settings = {
    provider: "p",
    model: null,
    providers: [],
    offline: false,
    access: "ask",
    max_concurrent: 2,
    max_concurrent_effective: 2,
    max_cost: null,
    personal_dir: "/p",
  };
  const { client, calls } = setup(() => Response.json(settings));
  expect((await client.getSettings()).access).toBe("ask");
  await client.patchSettings({ offline: true });
  expect(calls[1]?.method).toBe("PATCH");
  expect(calls[1]?.body).toEqual({ offline: true });
});

test("getPermissions читает правила; putPermissions шлёт PUT с тем же телом", async () => {
  const rules = { allow: [], ask: ["write:src/**"], deny: ["fs:.env"] };
  const { client, calls } = setup(() => Response.json(rules));
  expect(await client.getPermissions()).toEqual(rules);
  expect(await client.putPermissions(rules)).toEqual(rules);
  expect(calls[0]).toMatchObject({ method: "GET", path: "/permissions" });
  expect(calls[1]).toMatchObject({ method: "PUT", path: "/permissions", body: rules });
});

test("putPermissions 400 → ServerError invalid_setting с текстом", async () => {
  const { client } = setup(() =>
    Response.json({ error: "invalid_setting", detail: "bad rule" }, { status: 400 }),
  );
  const err = await client
    .putPermissions({ allow: [], ask: [], deny: ["x"] })
    .catch((e: unknown) => e);
  expect((err as ServerError).code).toBe("invalid_setting");
  expect((err as ServerError).detail).toBe("bad rule");
});

test("setKey без папки не шлёт workdir; с папкой — шлёт", async () => {
  const { client, calls } = setup(() => Response.json({ ok: true, provider: "work" }));
  await client.setKey("work", "k-1");
  await client.setKey("work", "k-2", "/w");
  expect(calls[0]?.body).toEqual({ provider: "work", key: "k-1" });
  expect(calls[1]?.body).toEqual({ provider: "work", key: "k-2", workdir: "/w" });
});

test("D2 использует двоичное тело, авторизацию и маршруты материалов", async () => {
  const id = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const key = crypto.randomUUID();
  const sessionId = "сессия/1";
  const path = `/sessions/${encodeURIComponent(sessionId)}/materials`;
  const file = new File([Uint8Array.of(65, 0, 255)], "отчёт & 1.txt", { type: "text/plain" });
  const material = {
    id,
    sessionId,
    kind: "input",
    displayName: file.name,
    mediaType: file.type,
    byteSize: file.size,
    createdAt: 1,
    status: "ready",
  } as const;
  const signal = new AbortController();
  const methods: string[] = [];
  const client = new LunaClient({
    baseUrl: "http://example.test",
    token: "tok",
    async fetch(raw, init) {
      const url = new URL(raw);
      const headers = new Headers(init.headers);
      methods.push(`${init.method} ${url.pathname}`);
      expect(headers.get("Authorization")).toBe("Bearer tok");
      if (init.method === "POST") {
        expect(Object.fromEntries(url.searchParams)).toEqual({ name: file.name, requestId });
        expect(headers.get("Content-Type")).toBe(file.type);
        expect(init.body).toBe(file);
        expect(init.signal?.aborted).toBe(false);
        return Response.json(material, { status: 202 });
      }
      if (init.method === "DELETE") {
        const query = Object.fromEntries(url.searchParams);
        expect(query).toEqual(url.pathname === path ? { requestId } : {});
        return new Response(null, { status: 204 });
      }
      if (url.pathname === path)
        return Response.json({ draft: [material], inputs: [], results: [] });
      if (url.pathname === `${path}/${id}`) return Response.json(material);
      return Response.json({ status: "accepted", turnId: "turn1" });
    },
  });
  clients.push(client);
  expect(await client.uploadMaterial(sessionId, file, requestId, signal.signal)).toEqual(material);
  expect((await client.listMaterials(sessionId)).draft).toEqual([material]);
  expect(await client.getMaterial(sessionId, id)).toEqual(material);
  await client.deleteDraftMaterial(sessionId, id);
  await client.cancelMaterialUpload(sessionId, requestId);
  expect(await client.getSubmission(sessionId, key)).toEqual({
    status: "accepted",
    turnId: "turn1",
  });
  expect(methods).toEqual([
    `POST ${path}`,
    `GET ${path}`,
    `GET ${path}/${id}`,
    `DELETE ${path}/${id}`,
    `DELETE ${path}`,
    `GET /sessions/${encodeURIComponent(sessionId)}/submissions/${key}`,
  ]);
});

test("D2 upload обрывается по сигналу и пропускает предварительно отменённый вызов", async () => {
  const abort = new AbortController();
  let calls = 0;
  const client = new LunaClient({
    baseUrl: "http://example.test",
    token: "tok",
    async fetch(_url, { signal }) {
      calls += 1;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  clients.push(client);
  const file = new File(["x"], "x.txt");
  const key = crypto.randomUUID();
  const pending = client.uploadMaterial("s", file, key, abort.signal);
  abort.abort();
  await expect(pending).rejects.toThrow("AbortError");
  await expect(client.uploadMaterial("s", file, key, abort.signal)).rejects.toThrow("AbortError");
  expect(calls).toBe(1);
});

test("messages и background передают D2-поля только при явной отправке", async () => {
  const { client, calls } = setup((request) =>
    request.url.endsWith("/messages")
      ? new Response(sse({ event: "turn_started", turn_id: "t" }))
      : Response.json({ status: "running" }),
  );
  const materialIds = [crypto.randomUUID(), crypto.randomUUID()];
  const clientMessageId = crypto.randomUUID();
  const workdir = "/w";
  for await (const _ of client.send("s", "старое", { workdir })) {
    /* исчерпать поток */
  }
  for await (const _ of client.send("s", "", { workdir, materialIds, clientMessageId })) {
    /* исчерпать поток */
  }
  await client.background("s", "", workdir, { materialIds, clientMessageId });
  expect(calls.map(({ body }) => body)).toEqual([
    { content: "старое", workdir },
    { content: "", workdir, material_ids: materialIds, client_message_id: clientMessageId },
    { content: "", workdir, material_ids: materialIds, client_message_id: clientMessageId },
  ]);
});

test("миниатюры материалов читаются с авторизацией и только для готовых PNG и JPEG", async () => {
  const file = {
    id: crypto.randomUUID(),
    sessionId: "задача/1",
    kind: "input",
    displayName: "кадр.png",
    mediaType: "image/png",
    byteSize: 3,
    createdAt: 1,
    status: "ready",
  } as const;
  let calls = 0;
  const client = new LunaClient({
    baseUrl: "http://example.test",
    token: "tok",
    async fetch(raw, init) {
      calls++;
      expect(new URL(raw).pathname).toBe(
        `/sessions/${encodeURIComponent(file.sessionId)}/materials/${file.id}/content`,
      );
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
      expect(init.redirect).toBe("error");
      return new Response(Uint8Array.of(0, 255, 128), {
        headers: { "Content-Length": "3", "Content-Type": "application/octet-stream" },
      });
    },
  });
  clients.push(client);
  const blob = await client.materialImage(file);
  expect(blob.type).toBe("image/png");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.of(0, 255, 128));
  await expect(client.materialImage({ ...file, mediaType: "image/svg+xml" })).rejects.toThrow(
    ServerError,
  );
  await expect(client.materialImage({ ...file, status: "failed" })).rejects.toThrow(ServerError);
  await expect(client.materialImage({ ...file, byteSize: 6 * 1024 * 1024 })).rejects.toThrow(
    ServerError,
  );
  await expect(client.materialImage(file, AbortSignal.abort())).rejects.toThrow(ServerError);
  expect(calls).toBe(1);
  await expect(client.materialImage({ ...file, byteSize: 4 })).rejects.toThrow(
    "unexpected image length",
  );
});
