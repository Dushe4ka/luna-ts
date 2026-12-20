// apps/luna/test/config-desktop.test.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  configPath,
  defaultConcurrency,
  loadConfig,
  setConfigValues,
  setProjectAccess,
  writeConfigTable,
} from "../src/config/config.ts";
import { isLocalUrl } from "../src/config/url.ts";
import { cleanup, type Env, makeEnv } from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
beforeEach(() => {
  ({ tmp, env } = makeEnv("конфиг-"));
  wd = join(tmp, "проект");
  mkdirSync(wd);
});
afterEach(() => cleanup(tmp));

const user = (text: string) => {
  mkdirSync(join(configPath(env), ".."), { recursive: true });
  writeFileSync(configPath(env), text);
};
const load = (cli: Record<string, unknown> = {}, extraEnv: Env = {}) =>
  loadConfig({ cli: { workdir: wd, ...cli }, env: { ...env, ...extraEnv }, cwd: wd });

describe("access", () => {
  test("по умолчанию ask; yolo = auto; access главнее yolo", () => {
    expect(load().access).toBe("ask");
    user("[agent]\nyolo = true\n");
    expect(load().access).toBe("auto");
    user('[agent]\nyolo = true\naccess = "edits"\n');
    expect(load().access).toBe("edits");
  });

  test("проектный .luna.toml не поднимает до full", () => {
    writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "full"\n');
    const cfg = load();
    expect(cfg.access).toBe("ask");
    expect(cfg.warnings.join("\n")).toContain("access = 'full' ignored");
  });

  test("проектный .luna.toml может выбрать edits", () => {
    writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "edits"\n');
    expect(load().access).toBe("edits");
  });

  test("full для папки — только из пользовательского конфига", () => {
    setProjectAccess(wd, "full", env);
    expect(load().access).toBe("full");
    setProjectAccess(wd, null, env);
    expect(load().access).toBe("ask");
  });

  test("LUNA_ACCESS и CLI", () => {
    expect(load({}, { LUNA_ACCESS: "auto" }).access).toBe("auto");
    expect(load({ access: "full" }).access).toBe("full");
  });

  test("неверный уровень — понятная ошибка", () => {
    user('[agent]\naccess = "всё"\n');
    expect(() => load()).toThrow("[agent] access must be one of");
  });
});

describe("offline, max_concurrent, personal, vision", () => {
  test("значения по умолчанию", () => {
    const cfg = load();
    expect(cfg.offline).toBe(false);
    expect(cfg.maxConcurrent).toBeNull();
    expect(cfg.personalDir).toBeNull();
  });

  test("defaultConcurrency: 2 для своего сервера, 4 для облака", () => {
    user(
      '[model]\nprovider = "work"\n[provider.custom.work]\nbase_url = "http://10.0.0.12:8000/v1"\n',
    );
    expect(defaultConcurrency(load())).toBe(2);
    user('[model]\nprovider = "anthropic"\n');
    expect(defaultConcurrency(load())).toBe(4);
    user('[model]\nprovider = "anthropic"\nmax_concurrent = 1\n');
    expect(defaultConcurrency(load())).toBe(1);
  });

  test("max_concurrent < 1 — ошибка", () => {
    user("[model]\nmax_concurrent = 0\n");
    expect(() => load()).toThrow("[model] max_concurrent must be an integer >= 1");
  });

  test("vision у своего сервера", () => {
    user('[provider.custom.work]\nbase_url = "http://x/v1"\nvision = true\n');
    expect(load().customProviders.work?.vision).toBe(true);
  });

  test("setConfigValues принимает новые ключи", () => {
    setConfigValues(
      { "network.offline": "true", "model.max_concurrent": "2", "agent.access": "edits" },
      env,
    );
    const cfg = load();
    expect([cfg.offline, cfg.maxConcurrent, cfg.access]).toEqual([true, 2, "edits"]);
  });

  test("writeConfigTable пишет и удаляет вложенную таблицу, сохраняя комментарии", () => {
    user('# мой конфиг\n[model]\nprovider = "anthropic"\n');
    writeConfigTable(
      ["provider", "custom", "work"],
      { base_url: "http://10.0.0.12:8000/v1", default_model: "qwen3" },
      env,
    );
    expect(load().customProviders.work?.baseUrl).toBe("http://10.0.0.12:8000/v1");
    expect(readFileSync(configPath(env), "utf8")).toContain("# мой конфиг");
    writeConfigTable(["provider", "custom", "work"], null, env);
    expect(load().customProviders.work).toBeUndefined();
  });
});

describe("isLocalUrl", () => {
  test.each([
    ["http://localhost:8000/v1", true],
    ["http://127.0.0.1/v1", true],
    ["http://[::1]:8000", true],
    ["http://10.0.0.12:8000/v1", true],
    ["http://172.20.1.1/v1", true],
    ["http://172.32.0.1/v1", false],
    ["http://192.168.1.5/v1", true],
    ["http://llm.local/v1", true],
    ["https://api.openai.com/v1", false],
    ["не адрес", false],
  ])("%s → %p", (url, local) => {
    expect(isLocalUrl(url)).toBe(local);
  });
});

describe("max_concurrent в проекте", () => {
  test("общий предел не закрепляется за проектом при смене настроек", () => {
    user("[model]\nmax_concurrent = 2\n");
    expect(load().projectMaxConcurrent).toBeNull();
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 2\n");
    expect(load().projectMaxConcurrent).toBe(2);
    user("[model]\nmax_concurrent = 1\n");
    expect(load().maxConcurrent).toBe(1);
    expect(load().projectMaxConcurrent).toBe(2);
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 0\n");
    expect(load().projectMaxConcurrent).toBeNull();
  });

  test("проект может понизить предел", () => {
    user('[model]\nprovider = "anthropic"\nmax_concurrent = 3\n');
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
    expect(load().maxConcurrent).toBe(1);
  });

  test("проект не поднимает предел выше пользовательского — предупреждение", () => {
    user('[model]\nprovider = "anthropic"\nmax_concurrent = 2\n');
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 9\n");
    const cfg = load();
    expect(cfg.maxConcurrent).toBe(2);
    expect(cfg.warnings.join("\n")).toContain(".luna.toml: [model] max_concurrent = 9 ignored");
  });

  test("пользователь не задал — потолок это значение по умолчанию", () => {
    user('[model]\nprovider = "ollama"\n');
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 3\n");
    const cfg = load();
    expect(cfg.maxConcurrent).toBeNull();
    expect(defaultConcurrency(cfg)).toBe(2);
    expect(cfg.warnings.join("\n")).toContain("max_concurrent = 3 ignored");
    writeFileSync(join(wd, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
    expect(load().maxConcurrent).toBe(1);
  });
});
