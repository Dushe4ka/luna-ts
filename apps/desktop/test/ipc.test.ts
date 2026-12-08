import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IGNORED_DIRS as CORE_IGNORED_DIRS, isWithin as coreIsWithin } from "@luna/core";
import { IGNORED_DIRS } from "../src/main/ignored.ts";
import {
  fileExists,
  type IpcMainLike,
  LIST_LIMIT,
  listFiles,
  type MainBridge,
  openExternal,
  registerIpc,
  registerOpenTask,
  serverOffline,
} from "../src/main/ipc.ts";
import { isWithin } from "../src/main/paths.ts";
import { IPC, type ServerConnection } from "../src/shared/bridge.ts";

let tmp: string;
let root: string;
let outside: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "desktop-ipc-")));
  root = join(tmp, "Мой проект");
  outside = join(tmp, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "x");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const touch = (rel: string) => {
  const parts = rel.split("/");
  if (parts.length > 1) mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true });
  writeFileSync(join(root, ...parts), "");
};

describe("listFiles", () => {
  test("относительные пути через / по префиксу пути или имени", async () => {
    touch("src/main.ts");
    touch("src/app/Main.tsx");
    touch("README.md");
    expect((await listFiles(root, "src/")).sort()).toEqual(["src/app/Main.tsx", "src/main.ts"]);
    expect((await listFiles(root, "main")).sort()).toEqual(["src/app/Main.tsx", "src/main.ts"]);
    expect(await listFiles(root, "READ")).toEqual(["README.md"]);
  });

  test("не выходит за workdir через ../", async () => {
    touch("a.txt");
    expect(await listFiles(root, "../")).toEqual([]);
    expect(await listFiles(root, "../outside/secret")).toEqual([]);
    expect(await listFiles(join(root, ".."), "")).not.toContain("../outside/secret.txt");
  });

  test("симлинк наружу пропускается, внутрь — нет", async () => {
    touch("inner/file.txt");
    symlinkSync(outside, join(root, "out-dir"));
    symlinkSync(join(outside, "secret.txt"), join(root, "out-file.txt"));
    symlinkSync(join(root, "inner", "file.txt"), join(root, "in-link.txt"));
    const all = await listFiles(root, "");
    expect(all.some((p) => p.includes("secret"))).toBe(false);
    expect(all).not.toContain("out-file.txt");
    expect(all).toContain("in-link.txt");
    expect(all).toContain("inner/file.txt");
  });

  test("пропускает node_modules и .git", async () => {
    touch("node_modules/pkg/index.js");
    touch(".git/HEAD");
    touch("index.js");
    expect(await listFiles(root, "")).toEqual(["index.js"]);
    expect(await listFiles(root, "node_modules/")).toEqual([]);
  });

  test("лимит 50 совпадений", async () => {
    for (let i = 0; i < 80; i++) touch(`f${i}.txt`);
    expect(LIST_LIMIT).toBe(50);
    expect(await listFiles(root, "f")).toHaveLength(50);
  });

  test("не глубже 6 уровней", async () => {
    touch("1/2/3/4/5/six.txt");
    touch("1/2/3/4/5/6/seven.txt");
    const all = await listFiles(root, "");
    expect(all).toContain("1/2/3/4/5/six.txt");
    expect(all).not.toContain("1/2/3/4/5/6/seven.txt");
  });

  test("относительный или несуществующий workdir — пусто", async () => {
    expect(await listFiles("relative/dir", "")).toEqual([]);
    expect(await listFiles(join(tmp, "нет"), "")).toEqual([]);
  });

  test("список игнорирования совпадает с @luna/core", () => {
    expect([...IGNORED_DIRS].sort()).toEqual([...CORE_IGNORED_DIRS].sort());
  });

  test("isWithin совпадает с @luna/core", () => {
    const base = join(tmp, "проект");
    const cases = [
      base,
      join(base, "a", "b"),
      join(base, "..проект"),
      `${base}-2`,
      join(base, ".."),
      tmp,
      "relative/x",
    ];
    for (const child of cases) expect(isWithin(child, base)).toBe(coreIsWithin(child, base));
  });
});

