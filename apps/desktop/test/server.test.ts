import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  binaryFor,
  type ChildLike,
  ServerSupervisor,
  type SpawnFn,
  type Timers,
} from "../src/main/server.ts";
import type { ServerState } from "../src/shared/bridge.ts";

const READY =
  '{"ok":true,"url":"http://127.0.0.1:1","token":"SECRET","version":"0.0.1","protocol":1,"started":true}';

let tmp: string;
let logPath: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "desktop-server-"));
  logPath = join(tmp, "server.log");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Дочерний процесс, который сразу печатает `stdout`/`stderr` и закрывается с `code`. */
function fakeChild(stdout: string, code = 0, stderr = ""): ChildLike {
  const handlers: Record<string, (arg: never) => void> = {};
  const data: Record<"out" | "err", Array<(c: string) => void>> = { out: [], err: [] };
  queueMicrotask(() => {
    for (const cb of data.out) cb(stdout);
    for (const cb of data.err) cb(stderr);
    handlers.close?.(code as never);
  });
  return {
    stdout: { on: (_e, cb) => void data.out.push(cb as (c: string) => void) },
    stderr: { on: (_e, cb) => void data.err.push(cb as (c: string) => void) },
    on(event: string, cb: (arg: never) => void) {
      handlers[event] = cb;
    },
    kill() {},
  } as ChildLike;
}

/** Спавн, отдающий ответы по очереди и запоминающий вызовы. */
function scripted(...replies: string[]): { spawn: SpawnFn; calls: string[][] } {
  const calls: string[][] = [];
  let i = 0;
  const spawn: SpawnFn = (cmd, args) => {
    calls.push([cmd, ...args]);
    const reply = replies[Math.min(i++, replies.length - 1)] ?? "";
    return fakeChild(reply, reply.includes('"ok":true') ? 0 : 1);
  };
  return { spawn, calls };
}

/** Таймеры, которые не тикают сами: тесты зовут `healthTick`. */
const noTimers: Timers = {
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: () => 1,
  clearTimeout: () => {},
};

function make(
  spawn: SpawnFn,
  states: ServerState[],
  fetch?: (u: string) => Promise<{ ok: boolean }>,
) {
  return new ServerSupervisor({
    binary: ["luna"],
    env: {},
    logPath,
    spawn,
    timers: noTimers,
    onState: (s) => states.push(s),
    ...(fetch ? { fetch } : {}),
  });
}

