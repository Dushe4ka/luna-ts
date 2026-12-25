import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IGNORED_DIRS as CORE_IGNORED_DIRS, isWithin as coreIsWithin } from "@luna/core";
import { projectDocuments } from "../src/main/documents.ts";
import { IGNORED_DIRS } from "../src/main/ignored.ts";
import {
  fileExists,
  type IpcMainLike,
  LIST_LIMIT,
  listFiles,
  type MainBridge,
  openExternal,
  ResultExports,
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
  type Ev = { trusted: boolean };
  function setup(overrides: Partial<MainBridge<Ev>> = {}) {
    const handlers = new Map<string, (event: Ev, ...args: unknown[]) => unknown>();
    const ipc: IpcMainLike<Ev> = { handle: (channel, fn) => handlers.set(channel, fn) };
    const used: string[] = [];
    const bridge: MainBridge<Ev> = {
      server: () => ({ url: "http://127.0.0.1:1", token: "T", version: "1" }),
      serverState: () => ({ kind: "starting" }),
      backgroundGet: () => ({
        background: true,
        keepServer: false,
        autoStart: false,
        supported: true,
      }),
      backgroundSet: (patch) => ({
        background: true,
        keepServer: false,
        autoStart: false,
        supported: true,
        ...patch,
      }),
      retryServer: async () => {},
      replaceServer: async () => {},
      pickFolder: async () => "/x",
      pluginSession: () => null,
      pluginSourceKeyPath: () => null,
      showPluginDialog: async () => null,
      chooseProfileImport: async () => null,
      chooseProfileExport: async () => null,
      prepareResultExport: async () => ({ handle: "handle", expiresAt: 3_600_000 }),
      saveResultAs: async () => "saved",
      startResultDrag: () => false,
      readProjectPreview: async () => null,
      projectPreviewInfo: async () => null,
      readProjectRange: async () => null,
      describeDocuments: async () => [],
      openDocument: async () => false,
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
    ) as unknown as MainBridge<Ev>;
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

  test("фоновый режим — один ключ, только главное окно", () => {
    const { call, callAs, used } = setup();
    expect(() => callAs({ trusted: false }, IPC.backgroundSet, { autoStart: true })).toThrow();
    for (const patch of [
      null,
      {},
      { supported: true },
      { background: 1 },
      { autoStart: true, background: false },
    ])
      expect(() => call(IPC.backgroundSet, patch)).toThrow();
    expect(() => call(IPC.backgroundSet, { autoStart: true }, "--args")).toThrow();
    expect(used).toEqual([]);
    expect(call(IPC.backgroundSet, { background: false })).toMatchObject({ background: false });
    expect(call(IPC.backgroundGet)).toMatchObject({ autoStart: false });
  });

  test("регистрирует все каналы-запросы", () => {
    const { handlers } = setup();
    // рассылки main → renderer и одностороннее `setOpenTask` — не запросы
    const notRequests: string[] = [IPC.serverState, IPC.openTask, IPC.setOpenTask];
    const expected = Object.values(IPC).filter((c) => !notRequests.includes(c));
    expect([...handlers.keys()].sort()).toEqual([...expected].sort());
  });

  test("источник плагина принимает только сессию и тип от своего окна", async () => {
    const { call, callAs, used } = setup();
    const channel = IPC.choosePluginSource;
    expect(() => callAs({ trusted: false }, channel, "s", "zip")).toThrow("недоверенный");
    for (const args of [
      ["s", "zip", "/file.zip"],
      ["../s", "zip"],
      ["s", "direct"],
      ["s", { path: "x" }],
      ["s"],
    ]) {
      expect(() => call(channel, ...args)).toThrow();
    }
    expect(used).toEqual([]);
    expect(await call(channel, "s", "zip")).toBeNull();
    expect(used).not.toContain("showPluginDialog");
  });

  test("смена окна во время выбора не позволяет получить секрет и выдать билет", async () => {
    const event = { trusted: true };
    const session = { id: "s" };
    const server = { url: "http://127.0.0.1:1", token: "T", version: "1" };
    const { callAs, used } = setup({
      server: () => server,
      pluginSession: () => session,
      showPluginDialog: async () => {
        event.trusted = false;
        return root;
      },
    });
    expect(await callAs(event, IPC.choosePluginSource, "s", "folder")).toBeNull();
    expect(used).toContain("showPluginDialog");
    expect(used).not.toContain("pluginSourceKeyPath");
  });

  test("файлы профиля доступны только доверенному окну, пути из renderer запрещены", async () => {
    const { callAs, call, used } = setup();
    for (const channel of [IPC.importProfileFile, IPC.exportProfileFile]) {
      expect(() => callAs({ trusted: false }, channel)).toThrow("недоверенный");
    }
    expect(() => call(IPC.importProfileFile, "/private/input.json")).toThrow();
    expect(() => call(IPC.exportProfileFile, {}, "/private/output.json")).toThrow();
    expect(used).toEqual([]);
    await expect(Promise.resolve(call(IPC.exportProfileFile, { path: "/x" }))).rejects.toThrow();
    expect(used).toEqual([]);
    expect(await call(IPC.importProfileFile)).toBeNull();
    expect(used).toEqual(["chooseProfileImport"]);
  });

  test("экспорт профиля повторно проверяет отправителя после системного диалога", async () => {
    const event = { trusted: true };
    const path = join(root, "profile.json");
    const { callAs } = setup({
      chooseProfileExport: async () => {
        event.trusted = false;
        return path;
      },
    });
    const copy = {
      format: "luna-profile",
      version: 1,
      spec: {
        name: "Обзор",
        instructions: "Проверяй",
        target: "inherit",
        capabilities: ["read"],
        components: [],
        plugins: [],
        delegates: [],
      },
    };
    expect(await callAs(event, IPC.exportProfileFile, copy)).toBe("cancelled");
    expect(readdirSync(root)).toEqual([]);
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
    expect(() => call(IPC.describeDocuments, "s", [1])).toThrow();
    expect(() => call(IPC.describeDocuments, "s", Array(65).fill("a.pdf"))).toThrow();
    expect(() => call(IPC.openDocument, "s", "a.txt", "run")).toThrow();
    expect(() => call(IPC.openDocument, "../s", "a.txt", "open")).toThrow();
    expect(() => call(IPC.prepareResultExport, "../s", "m")).toThrow();
    expect(() => call(IPC.saveResultAs, "s", 42)).toThrow();
    expect(await call(IPC.listFiles, "/w", "p")).toEqual([]);
    expect(seen).toEqual([["/w", "p"]]);
    await expect(Promise.resolve().then(() => call(IPC.fileExists, "/w", 5))).rejects.toThrow();
    expect(await call(IPC.fileExists, "/w", "a.md")).toBe(true);
  });

  test("readProjectPreview проверяет ID и путь до вызова моста", async () => {
    const bytes = Uint8Array.of(0, 255);
    const { call, used } = setup({
      readProjectPreview: async (id, path) => (id === "task" && path === "a.pdf" ? bytes : null),
    });
    expect(() => call(IPC.readProjectPreview, "../task", "a.pdf")).toThrow();
    expect(() => call(IPC.readProjectPreview, "task", {})).toThrow();
    expect(used).toEqual([]);
    expect(await call(IPC.readProjectPreview, "task", "a.pdf")).toEqual(bytes);
  });

  test("IPC проверяет аргументы диапазона до обращения к документу", async () => {
    const { call, used } = setup({
      projectPreviewInfo: async () => ({ size: 3, version: "v1" }),
      readProjectRange: async (id, path, version, offset, length) =>
        id === "task" && path === "a.pdf" && version === "v1" && offset === 1 && length === 2
          ? Uint8Array.of(0, 255)
          : null,
    });
    const range = (offset: unknown, length: unknown) =>
      call(IPC.readProjectRange, "task", "a.pdf", "v1", offset, length);
    expect(() => call(IPC.projectPreviewInfo, "../task", "a.pdf")).toThrow();
    expect(() => call(IPC.projectPreviewInfo, "task", {})).toThrow();
    expect(() => call(IPC.readProjectRange, "../task", "a.pdf", "v1", 0, 1)).toThrow();
    expect(() => call(IPC.readProjectRange, "task", {}, "v1", 0, 1)).toThrow();
    expect(() => call(IPC.readProjectRange, "task", "a.pdf", {}, 0, 1)).toThrow();
    for (const invalid of ["1", null, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
      expect(() => range(invalid, 1)).toThrow();
      expect(() => range(0, invalid)).toThrow();
    }
    expect(() => range(0, 0)).toThrow();
    expect(() => range(0, 1024 * 1024 + 1)).toThrow();
    expect(used).toEqual([]);
    expect(await call(IPC.projectPreviewInfo, "task", "a.pdf")).toEqual({ size: 3, version: "v1" });
    expect(await range(1, 2)).toEqual(Uint8Array.of(0, 255));
  });

  test("server() без готового сервера — ошибка", async () => {
    const { call } = setup({ server: () => null });
    await expect(Promise.resolve().then(() => call(IPC.server))).rejects.toThrow();
  });

  test("drag IPC сразу возвращает результат запуска и проверяет handle", () => {
    const { call, used } = setup({
      startResultDrag: (_event, handle) => handle === "valid-handle",
    });
    expect(() => call(IPC.startResultDrag, {})).toThrow();
    expect(used).toEqual([]);
    expect(call(IPC.startResultDrag, "expired-handle")).toBe(false);
    expect(call(IPC.startResultDrag, "valid-handle")).toBe(true);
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

describe("result exports", () => {
  const conn = { url: "http://127.0.0.1:1234", token: "secret", version: "1" };
  const materialId = "451fa467-93d1-4929-b5e0-0ea4270602d9";
  const material = {
    id: materialId,
    sessionId: "s1",
    kind: "result",
    displayName: "Готовый отчёт.pdf",
    status: "ready",
    byteSize: 4,
    createdAt: 1,
    mediaType: "application/pdf",
  };
  const bytes = new Uint8Array([0, 41, 255, 13]);

  function setup(overrides: { metadata?: unknown; body?: () => Response } = {}) {
    const owner = {};
    const calls: Array<{ url: string; auth: string | null; redirect?: RequestInit["redirect"] }> =
      [];
    let now = 1;
    let connection: ServerConnection | null = conn;
    const exports = new ResultExports({
      connection: () => connection,
      cacheRoot: join(tmp, "exports"),
      now: () => now,
      fetch: async (url, init) => {
        calls.push({
          url,
          auth: new Headers(init.headers).get("authorization"),
          redirect: init.redirect,
        });
        return url.endsWith("/content")
          ? (overrides.body?.() ?? new Response(bytes))
          : Response.json(overrides.metadata ?? material);
      },
    });
    return {
      calls,
      exports,
      owner,
      expire: (ms = 24 * 60 * 60 * 1000) => {
        now += ms;
      },
      setConnection: (value: ServerConnection | null) => {
        connection = value;
      },
    };
  }

  test("подготавливает снимок с видимым именем и выдаёт непрозрачный handle", async () => {
    const { calls, exports, owner, expire } = setup();
    const { handle, expiresAt } = await exports.prepare(owner, "s1", materialId);
    expect(expiresAt).toBe(3_600_001);
    const path = exports.dragPath(owner, handle);
    expect(path).toBeDefined();
    if (path === undefined) throw new Error("нет подготовленного файла");
    expect(path).toEndWith("Готовый отчёт.pdf");
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    expect(handle).not.toContain(path);
    expect(exports.dragPath({}, handle)).toBeUndefined();
    expect(calls).toEqual([
      {
        url: `${conn.url}/sessions/s1/materials/${materialId}`,
        auth: "Bearer secret",
        redirect: "error",
      },
      {
        url: `${conn.url}/sessions/s1/materials/${materialId}/content`,
        auth: "Bearer secret",
        redirect: "error",
      },
    ]);
    expire(3_600_000);
    expect(exports.dragPath(owner, handle)).toBeUndefined();
    const renewed = await exports.prepare(owner, "s1", materialId);
    expect(renewed.handle).not.toBe(handle);
    expect(renewed.expiresAt).toBe(expiresAt + 3_600_000);
    expect(exports.dragPath(owner, renewed.handle)).toBe(path);
    expect(calls.filter(({ url }) => url.endsWith("/content"))).toHaveLength(1);
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
  });

  test("параллельная подготовка сохраняет один снимок с безопасным именем", async () => {
    const { calls, exports, owner } = setup({
      metadata: { ...material, displayName: "../CON.pdf" },
    });
    const [{ handle: a }, { handle: b }] = await Promise.all([
      exports.prepare(owner, "s1", materialId),
      exports.prepare(owner, "s1", materialId),
    ]);
    expect(a).not.toBe(b);
    expect(exports.dragPath(owner, a)).toBe(exports.dragPath(owner, b));
    expect(exports.dragPath(owner, a)).toEndWith("_CON.pdf");
    expect(calls.filter(({ url }) => url.endsWith("/content"))).toHaveLength(1);
  });

  test("при запуске чистятся только старые каталоги снимков", async () => {
    const { exports, owner, expire } = setup();
    const cache = join(tmp, "exports");
    const { handle } = await exports.prepare(owner, "s1", materialId);
    const path = exports.dragPath(owner, handle);
    if (path === undefined) throw new Error("нет подготовленного файла");
    const snapshot = dirname(path);
    utimesSync(snapshot, 0, 0);
    const other = join(cache, "other");
    mkdirSync(other);
    utimesSync(other, 0, 0);
    await exports.cleanOld();
    expect(readdirSync(cache)).toHaveLength(2);
    expire();
    await exports.cleanOld();
    expect(readdirSync(cache)).toEqual(["other"]);
  });

  test("отменённый диалог не скачивает содержимое, успешный атомарно заменяет файл", async () => {
    const { calls, exports } = setup();
    const path = join(root, "Моя копия.pdf");
    writeFileSync(path, "старые байты");
    expect(
      await exports.save("s1", materialId, async (name) => {
        expect(name).toBe(material.displayName);
        return null;
      }),
    ).toBe("cancelled");
    expect(calls).toHaveLength(1);
    expect(readFileSync(path, "utf8")).toBe("старые байты");
    expect(await exports.save("s1", materialId, async () => path)).toBe("saved");
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    expect(readdirSync(root)).toEqual(["Моя копия.pdf"]);
  });

  for (const body of [
    () => new Response(bytes.slice(0, 1)),
    () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("обрыв"));
          },
        }),
      ),
  ]) {
    test("после неполного скачивания прежний файл и каталог назначения целы", async () => {
      const { exports, owner } = setup({ body });
      const path = join(root, "existing.pdf");
      writeFileSync(path, "original");
      await expect(exports.save("s1", materialId, async () => path)).rejects.toThrow();
      expect(readFileSync(path, "utf8")).toBe("original");
      expect(readdirSync(root)).toEqual(["existing.pdf"]);
      await expect(exports.prepare(owner, "s1", materialId)).rejects.toThrow();
      expect(readdirSync(join(tmp, "exports"))).toEqual([]);
    });
  }

  test("отсекает вход, незавершённый материал и результаты соседней сессии", async () => {
    for (const metadata of [
      { ...material, kind: "input" },
      { ...material, status: "processing" },
      { ...material, sessionId: "s2" },
      { ...material, id: "74e44fc8-f5ca-4ab2-9c8c-3f697ac18cc5" },
    ]) {
      const { calls, exports, owner } = setup({ metadata });
      await expect(exports.prepare(owner, "s1", materialId)).rejects.toThrow();
      expect(calls).toHaveLength(1);
    }
  });

  test("соединение должно оставаться локальным и принадлежать тому же серверу", async () => {
    const { calls, exports, owner, setConnection } = setup();
    setConnection({ ...conn, url: "https://example.com" });
    await expect(exports.prepare(owner, "s1", materialId)).rejects.toThrow();
    expect(calls).toEqual([]);
    setConnection(conn);
    const { handle } = await exports.prepare(owner, "s1", materialId);
    setConnection({ ...conn, token: "other" });
    expect(exports.dragPath(owner, handle)).toBeUndefined();
  });
});