describe("fileExists", () => {
  test("файл внутри папки: есть / нет; относительный и абсолютный путь", async () => {
    touch("notes.md");
    touch("src/a.ts");
    expect(await fileExists(root, "notes.md")).toBe(true);
    expect(await fileExists(root, "src/a.ts")).toBe(true);
    expect(await fileExists(root, join(root, "src", "a.ts"))).toBe(true);
    expect(await fileExists(root, "new.md")).toBe(false);
    expect(await fileExists(root, "нет/new.md")).toBe(false);
  });

  test("про пути снаружи — ничего: `..`, абсолютный, симлинк наружу", async () => {
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    expect(await fileExists(root, "../outside/secret.txt")).toBeNull();
    expect(await fileExists(root, join(outside, "secret.txt"))).toBeNull();
    expect(await fileExists(root, join(outside, "нет.txt"))).toBeNull();
    expect(await fileExists(root, "link.txt")).toBeNull();
  });

  test("каталог, сама папка, пустой путь, относительная папка — не «файл есть»", async () => {
    touch("src/a.ts");
    expect(await fileExists(root, "src")).toBe(false);
    expect(await fileExists(root, ".")).toBeNull();
    expect(await fileExists(root, "")).toBeNull();
    expect(await fileExists("relative/dir", "a")).toBeNull();
    expect(await fileExists(join(tmp, "нет"), "a")).toBeNull();
  });
});

describe("openExternal", () => {
  const deps = (offline: boolean) => {
    const calls = { opened: [] as string[], copied: [] as string[] };
    return {
      calls,
      deps: {
        offline: async () => offline,
        openExternal: async (url: string) => {
          calls.opened.push(url);
        },
        writeClipboard: (text: string) => {
          calls.copied.push(text);
        },
      },
    };
  };

  test("в офлайне копирует и не открывает", async () => {
    const { calls, deps: d } = deps(true);
    expect(await openExternal("https://example.com/x", d)).toBe("copied");
    expect(calls.opened).toEqual([]);
    expect(calls.copied).toEqual(["https://example.com/x"]);
  });

  test("онлайн — открывает системным браузером", async () => {
    const { calls, deps: d } = deps(false);
    expect(await openExternal("https://example.com/x", d)).toBe("opened");
    expect(calls.opened).toEqual(["https://example.com/x"]);
    expect(calls.copied).toEqual([]);
  });

  test("не http(s)/mailto — отказ", async () => {
    const { calls, deps: d } = deps(false);
    await expect(openExternal("file:///etc/passwd", d)).rejects.toThrow();
    await expect(openExternal("javascript:alert(1)", d)).rejects.toThrow();
    expect(calls.opened).toEqual([]);
  });
});

describe("serverOffline", () => {
  const conn: ServerConnection = { url: "http://127.0.0.1:1", token: "T", version: "1" };
  const settings = (offline: boolean) => ({
    provider: "openai",
    model: null,
    providers: [],
    offline,
    access: "ask",
    max_concurrent: null,
    max_concurrent_effective: 2,
    max_cost: null,
    personal_dir: null,
  });

  test("читает флаг offline из GET /settings с токеном", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchFn = async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization") });
      return Response.json(settings(true));
    };
    expect(await serverOffline(conn, fetchFn)).toBe(true);
    expect(seen).toEqual([{ url: "http://127.0.0.1:1/settings", auth: "Bearer T" }]);
    expect(await serverOffline(conn, async () => Response.json(settings(false)))).toBe(false);
  });

  test("нет сервера или ошибка — считаем офлайном (ссылку копируем)", async () => {
    expect(await serverOffline(null)).toBe(true);
    const failing = async () => {
      throw new Error("ECONNREFUSED");
    };
    expect(await serverOffline(conn, failing)).toBe(true);
  });
});