describe("ServerSupervisor", () => {
  test("одна проверка здоровья в минуту при скрытом окне, таймер не дублируется", () => {
    const active = new Set<unknown>();
    const sup = new ServerSupervisor({
      binary: ["luna"],
      env: {},
      logPath,
      onState: () => {},
      timers: {
        ...noTimers,
        setInterval: (_, ms) => {
          active.add(ms);
          return ms;
        },
        clearInterval: (h) => {
          active.delete(h);
        },
      },
    });
    sup.healthLoop();
    expect([...active]).toEqual([5000]);
    sup.setBackground(true);
    sup.setBackground(true);
    expect([...active]).toEqual([60000]);
    sup.setBackground(false);
    expect([...active]).toEqual([5000]);
    sup.stopHealthLoop();
    sup.setBackground(true);
    expect(active.size).toBe(0);
  });
  test("PATH запускает только встроенный Windows CLI и проверяет код выхода", async () => {
    const { spawn, calls } = scripted(READY, "ошибка");
    const resources = join(tmp, "Моя Luna", "resources");
    const create = (binary: string[]) =>
      new ServerSupervisor({
        binary,
        env: {},
        logPath,
        spawn,
        timers: noTimers,
        onState: () => {},
      });
    const sup = create(binaryFor(true, resources, "", "win32"));
    await expect(sup.addLunaToPath(null, "win32")).rejects.toThrow();
    await expect(sup.addLunaToPath(resources, "linux")).rejects.toThrow();
    await expect(create(["luna.exe"]).addLunaToPath(resources, "win32")).rejects.toThrow();
    await expect(create(["bun", "cli.ts"]).addLunaToPath(resources, "win32")).rejects.toThrow();
    expect(calls).toEqual([]);
    await sup.addLunaToPath(resources, "win32");
    expect(calls).toEqual([[join(resources, "luna", "luna.exe"), "path", "add"]]);
    await expect(sup.addLunaToPath(resources, "win32")).rejects.toThrow("PATH");
  });

  test("ready: состояние и соединение из JSON", async () => {
    const states: ServerState[] = [];
    const { spawn, calls } = scripted(READY);
    const sup = make(spawn, states);
    expect(await sup.start()).toEqual({
      url: "http://127.0.0.1:1",
      token: "SECRET",
      version: "0.0.1",
    });
    expect(states.map((s) => s.kind)).toEqual(["starting", "ready"]);
    expect(calls[0]).toEqual(["luna", "server", "ensure", "--json"]);
  });

  test("current(): соединение доступно уже в onState(ready), после неудачи — null", async () => {
    const seen: Array<string | null> = [];
    const sup: ServerSupervisor = new ServerSupervisor({
      binary: ["luna"],
      env: {},
      logPath,
      spawn: scripted(READY).spawn,
      timers: noTimers,
      onState: (s) => {
        if (s.kind === "ready") seen.push(sup.current()?.token ?? null);
      },
    });
    expect(sup.current()).toBeNull();
    await sup.start();
    expect(seen).toEqual(["SECRET"]);
    expect(sup.current()?.url).toBe("http://127.0.0.1:1");
    const busy = make(scripted('{"ok":false,"error":"busy_other_version"}').spawn, []);
    await busy.start();
    expect(busy.current()).toBeNull();
  });

  test("busy_other_version → busy-other с версией", async () => {
    const states: ServerState[] = [];
    const sup = make(
      scripted('{"ok":false,"error":"busy_other_version","version":"0.0.0"}').spawn,
      states,
    );
    expect(await sup.start()).toBeNull();
    expect(states.at(-1)).toEqual({ kind: "busy-other", version: "0.0.0" });
  });

  test("busy_other_version: версия unknown — пустая, work unknown — unknownWork", async () => {
    const states: ServerState[] = [];
    const sup = make(
      scripted('{"ok":false,"error":"busy_other_version","version":"unknown","work":"unknown"}')
        .spawn,
      states,
    );
    await sup.start();
    expect(states.at(-1)).toEqual({ kind: "busy-other", version: "", unknownWork: true });
  });

  test("replace: только из busy-other, `ensure --json --replace`, затем проверка здоровья", async () => {
    const states: ServerState[] = [];
    const { spawn, calls } = scripted(
      READY,
      '{"ok":false,"error":"busy_other_version","version":"0.9.0","work":"running"}',
      READY,
    );
    let intervals = 0;
    const sup = new ServerSupervisor({
      binary: ["luna"],
      env: {},
      logPath,
      spawn,
      timers: { ...noTimers, setInterval: () => ++intervals },
      onState: (s) => states.push(s),
    });
    // не busy-other (ещё ничего / ready) — ничего не запускается
    expect(await sup.replace()).toBeNull();
    expect(calls).toHaveLength(0);
    await sup.start();
    expect(await sup.replace()).toBeNull();
    expect(calls).toHaveLength(1);
    await sup.start();
    expect(states.at(-1)?.kind).toBe("busy-other");
    const conn = await sup.replace();
    expect(conn?.token).toBe("SECRET");
    expect(calls.at(-1)).toEqual(["luna", "server", "ensure", "--json", "--replace"]);
    expect(states.at(-1)?.kind).toBe("ready");
    expect(intervals).toBe(1);
  });

  test("failed: журнал сервера из поля `log` (и журнал запуска)", async () => {
    const states: ServerState[] = [];
    const sup = make(
      scripted('{"ok":false,"error":"Luna server exited during startup","log":"/cfg/server.log"}')
        .spawn,
      states,
    );
    await sup.start();
    expect(states.at(-1)).toEqual({
      kind: "failed",
      message: "Luna server exited during startup",
      logPath,
      serverLog: "/cfg/server.log",
    });
  });

  test("failed после потери связи — журнал сервера из прежнего ready", async () => {
    const states: ServerState[] = [];
    const ready = READY.replace("}", ',"log":"/cfg/server.log"}');
    const { spawn } = scripted(ready, '{"ok":false,"error":"x"}');
    const sup = make(spawn, states, async () => ({ ok: false }));
    await sup.start();
    await sup.healthTick(); // lost → перезапуск → failed (ensure ответил ошибкой)
    expect(states.at(-1)).toMatchObject({ kind: "failed", serverLog: "/cfg/server.log" });
  });

  test("ошибка запуска → failed с путём к логу; stderr в журнал, токен — нет", async () => {
    const states: ServerState[] = [];
    const spawn: SpawnFn = () => fakeChild("", 1, "boom\n");
    const sup = make(spawn, states);
    expect(await sup.start()).toBeNull();
    expect(states.at(-1)).toMatchObject({ kind: "failed", logPath });
    expect(readFileSync(logPath, "utf8")).toContain("boom");
  });

  test("журнал: stderr есть, stdout с токеном не пишется", async () => {
    const spawn: SpawnFn = () => fakeChild(`${READY}\nSECRET-line`, 0, "warn: hello\n");
    const sup = make(spawn, []);
    await sup.start();
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("warn: hello");
    expect(log).not.toContain("SECRET");
  });

  test("зависший /health → lost → перезапуск; spawn с windowsHide", async () => {
    const states: ServerState[] = [];
    const opts: unknown[] = [];
    const spawn: SpawnFn = (_c, _a, o) => {
      opts.push(o);
      return fakeChild(READY);
    };
    const timers: Timers = {
      ...noTimers,
      // 3000 мс (таймаут /health) срабатывает сразу; таймаут запуска — нет
      setTimeout: (cb, ms) => {
        if (ms === 3000) queueMicrotask(cb);
        return 1;
      },
    };
    const sup = new ServerSupervisor({
      binary: ["luna"],
      env: {},
      logPath,
      spawn,
      timers,
      onState: (s) => states.push(s),
      fetch: () => new Promise(() => {}),
    });
    await sup.start();
    await sup.healthTick();
    expect(states.map((s) => s.kind)).toEqual(["starting", "ready", "lost", "starting", "ready"]);
    expect(opts[0]).toMatchObject({ windowsHide: true });
  });

  test("перезапуск не удался — проверка здоровья останавливается", async () => {
    let cleared = 0;
    const timers: Timers = { ...noTimers, clearInterval: () => void cleared++ };
    const states: ServerState[] = [];
    let n = 0;
    const spawn: SpawnFn = () => fakeChild(n++ === 0 ? READY : "", n === 1 ? 0 : 1);
    const sup = new ServerSupervisor({
      binary: ["luna"],
      env: {},
      logPath,
      spawn,
      timers,
      onState: (s) => states.push(s),
      fetch: async () => ({ ok: false }),
    });
    await sup.start();
    sup.healthLoop();
    await sup.healthTick();
    expect(states.at(-1)?.kind).toBe("failed");
    expect(cleared).toBe(1);
  });

  test("потеря связи: lost(retrying) → один перезапуск → ready; второй сбой подряд → failed", async () => {
    const states: ServerState[] = [];
    const { spawn, calls } = scripted(READY);
    const sup = make(spawn, states, async () => {
      throw new Error("down");
    });
    await sup.start();
    await sup.healthTick();
    expect(states.map((s) => s.kind)).toEqual(["starting", "ready", "lost", "starting", "ready"]);
    expect(calls).toHaveLength(2);
    await sup.healthTick();
    expect(states.at(-1)).toMatchObject({ kind: "failed", logPath });
    expect(calls).toHaveLength(2);
  });

  test("успешная проверка сбрасывает счётчик сбоев", async () => {
    const states: ServerState[] = [];
    let healthy = false;
    const { spawn, calls } = scripted(READY);
    const sup = make(spawn, states, async () => ({ ok: healthy }));
    await sup.start();
    await sup.healthTick(); // сбой → перезапуск
    healthy = true;
    await sup.healthTick(); // ок: сброс
    healthy = false;
    await sup.healthTick(); // снова один перезапуск, не failed
    expect(calls).toHaveLength(3);
    expect(states.at(-1)?.kind).toBe("ready");
  });

  test("один ensure одновременно: параллельные start(), перезапуск проверки и retry", async () => {
    const states: ServerState[] = [];
    // `ensure` не закончится, пока тест не отпустит: запуски гарантированно пересекаются
    let release: () => void = () => {};
    let calls = 0;
    const spawn: SpawnFn = () => {
      calls += 1;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const child = fakeChild(READY);
      const on = child.on.bind(child) as (e: string, cb: (a: never) => void) => unknown;
      return {
        ...child,
        on: (event: string, cb: (a: never) => void) =>
          on(event, (arg) => void gate.then(() => cb(arg))),
      } as ChildLike;
    };
    const sup = make(spawn, states, async () => ({ ok: false }));
    const first = Promise.all([sup.start(), sup.start()]);
    await Bun.sleep(0);
    expect(calls).toBe(1);
    release();
    const [a, b] = await first;
    expect(a).toEqual(b);
    // перезапуск из проверки здоровья и ручной retry, пока ensure идёт, — один spawn
    const tick = sup.healthTick();
    const retry = sup.retry();
    await Bun.sleep(5);
    expect(calls).toBe(2);
    release();
    await Promise.all([tick, retry]);
    expect(calls).toBe(2);
    expect(states.at(-1)?.kind).toBe("ready");
  });

  test("retry сбрасывает бюджет: после failed снова один автоперезапуск", async () => {
    const states: ServerState[] = [];
    const { spawn, calls } = scripted(READY);
    const sup = make(spawn, states, async () => ({ ok: false }));
    await sup.start();
    await sup.healthTick(); // lost → перезапуск
    await sup.healthTick(); // второй сбой подряд → failed
    expect(states.at(-1)?.kind).toBe("failed");
    expect(calls).toHaveLength(2);
    expect(await sup.retry()).not.toBeNull();
    expect(calls).toHaveLength(3);
    await sup.healthTick(); // сбой после ручного retry — снова перезапуск, а не failed
    expect(states.slice(-3).map((s) => s.kind)).toEqual(["lost", "starting", "ready"]);
    expect(calls).toHaveLength(4);
  });

  test("retry запускает проверку здоровья только после успеха", async () => {
    let started = 0;
    const timers: Timers = { ...noTimers, setInterval: () => ++started };
    const ok = new ServerSupervisor({
      binary: ["luna"],
      env: {},
      logPath,
      spawn: scripted(READY).spawn,
      timers,
      onState: () => {},
    });
    await ok.retry();
    expect(started).toBe(1);
    const bad = new ServerSupervisor({
      binary: ["luna"],
      env: {},
      logPath,
      spawn: scripted("").spawn,
      timers,
      onState: () => {},
    });
    expect(await bad.retry()).toBeNull();
    expect(started).toBe(1);
  });

  test("stopIfOurs: свой и без работы — останавливает; занятый или чужой — нет", async () => {
    const mine = scripted(READY, '{"ok":true,"stopped":true}');
    const a = make(mine.spawn, []);
    await a.start();
    await a.stopIfOurs(async () => true);
    expect(mine.calls).toHaveLength(1);
    await a.stopIfOurs(async () => false);
    expect(mine.calls.at(-1)).toEqual(["luna", "server", "stop"]);

    const foreign = scripted(READY.replace('"started":true', '"started":false'));
    const b = make(foreign.spawn, []);
    await b.start();
    await b.stopIfOurs(async () => false);
    expect(foreign.calls).toHaveLength(1);
  });

  test("binaryFor: упакованное и разработка, .exe на Windows", () => {
    expect(binaryFor(true, "/res", "/repo", "linux")).toEqual([join("/res", "luna", "luna")]);
    expect(binaryFor(true, "C:\\res", "/repo", "win32")[0]).toEndWith("luna.exe");
    expect(binaryFor(false, "/res", "/repo")).toEqual([
      "bun",
      join("/repo", "apps", "luna", "src", "cli.ts"),
    ]);
  });
});

for (const owned of [true, false]) {
  test(`Сервер без Desktop сохраняет исходного владельца · свой=${owned}`, async () => {
    const ready = (started: boolean) =>
      JSON.stringify({ ...JSON.parse(READY), started, log: logPath });
    const first = make(scripted(ready(owned)).spawn, []);
    await first.start();
    expect(first.detach()).toBe(true);
    const marker = join(tmp, "desktop-server.json");
    expect(readFileSync(marker, "utf8")).not.toContain("SECRET");
    const next = scripted(ready(false), '{"ok":true,"stopped":true}');
    const second = make(next.spawn, []);
    await second.start();
    expect(() => readFileSync(marker)).toThrow();
    await second.stopIfOurs(async () => false);
    expect(next.calls.length).toBe(owned ? 2 : 1);
  });
}
