import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { collect, type DoctorDeps, pathOf, render, runDoctor } from "../src/doctor.ts";
import { tokenPath, writeTokenFile } from "../src/server/auth.ts";

let tmp: string;
let env: Record<string, string | undefined>;
let servers: ReturnType<typeof Bun.serve>[];

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "доктор-")));
  env = {
    HOME: join(tmp, "home"),
    XDG_CONFIG_HOME: join(tmp, "cfg"),
    XDG_STATE_HOME: join(tmp, "state"),
    LUNA_DB: join(tmp, "cfg", "luna", "luna.db"),
    PATH: process.env.PATH,
  };
  servers = [];
});
afterEach(() => {
  for (const s of servers) s.stop(true);
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const deps = (extra: Partial<DoctorDeps> = {}): DoctorDeps => ({ env, ...extra });
const find = async (name: string, extra: Partial<DoctorDeps> = {}) =>
  (await collect(deps(extra))).find((c) => c.name === name);

describe("luna doctor (PY test_doctor)", () => {
  test("reports each area", async () => {
    const names = (await collect(deps())).map((c) => c.name);
    for (const n of [
      "luna",
      "runtime",
      "path",
      "config",
      "state",
      "shell",
      "git",
      "server",
      "key",
      "LSP",
    ]) {
      expect(names).toContain(n);
    }
  });

  test("explains a missing shell", async () => {
    const check = await find("shell", {
      shell: { platform: "win32", env: {}, which: () => null, exists: () => false },
    });
    expect(check?.ok).toBe(false);
    expect(check?.hint).toBe(
      "Для команд на Windows нужен Git for Windows (Git Bash): https://git-scm.com/download/win " +
        "— или укажите путь к bash.exe в LUNA_GIT_BASH_PATH",
    );
  });

  test("an invalid LUNA_GIT_BASH_PATH is explained separately", async () => {
    const check = await find("shell", {
      shell: {
        platform: "win32",
        env: { LUNA_GIT_BASH_PATH: "C:\\nope\\bash.exe" },
        which: () => null,
        exists: () => false,
      },
    });
    expect(check?.hint).toBe(
      "LUNA_GIT_BASH_PATH=C:\\nope\\bash.exe: файл не найден или это не Git Bash",
    );
  });

  test("PATH key is found case-insensitively on win32 only", () => {
    expect(pathOf({ Path: "C:\\x" }, "win32")).toBe("C:\\x");
    expect(pathOf({ Path: "/x" }, "linux")).toBeUndefined();
    expect(pathOf({ PATH: "/y" }, "linux")).toBe("/y");
  });

  test("unreadable server.json is not called corrupt", async () => {
    // каталог вместо файла: чтение даёт EISDIR (не ENOENT и не ошибка разбора)
    mkdirSync(tokenPath(env), { recursive: true });
    const check = await find("server");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("не читается");
    expect(check?.hint).not.toContain("удалите");
  });

  test("exit code follows the checks and the hint is printed", async () => {
    const out: string[] = [];
    // нет ключа и PATH без luna/git — отчёт непустой, код 1
    const code = await runDoctor([], {
      env: { ...env, PATH: "" },
      out: (t) => out.push(t),
      which: () => null,
    });
    expect(code).toBe(1);
    expect(out.join("")).toContain("→ добавьте каталог с luna в PATH");
  });

  test("exit code 0 when everything is fine", async () => {
    const out: string[] = [];
    const code = await runDoctor([], {
      env: { ...env, ANTHROPIC_API_KEY: "sk-secret-value" },
      out: (t) => out.push(t),
      which: (b) => `/usr/bin/${b}`,
      shell: { platform: "linux" },
    });
    expect(code).toBe(0);
    expect(out.join("")).not.toContain("sk-secret-value");
  });

  test("render format", () => {
    expect(render([{ name: "x", ok: false, detail: "плохо", hint: "сделай y" }])).toBe(
      "ОШ  x       плохо\n            → сделай y",
    );
  });

  for (const content of ["{}", "[]", '{"pid": "x"}', "not json", "\xff\xfe\0bad"]) {
    test(`survives a corrupt server.json ${JSON.stringify(content)}`, async () => {
      mkdirSync(join(tmp, "cfg", "luna"), { recursive: true });
      writeFileSync(tokenPath(env), content);
      const check = await find("server");
      expect(check?.ok).toBe(false);
      expect(check?.detail).toContain("повреждён");
    });
  }
});

describe("server check", () => {
  test("no server.json is not running", async () => {
    expect(await find("server")).toEqual({ name: "server", ok: true, detail: "не запущен" });
  });

  test("dead pid is not running and never touches the network", async () => {
    writeTokenFile({ port: 1, token: "t", pid: 99999999 }, env);
    const check = await find("server", {
      isAlive: () => false,
      fetch: () => Promise.reject(new Error("no network")),
    });
    expect(check?.detail).toBe("не запущен");
  });

  test("healthy server over loopback, token sent as bearer", async () => {
    const auth: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        auth.push(req.headers.get("authorization") ?? "");
        return Response.json({ ok: true, version: "9.9.9", protocol: 1 });
      },
    });
    servers.push(server);
    writeTokenFile({ port: server.port as number, token: "tok-1", pid: process.pid }, env);
    const check = await find("server");
    expect(check?.ok).toBe(true);
    expect(check?.detail).toBe(`работает (pid ${process.pid}, версия 9.9.9)`);
    expect(auth).toEqual(["Bearer tok-1"]);
  });

  test("hung server fails within the short timeout", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Promise<Response>(() => {}),
    });
    servers.push(server);
    writeTokenFile({ port: server.port as number, token: "tok-secret", pid: process.pid }, env);
    const started = Date.now();
    const check = await find("server", { healthTimeoutMs: 200 });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("/health не отвечает");
    expect(JSON.stringify(check)).not.toContain("tok-secret");
  });
});