describe("Документы чата", () => {
  function setup(materials?: string) {
    const opened: string[] = [];
    const actions = projectDocuments({
      session: async (id) =>
        id === "task" ? { workdir: root, ...(materials ? { materials } : {}) } : undefined,
      openPath: async (file) => {
        opened.push(file);
        return "";
      },
      showItemInFolder: (file) => {
        opened.push(file);
      },
    });
    return { ...actions, opened };
  }

  test("readProjectPreview возвращает исходные байты без открытия файла в системе", async () => {
    const { readProjectPreview, openDocument, opened } = setup();
    const html = "<script>throw 1</script>";
    writeFileSync(join(root, "страница.HTML"), html);
    expect(await readProjectPreview("task", "страница.HTML")).toEqual(
      new TextEncoder().encode(html),
    );
    expect(await openDocument("task", "страница.HTML", "open")).toBe(false);
    const bytes = new Uint8Array(1024 * 1024 + 3);
    bytes.set([0, 128, 255], bytes.length - 3);
    const path = join(root, "данные.pdf");
    writeFileSync(path, bytes);
    expect(await readProjectPreview("task", path)).toEqual(bytes);
    expect(await readProjectPreview("other", path)).toBeNull();
    truncateSync(path, 25 * 1024 * 1024 + 1);
    expect(await readProjectPreview("task", path)).toBeNull();
    expect(opened).toEqual([]);
  });

  test("диапазон выдаёт ровно запрошенные байты проверенной версии", async () => {
    const { projectPreviewInfo, readProjectRange, opened } = setup();
    const name = "данные.pdf";
    const path = join(root, name);
    const mib = 1024 * 1024;
    const bytes = new Uint8Array(mib + 3);
    bytes.set([128, 0, 255], mib);
    writeFileSync(path, bytes);
    const info = await projectPreviewInfo("task", name);
    if (!info) throw new Error("Нет версии");
    expect(info).toEqual({ size: bytes.length, version: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(await projectPreviewInfo("task", path)).toEqual(info);
    const read = (offset: number, length: number) =>
      readProjectRange("task", name, info.version, offset, length);
    const chunk = await read(3, mib);
    expect(chunk).toEqual(bytes.slice(3));
    expect(chunk?.buffer.byteLength).toBe(mib);
    expect(await read(mib + 2, 1)).toEqual(Uint8Array.of(255));
    expect(await read(mib + 2, 2)).toBeNull();
    expect(await read(mib + 3, 1)).toBeNull();
    expect(await read(0, mib + 1)).toBeNull();
    expect(await read(0, 0)).toBeNull();
    expect(await read(-1, 1)).toBeNull();
    expect(await read(0.1, 1)).toBeNull();
    expect(await readProjectRange("task", name, "wrong", 0, 1)).toBeNull();
    expect(await readProjectRange("other", name, info.version, 0, 1)).toBeNull();
    truncateSync(path, 25 * mib);
    const max = await projectPreviewInfo("task", name);
    if (!max) throw new Error("Файл на границе лимита отклонён");
    expect(await readProjectRange("task", name, max.version, 25 * mib - 1, 1)).toEqual(
      Uint8Array.of(0),
    );
    truncateSync(path, 25 * mib + 1);
    expect(await projectPreviewInfo("task", name)).toBeNull();
    expect(await readProjectRange("task", name, max.version, 0, 1)).toBeNull();
    truncateSync(path, 0);
    expect((await projectPreviewInfo("task", name))?.size).toBe(0);
    expect(opened).toEqual([]);
  });

  test("версия привязана к задаче и разрешённой папке чата", async () => {
    const chat = join(root, "Чат");
    mkdirSync(chat);
    const file = join(chat, "отчёт.txt");
    writeFileSync(file, "abc");
    writeFileSync(join(root, "секрет.txt"), "xyz");
    let materials: string | undefined = chat;
    const docs = projectDocuments({
      session: async () => ({ workdir: root, ...(materials ? { materials } : {}) }),
      openPath: async () => "",
      showItemInFolder: () => {},
    });
    const info = await docs.projectPreviewInfo("task", "отчёт.txt");
    if (!info) throw new Error("Нет версии");
    expect(await docs.projectPreviewInfo("task", join(root, "секрет.txt"))).toBeNull();
    expect(await docs.readProjectRange("task", file, info.version, 0, 1)).toEqual(
      Uint8Array.of(97),
    );
    expect(await docs.readProjectRange("other", file, info.version, 0, 1)).toBeNull();
    materials = undefined;
    expect(await docs.readProjectRange("task", file, info.version, 0, 1)).toBeNull();
  });

  test("смена файла того же размера и отзыв доступа отменяют чтение диапазона", async () => {
    const path = join(root, "данные.log");
    writeFileSync(path, "abc");
    const { projectPreviewInfo, readProjectRange } = setup();
    const old = await projectPreviewInfo("task", path);
    if (!old) throw new Error("Нет версии");
    writeFileSync(path, "xyz");
    utimesSync(path, 1000, 1000);
    expect(await readProjectRange("task", path, old.version, 0, 3)).toBeNull();
    const info = await projectPreviewInfo("task", path);
    if (!info) throw new Error("Нет новой версии");
    expect(info.version).not.toBe(old.version);
    for (const revoke of [true, false]) {
      let checks = 0;
      const docs = projectDocuments({
        async session() {
          if (++checks === 2) {
            if (revoke) return undefined;
            unlinkSync(path);
            writeFileSync(path, "new");
            utimesSync(path, 1000, 1000);
          }
          return { workdir: root };
        },
        openPath: async () => "",
        showItemInFolder: () => {},
      });
      expect(await docs.readProjectRange("task", path, info.version, 0, 3)).toBeNull();
      expect(checks).toBe(2);
    }
    expect(await readProjectRange("task", path, info.version, 0, 3)).toBeNull();
  });

  test("readProjectPreview ограничен папкой чата и не подменяет вложенный путь одноимённой папкой", async () => {
    const chat = join(root, "Чат");
    touch("Чат/данные.tsv");
    touch("Другой/данные.tsv");
    const { readProjectPreview } = setup(chat);
    expect(await readProjectPreview("task", "данные.tsv")).toEqual(new Uint8Array());
    expect(await readProjectPreview("task", "Чат/данные.tsv")).toEqual(new Uint8Array());
    expect(await readProjectPreview("task", join(root, "Другой", "данные.tsv"))).toBeNull();
    expect(
      await setup(join(root, "Другой", "Чат")).readProjectPreview("task", "данные.tsv"),
    ).toBeNull();
  });

  test("readProjectPreview не выдаёт байты после потери доступа к задаче", async () => {
    touch("документ.log");
    let active = true;
    const { readProjectPreview } = projectDocuments({
      async session() {
        if (!active) return undefined;
        active = false;
        return { workdir: root };
      },
      openPath: async () => "",
      showItemInFolder: () => {},
    });
    expect(await readProjectPreview("task", "документ.log")).toBeNull();
  });

  test("readProjectPreview отбрасывает снимок, если файл изменился до выдачи", async () => {
    const file = join(root, "данные.csv");
    writeFileSync(file, "до");
    let checks = 0;
    const { readProjectPreview } = projectDocuments({
      async session() {
        if (++checks === 2) writeFileSync(file, "после");
        return { workdir: root };
      },
      openPath: async () => "",
      showItemInFolder: () => {},
    });
    expect(await readProjectPreview("task", "данные.csv")).toBeNull();
    expect(readFileSync(file, "utf8")).toBe("после");
  });

  test("только обычные документы текущей задачи, в том числе по абсолютному пути", async () => {
    const { describeDocuments, openDocument, opened } = setup();
    const name = "Отчёты/Мой отчёт.PDF";
    touch(name);
    const file = join(root, name);
    expect(await describeDocuments("task", [name, file])).toEqual([
      { path: name, size: 0 },
      { path: name, size: 0 },
    ]);
    expect(await openDocument("task", name, "open")).toBe(true);
    expect(await openDocument("task", name, "reveal")).toBe(true);
    expect(await openDocument("other", name, "open")).toBe(false);
    // На Windows временная папка может использовать короткое имя 8.3.
    const canonical = await realpath(file);
    expect(opened).toEqual([canonical, canonical]);
  });

  test("полный путь через имя папки, с которым сервер открыл проект", async () => {
    const alias = join(tmp, "Проект");
    symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    touch("План.pdf");
    const { describeDocuments } = projectDocuments({
      session: async () => ({ workdir: alias }),
      openPath: async () => "",
      showItemInFolder: () => {},
    });
    const doc = { path: "План.pdf", size: 0 };
    expect(
      await describeDocuments("task", [
        join(alias, doc.path),
        await realpath(join(root, doc.path)),
        join(outside, "secret.txt"),
      ]),
    ).toEqual([doc, doc, null]);
  });

  test("запрещены выход из проекта, исполняемые файлы, ссылки, папки, UNC, ADS и URL", async () => {
    const { describeDocuments, openDocument, readProjectPreview, projectPreviewInfo, opened } =
      setup();
    const bad = [
      "run.pdf.exe",
      "run.command",
      "x.html",
      "x.js",
      "x.docm",
      "evil.desktop",
      ".hidden.txt",
      "run.url",
      "go.lnk",
    ];
    for (const name of bad) touch(name);
    mkdirSync(join(root, "dir.pdf"));
    bad.push(
      "dir.pdf",
      "../outside/secret.txt",
      "..\\outside\\secret.txt",
      join(outside, "secret.txt"),
      "//host/x.pdf",
      "file:///secret.txt",
      "https://host/a.pdf",
      "x:stream.pdf",
      "missing.pdf",
    );
    if (process.platform !== "win32") {
      touch("script.txt");
      chmodSync(join(root, "script.txt"), 0o755);
      symlinkSync(outside, join(root, "alias"));
      linkSync(join(outside, "secret.txt"), join(root, "hard.txt"));
      bad.push("script.txt", "alias/secret.txt", "hard.txt");
      touch("swap.pdf");
      expect((await describeDocuments("task", ["swap.pdf"]))[0]).toBeTruthy();
      unlinkSync(join(root, "swap.pdf"));
      symlinkSync(join(outside, "secret.txt"), join(root, "swap.pdf"));
      bad.push("swap.pdf");
    }
    expect(await describeDocuments("task", bad)).toEqual(bad.map(() => null));
    for (const path of bad) {
      expect(await openDocument("task", path, "open")).toBe(false);
      if (path !== "x.html") {
        expect(await readProjectPreview("task", path)).toBeNull();
        expect(await projectPreviewInfo("task", path)).toBeNull();
      }
    }
    expect(opened).toEqual([]);
  });

  test("Личное ограничено папкой беседы", async () => {
    touch("Чат 1/Отчёт.txt");
    touch("Чат 2/Секрет.txt");
    const { openDocument, opened } = setup(join(root, "Чат 1"));
    expect(await openDocument("task", "Чат 1/Отчёт.txt", "open")).toBe(true);
    expect(await openDocument("task", "Отчёт.txt", "open")).toBe(true);
    expect(await openDocument("task", join(root, "Чат 2/Секрет.txt"), "open")).toBe(false);
    expect(await openDocument("task", "Чат 2/Секрет.txt", "open")).toBe(false);
    expect(opened).toHaveLength(2);
  });
});

test("result перед открытием проверяет точный адрес и отказывает при старом сервере", async () => {
  const opened: string[] = [];
  const allowed = "https://inside.test/output";
  const deps = {
    offline: (url: string) =>
      serverOffline(
        { url: "http://127.0.0.1:1", token: "T", version: "1" },
        async (path, init) => {
          if (!path.endsWith("/settings/result")) return Response.json({ offline: false });
          const target = JSON.parse(String(init.body)).url;
          return Response.json(
            target === "https://old.test/" ? { offline: false } : { allowed: target === allowed },
          );
        },
        url,
      ),
    openExternal: async (url: string) => {
      opened.push(url);
    },
    writeClipboard: () => {},
  };
  for (const url of [allowed, `${allowed}2`, "https://outside.test/", "https://old.test/"])
    await openExternal(url, deps);
  expect(opened).toEqual([allowed]);
});