describe("registerIpc", () => {
  function setup(overrides: Partial<MainBridge> = {}) {
    type Ev = { trusted: boolean };
    const handlers = new Map<string, (event: Ev, ...args: unknown[]) => unknown>();
    const ipc: IpcMainLike<Ev> = { handle: (channel, fn) => handlers.set(channel, fn) };
    const used: string[] = [];
    const bridge: MainBridge = {
      server: () => ({ url: "http://127.0.0.1:1", token: "T", version: "1" }),
      serverState: () => ({ kind: "starting" }),
      retryServer: async () => {},
      replaceServer: async () => {},
      pickFolder: async () => "/x",
      openPath: async () => {},
      openExternal: async () => "opened",
      listFiles: async () => ["a"],
      fileExists: async () => true,
      ...overrides,
    };
    // запоминаем, какие методы моста реально вызывались
    const spied = Object.fromEntries(
      Object.entries(bridge).map(([name, fn]) => [
        name,
        (...args: unknown[]) => {
          used.push(name);
          return (fn as (...a: unknown[]) => unknown)(...args);
        },
      ]),
    ) as unknown as MainBridge;
    registerIpc(ipc, spied, (event) => event.trusted);
    const callAs = (event: Ev, channel: string, ...args: unknown[]) => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`нет канала ${channel}`);
      return fn(event, ...args);
    };
    const call = (channel: string, ...args: unknown[]) =>
      callAs({ trusted: true }, channel, ...args);
    return { handlers, call, callAs, used };
  }

  test("регистрирует все каналы-запросы", () => {
    const { handlers } = setup();
    // рассылки main → renderer и одностороннее `setOpenTask` — не запросы
    const notRequests: string[] = [IPC.serverState, IPC.openTask, IPC.setOpenTask];
    const expected = Object.values(IPC).filter((c) => !notRequests.includes(c));
    expect([...handlers.keys()].sort()).toEqual([...expected].sort());
  });

  test("аргументы проверяются: не-строка отклоняется", async () => {
    const seen: unknown[] = [];
    const { call } = setup({
      listFiles: async (w, p) => {
        seen.push([w, p]);
        return [];
      },
    });
    await expect(Promise.resolve().then(() => call(IPC.listFiles, 1, ""))).rejects.toThrow();
    await expect(Promise.resolve().then(() => call(IPC.openPath, {}))).rejects.toThrow();
    await expect(Promise.resolve().then(() => call(IPC.openExternal))).rejects.toThrow();
    expect(seen).toEqual([]);
    expect(await call(IPC.listFiles, "/w", "p")).toEqual([]);
    expect(seen).toEqual([["/w", "p"]]);
    await expect(Promise.resolve().then(() => call(IPC.fileExists, "/w", 5))).rejects.toThrow();
    expect(await call(IPC.fileExists, "/w", "a.md")).toBe(true);
  });

  test("server() без готового сервера — ошибка", async () => {
    const { call } = setup({ server: () => null });
    await expect(Promise.resolve().then(() => call(IPC.server))).rejects.toThrow();
  });

  test("недоверенный отправитель: любой канал отклоняется, мост не вызывается", async () => {
    const { handlers, callAs, used } = setup();
    for (const channel of handlers.keys()) {
      await expect(
        Promise.resolve().then(() => callAs({ trusted: false }, channel, "/w", "p")),
      ).rejects.toThrow("недоверенный");
    }
    expect(used).toEqual([]);
  });
});

describe("registerOpenTask", () => {
  test("открытая задача: только от доверенного отправителя и только строка или null", () => {
    type Ev = { trusted: boolean };
    const listeners = new Map<string, (event: Ev, ...args: unknown[]) => void>();
    const got: Array<string | null> = [];
    registerOpenTask(
      { on: (channel, fn) => void listeners.set(channel, fn) },
      (id) => got.push(id),
      (event: Ev) => event.trusted,
    );
    const send = listeners.get(IPC.setOpenTask);
    expect(send).toBeDefined();
    send?.({ trusted: true }, "s1");
    send?.({ trusted: true }, null);
    send?.({ trusted: false }, "чужое");
    send?.({ trusted: true }, 42);
    send?.({ trusted: true }, "x".repeat(10_000));
    expect(got).toEqual(["s1", null]);
  });
});