describe("key check", () => {
  test("missing key fails with a hint", async () => {
    const check = await find("key");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("ключ не найден");
    expect(check?.hint).toContain("ANTHROPIC_API_KEY");
  });

  test("key from the environment: presence only", async () => {
    env.ANTHROPIC_API_KEY = "sk-ant-very-secret-1234";
    const check = await find("key");
    expect(check?.ok).toBe(true);
    expect(check?.detail).toContain("переменная ANTHROPIC_API_KEY");
    expect(JSON.stringify(check)).not.toContain("1234");
  });

  test("key from the credentials file", async () => {
    mkdirSync(join(tmp, "cfg", "luna"), { recursive: true });
    writeFileSync(
      join(tmp, "cfg", "luna", "credentials.toml"),
      '[anthropic]\napi_key = "sk-file-secret-5678"\n',
    );
    const check = await find("key");
    expect(check?.ok).toBe(true);
    expect(check?.detail).toContain("файл ключей");
    expect(JSON.stringify(check)).not.toContain("5678");
  });

  test("unknown provider from the environment", async () => {
    env.LUNA_PROVIDER = "nope";
    const check = await find("key");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("Unknown provider 'nope'");
  });
});

describe("luna doctor: LSP", () => {
  const project = () => {
    const dir = join(tmp, "proj");
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  test("язык не определён", async () => {
    const asked: string[] = [];
    const check = await find("LSP", {
      cwd: project(),
      lspFind: (language) => {
        asked.push(language);
        return null;
      },
    });
    expect(check).toEqual({
      name: "LSP",
      ok: true,
      info: true,
      detail: "язык проекта не определён ([agent] language)",
    });
    expect(asked).toEqual([]);
  });

  test("сервер найден", async () => {
    const dir = project();
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    const check = await find("LSP", {
      cwd: dir,
      lspFind: (language) => (language === "typescript" ? ["/opt/bin/tsls", "--stdio"] : null),
    });
    expect(check?.ok).toBe(true);
    expect(check?.detail).toBe("typescript → /opt/bin/tsls");
  });

  test("сервер не найден — что поставить; код выхода не меняется", async () => {
    const dir = project();
    writeFileSync(join(dir, "pyproject.toml"), "");
    const check = await find("LSP", { cwd: dir, lspFind: () => null });
    expect(check?.ok).toBe(false);
    expect(check?.detail).toBe(
      "python — сервер не найден; установите один из: pyright-langserver, " +
        "basedpyright-langserver, pylsp, jedi-language-server",
    );
    const out: string[] = [];
    const code = await runDoctor([], {
      env: { ...env, ANTHROPIC_API_KEY: "k" },
      out: (t) => out.push(t),
      which: (b) => `/usr/bin/${b}`,
      shell: { platform: "linux" },
      cwd: dir,
      lspFind: () => null,
    });
    expect(code).toBe(0);
    expect(out.join("")).toContain("--  LSP     python — сервер не найден");
  });

  test("неизвестный [agent] language — не поддерживается, со списком языков", async () => {
    const dir = project();
    writeFileSync(join(dir, ".luna.toml"), '[agent]\nlanguage = "ruby"\n');
    const asked: string[] = [];
    const check = await find("LSP", {
      cwd: dir,
      lspFind: (language) => {
        asked.push(language);
        return null;
      },
    });
    expect(check).toEqual({
      name: "LSP",
      ok: false,
      info: true,
      detail:
        "язык 'ruby' не поддерживается; поддерживаются: python, typescript, javascript, go, rust",
    });
    expect(asked).toEqual([]);
  });

  test("[agent] language проекта важнее маркеров", async () => {
    const dir = project();
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    writeFileSync(join(dir, ".luna.toml"), '[agent]\nlanguage = "go"\n');
    const check = await find("LSP", {
      cwd: dir,
      lspFind: (language) => (language === "go" ? ["/opt/bin/gopls"] : null),
    });
    expect(check?.detail).toBe("go → /opt/bin/gopls");
  });
});

describe("cli routing", () => {
  test("luna doctor runs through main", async () => {
    const out: string[] = [];
    const code = await main(["doctor"], {
      env: { ...env, ANTHROPIC_API_KEY: "k" },
      out: (t) => out.push(t),
      err: () => {},
      cwd: tmp,
    });
    expect([0, 1]).toContain(code);
    expect(out.join("")).toContain("luna");
    expect(out.join("")).toContain("server");
  });
});
