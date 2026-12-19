import { expect, test } from "bun:test";
import { HOUR, PreviewServers } from "../src/main/preview-servers.ts";
import { isPreviewAdmin } from "../src/shared/preview.ts";

function pool() {
  const signals: AbortSignal[] = [];
  const stopped: string[] = [];
  const servers = new PreviewServers({ stopped: (_key, _users, reason) => stopped.push(reason) });
  let touch = () => {};
  const boot = async (
    signal: AbortSignal,
    _onExit: () => void,
    activity: () => void,
    save: (data: Uint8Array) => void,
  ) => {
    signals.push(signal);
    touch = activity;
    save(new Uint8Array([1, 2]));
    return new URL("http://127.0.0.1:4195/");
  };
  return { signals, stopped, servers, boot, request: () => touch() };
}

test("Внешний запрос и возврат в Luna обновляют время, опрос настроек не продлевает срок", async () => {
  const { servers, signals, boot, stopped, request } = pool();
  try {
    await servers.use("one", "project", "demo", boot);
    const e = servers.byUser("one");
    if (!e) throw Error();
    expect(servers.status().hours).toBe(24);
    servers.markExternal(e.id);
    e.lastUsed -= 23 * HOUR;
    request();
    expect(Date.now() - e.lastUsed).toBeLessThan(1000);
    e.lastUsed -= 23 * HOUR;
    servers.touch("one");
    servers.release("one");
    expect(signals[0]?.aborted).toBe(false);
    e.lastUsed -= 23 * HOUR;
    servers.sweep();
    expect(servers.status().servers).toHaveLength(1);
    e.lastUsed -= 2 * HOUR;
    servers.sweep();
    expect(stopped).toEqual(["idle"]);
    expect(signals[0]?.aborted).toBe(true);
    expect(servers.cached("project", "one")).toBeUndefined();
  } finally {
    servers.close();
  }
});

test("Одна сборка на папку, закрепление, изменение срока и выход", async () => {
  const { servers, signals, boot } = pool();
  try {
    const use = (id: string) => servers.use(id, "key", "project", boot);
    await Promise.all([use("chat1"), use("chat2")]);
    expect(signals.length).toBe(1);
    servers.release("chat1");
    const e = servers.byUser("chat2");
    if (!e) throw Error();
    servers.pin(e.id);
    servers.release("chat2");
    e.lastUsed -= 50 * HOUR;
    servers.setHours(1);
    expect(servers.status().servers[0]?.pinned).toBe(true);
    servers.pin(e.id);
    servers.setHours(0);
    e.lastUsed -= 100 * HOUR;
    servers.sweep();
    expect(signals[0]?.aborted).toBe(false);
    servers.setHours(6);
    expect(signals[0]?.aborted).toBe(true);
    await use("chat1");
    const second = servers.byUser("chat1");
    if (!second) throw Error();
    servers.pin(second.id);
    servers.stop(second.id);
    expect(signals[1]?.aborted).toBe(true);
    await use("chat1");
    servers.setHours(0);
  } finally {
    servers.close();
  }
  expect(signals[2]?.aborted).toBe(true);
  expect(servers.cached("key", "chat1")).toBeUndefined();
});

test("IPC принимает только известные интервалы и UUID, без произвольных URL", () => {
  for (const hours of [0, 1, 6, 12, 24])
    expect(isPreviewAdmin({ kind: "timeout", hours })).toBe(true);
  for (const hours of [-1, 60, "1", null, NaN])
    expect(isPreviewAdmin({ kind: "timeout", hours })).toBe(false);
  expect(
    isPreviewAdmin({ kind: "external", id: crypto.randomUUID(), url: "https://example.com" }),
  ).toBe(false);
});

test("Снимок восстанавливают только вкладки уснувшего проекта, пока они открыты", async () => {
  const { servers, boot } = pool();
  try {
    await servers.use("one", "project", "demo", boot);
    const e = servers.byUser("one");
    if (!e) throw Error();
    e.lastUsed -= 25 * HOUR;
    servers.sweep();
    expect(servers.cached("project", "one")).toEqual(new Uint8Array([1, 2]));
    expect(servers.cached("project", "other")).toBeUndefined();
    servers.forget("one");
    expect(servers.cached("project", "one")).toBeUndefined();
  } finally {
    servers.close();
  }
});
