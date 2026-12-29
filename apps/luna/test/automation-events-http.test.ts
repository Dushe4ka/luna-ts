import { afterEach, beforeEach, expect, test } from "bun:test";
import { shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv, readSse, seed } from "./support/server.ts";

let tmp: string, app: ReturnType<typeof makeApp>, id: string, root: string;
let trusted: boolean;
const headers = { Authorization: "Bearer t" };

beforeEach(() => {
  const config = makeEnv("automation-events-");
  tmp = config.tmp;
  trusted = true;
  app = makeApp(
    { ...config.env, LUNA_AUTOMATIONS_V1: "1", LUNA_PLUGIN_MODE: "local" },
    { trustCheck: () => trusted },
  );
  id = seed(app.state.log, tmp, "События");
  root = `/sessions/${id}/automations`;
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

test("SSE автоматизаций получает событие после того, как Bun закрыл тихий /stream", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 1, fetch: app.fetch });
  const signal = AbortSignal.timeout(10_000);
  const get = (path: string) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, { headers, signal, proxy: false });
  try {
    const events = app.state.automations?.events;
    if (!events) throw new Error("Автоматизации выключены");
    events.append(id, "a", "draft");
    const response = await get(`${root}/events?after=1`);
    expect(response.status).toBe(200);

    // Ждём срабатывания настоящего idleTimeout на втором соединении того же сервера.
    const control = await get("/stream");
    expect(control.status).toBe(200);
    await expect(control.text()).rejects.toThrow();
    expect(signal.aborted).toBe(false);

    events.append(id, "a", "run");
    expect(await readSse(response, () => true)).toEqual([
      { seq: 2, automationId: "a", kind: "run" },
    ]);
  } finally {
    await server.stop(true);
  }
}, 12_000);

test("тайм-аут снимается только при успешной подписке с доступом к сессии", async () => {
  const changes: [Request, number][] = [];
  const server = { timeout: (req: Request, seconds: number) => changes.push([req, seconds]) };
  const path = `${root}/events`;
  expect((await app.request(path, {}, server)).status).toBe(401);
  trusted = false;
  expect((await app.request(path, { headers }, server)).status).toBe(404);
  trusted = true;
  expect((await app.request(`${path}?after=-1`, { headers }, server)).status).toBe(422);
  expect((await app.request(root, { headers }, server)).status).toBe(200);
  await app.request(path, { headers, signal: AbortSignal.abort() }, server);
  expect(changes).toHaveLength(0);

  const request = new Request(`http://127.0.0.1${path}`, { headers });
  const response = await app.fetch(request, server);
  await response.body?.cancel();
  expect(response.status).toBe(200);
  expect(changes).toEqual([[request, 0]]);

  const embedded = await app.request(path, { headers });
  await embedded.body?.cancel();
  expect(embedded.status).toBe(200);
});
