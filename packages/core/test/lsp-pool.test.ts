import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  detectLanguage,
  findServer,
  LANGUAGE_MARKERS,
  LspClient,
  type LspClientOptions,
  type LspDocument,
  LspPool,
  type LspPoolOptions,
  languageIdFor,
  processAlive,
  runArgv,
  serverCandidates,
  toAbsPath,
} from "@luna/core";

const IS_WIN = process.platform === "win32";
const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lsp-pool-")));
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

const FIXTURE = join(import.meta.dir, "fixtures", "fake-lsp.ts");
const ARGV = [process.execPath, FIXTURE];
let seq = 0;
const pools: LspPool[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.closeAll()));
});

function dir(): AbsPath {
  const path = join(base, `p${++seq}`);
  mkdirSync(path);
  return toAbsPath(path);
}

function pool(opts: LspPoolOptions = {}): LspPool {
  const p = new LspPool(opts);
  pools.push(p);
  return p;
}

const env = (mode = "ok") => ({ ...process.env, FAKE_LSP_MODE: mode });

async function waitFor(probe: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > until) throw new Error("waitFor timed out");
    await Bun.sleep(20);
  }
}

function doc(root: AbsPath): LspDocument {
  return {
    path: toAbsPath(join(root, "a.ts")),
    text: "function foo() {\n}\nfoo();\n",
    languageId: "typescript",
  };
}

/** Уронить сервер: в режиме `crash` фикстура выходит на `definition`. */
async function crash(c: LspClient, root: AbsPath): Promise<void> {
  await c.definition(doc(root), 2, 0).catch(() => {});
  await c.exited;
}

describe("LspPool", () => {
  test("параллельные client() с одним ключом делят один процесс", async () => {
    const root = dir();
    const p = pool();
    const [a, b] = await Promise.all([
      p.client(root, "typescript", ARGV, env()),
      p.client(root, "typescript", ARGV, env()),
    ]);
    expect(a.pid).toBe(b.pid);
    expect(p.size).toBe(1);
    expect(await a.definition(doc(root), 2, 0)).toHaveLength(1);
    // другой язык — другой сервер
    const c = await p.client(root, "javascript", ARGV, env());
    expect(c.pid).not.toBe(a.pid);
    expect(p.size).toBe(2);
  });

  test("простой: по таймеру сервер закрывается и уходит из пула", async () => {
    const root = dir();
    const p = pool({ idleMs: 300 });
    const c = await p.client(root, "typescript", ARGV, env());
    // таймер простоя идёт от готового клиента: сразу после старта сервер жив и в пуле
    expect(c.alive).toBe(true);
    expect(p.size).toBe(1);
    await Bun.sleep(1000);
    expect(p.size).toBe(0);
    await waitFor(() => !processAlive(c.pid));
    expect(processAlive(c.pid)).toBe(false);
  });

  test("killAll() синхронно убивает серверы (Review Focus 2)", async () => {
    const root = dir();
    const p = pool();
    const c = await p.client(root, "typescript", ARGV, env());
    expect(processAlive(c.pid)).toBe(true);
    p.killAll();
    expect(p.size).toBe(0);
    await waitFor(() => !processAlive(c.pid));
    expect(processAlive(c.pid)).toBe(false);
  });

  test("killAll() убивает и сервер, который ещё стартует (no-init)", async () => {
    const root = dir();
    let pid = 0;
    const p = pool({
      // настоящий старт; pid запоминается тем же `onSpawn`, что использует пул
      start: (opts) =>
        LspClient.start({
          ...opts,
          onSpawn: (proc) => {
            pid = proc.pid;
            opts.onSpawn?.(proc);
          },
        }),
    });
    const starting = p.client(root, "typescript", ARGV, env("no-init"));
    starting.catch(() => {});
    await waitFor(() => pid > 0 && processAlive(pid));
    p.killAll(); // `initialize` не отвечен: клиента ещё нет, только процесс
    expect(p.size).toBe(0);
    await waitFor(() => !processAlive(pid));
    expect(processAlive(pid)).toBe(false);
    await expect(starting).rejects.toThrow();
  });

  test("упавший сервер перезапускается, старый процесс не остаётся сиротой", async () => {
    const root = dir();
    const p = pool();
    const first = await p.client(root, "typescript", ARGV, env("crash"));
    await crash(first, root);
    const second = await p.client(root, "typescript", ARGV, env("crash"));
    expect(second.pid).not.toBe(first.pid);
    expect(second.alive).toBe(true);
    expect(p.size).toBe(1);
  });

  test("мёртвый клиент закрывается (close) перед удалением из пула", async () => {
    const root = dir();
    let closed = 0;
    let started = 0;
    const fake = (alive: () => boolean) =>
      ({
        pid: 1_000_000 + started,
        get alive() {
          return alive();
        },
        close: async () => {
          closed++;
        },
        kill: () => {},
      }) as unknown as LspClient;
    let dead = false;
    const p = pool({
      start: async () => {
        started++;
        return fake(() => started > 1 || !dead);
      },
    });
    await p.client(root, "typescript", ARGV, env());
    dead = true; // соединение закрыто (например, битый кадр), а процесс ещё жив
    await p.client(root, "typescript", ARGV, env());
    expect(closed).toBe(1);
    expect(started).toBe(2);
  });

  test("три падения подряд: дальше 'keeps crashing' до конца окна", async () => {
    const root = dir();
    const p = pool({ maxCrashes: 3 });
    for (let i = 0; i < 3; i++) {
      const c = await p.client(root, "typescript", ARGV, env("crash"));
      await crash(c, root);
    }
    await expect(p.client(root, "typescript", ARGV, env("crash"))).rejects.toThrow(
      "the language server keeps crashing",
    );
    expect(p.size).toBe(0);
  });

  test("неудачный start() — тоже падение; после окна сервер снова стартует", async () => {
    const root = dir();
    let calls = 0;
    const p = pool({
      maxCrashes: 3,
      crashWindowMs: 200,
      start: async (opts: LspClientOptions) => {
        calls++;
        if (calls <= 3) throw new Error("spawn failed");
        return LspClient.start(opts);
      },
    });
    for (let i = 0; i < 3; i++) {
      await expect(p.client(root, "typescript", ARGV, env())).rejects.toThrow("spawn failed");
    }
    await expect(p.client(root, "typescript", ARGV, env())).rejects.toThrow(
      "the language server keeps crashing",
    );
    expect(calls).toBe(3);
    await Bun.sleep(300);
    const c = await p.client(root, "typescript", ARGV, env());
    expect(c.alive).toBe(true);
    expect(calls).toBe(4);
  });

  test("defaultLspPool(): один объект, exit-обработчик ставится ровно один раз", async () => {
    // в отдельном процессе: другие тесты этого процесса могли уже вызвать defaultLspPool()
    const script = join(base, "default-pool.ts");
    const core = join(import.meta.dir, "..", "src", "index.ts").replaceAll("\\", "/");
    writeFileSync(
      script,
      [
        `import { defaultLspPool } from ${JSON.stringify(core)};`,
        `const before = process.listenerCount("exit");`,
        `const a = defaultLspPool();`,
        `const b = defaultLspPool();`,
        `console.log(JSON.stringify({ same: a === b, delta: process.listenerCount("exit") - before }));`,
      ].join("\n"),
    );
    const res = await runArgv([process.execPath, script], {
      cwd: toAbsPath(base),
      timeoutMs: 60_000,
      env: process.env,
      stderr: "separate",
    });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.output.trim())).toEqual({ same: true, delta: 1 });
  });
});

describe("detectLanguage (test_detect_language_*)", () => {
  test("без маркеров — null", () => {
    expect(detectLanguage(dir())).toBeNull();
  });

  for (const [marker, language] of LANGUAGE_MARKERS) {
    test(`${marker} → ${language}`, () => {
      const root = dir();
      writeFileSync(join(root, marker), "");
      expect(detectLanguage(root)).toBe(language);
    });
  }

  test("порядок маркеров как в Python: pyproject.toml раньше package.json", () => {
    const root = dir();
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "pyproject.toml"), "");
    expect(detectLanguage(root)).toBe("python");
  });

  test("каталог с именем маркера — не маркер", () => {
    const root = dir();
    mkdirSync(join(root, "go.mod"));
    expect(detectLanguage(root)).toBeNull();
  });
});

describe("findServer / languageIdFor", () => {
  test("программа из PATH → argv с абсолютным путём", () => {
    const bin = dir();
    const name = IS_WIN ? "pyright-langserver.cmd" : "pyright-langserver";
    const path = join(bin, name);
    writeFileSync(path, IS_WIN ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n");
    if (!IS_WIN) chmodSync(path, 0o755);
    const found = findServer("python", { PATH: bin });
    expect(found).not.toBeNull();
    expect((found?.[0] ?? "").toLowerCase()).toBe(path.toLowerCase());
    expect(found?.slice(1)).toEqual(["--stdio"]);
  });

  test("пустой PATH или неизвестный язык → null", () => {
    expect(findServer("python", { PATH: "" })).toBeNull();
    expect(findServer("python", {})).toBeNull();
    expect(findServer("cobol", { PATH: process.env.PATH })).toBeNull();
    // `[agent] language` от пользователя: имена из прототипа объекта — не языки
    expect(findServer("constructor", { PATH: "" })).toBeNull();
    expect(findServer("__proto__", { PATH: "" })).toBeNull();
    expect(serverCandidates("constructor")).toEqual([]);
    expect(serverCandidates("go")).toEqual([["gopls"]]);
  });

  test("languageIdFor: по расширению, иначе язык проекта", () => {
    expect(languageIdFor("a.py", "x")).toBe("python");
    expect(languageIdFor("a.pyi", "x")).toBe("python");
    expect(languageIdFor("a.mts", "x")).toBe("typescript");
    expect(languageIdFor("a.tsx", "x")).toBe("typescriptreact");
    expect(languageIdFor("a.cjs", "x")).toBe("javascript");
    expect(languageIdFor("a.jsx", "x")).toBe("javascriptreact");
    expect(languageIdFor("a.go", "x")).toBe("go");
    expect(languageIdFor("a.rs", "x")).toBe("rust");
    expect(languageIdFor("Makefile", "go")).toBe("go");
  });
});
