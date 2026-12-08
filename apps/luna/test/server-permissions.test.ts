import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Rules } from "@luna/core";
import { configPath } from "../src/config/config.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve } from "./support/server.ts";

declare global {
  // в тестах тела ответов не типизируются: проверяются конкретные поля
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: тело ответа в тесте
    json(): Promise<any>;
  }
}

let tmp: string;
let env: Env;
let s: Served;

beforeEach(() => {
  ({ tmp, env } = makeEnv("правила-"));
  s = serve(makeApp(env));
});
afterEach(async () => {
  await s.close();
  cleanup(tmp);
});

const get = async () => (await s.fetch("/permissions")).json();
const put = (body: unknown) => s.fetch("/permissions", { method: "PUT", json: body });
const file = () => (existsSync(configPath(env)) ? readFileSync(configPath(env), "utf8") : "");
const writeConfig = (text: string) => {
  mkdirSync(dirname(configPath(env)), { recursive: true });
  writeFileSync(configPath(env), text);
};

describe("GET /permissions", () => {
  test("без конфига — пустые списки", async () => {
    expect(await get()).toEqual({ allow: [], ask: [], deny: [] });
  });

  test("читает [permissions] пользовательского config.toml", async () => {
    writeConfig('[permissions]\nallow = ["execute:git status"]\ndeny = ["fs:.env"]\n');
    expect(await get()).toEqual({ allow: ["execute:git status"], ask: [], deny: ["fs:.env"] });
  });

  test("без токена — 401", async () => {
    const resp = await s.fetch("/permissions", { headers: { authorization: "Bearer wrong" } });
    expect(resp.status).toBe(401);
  });

  test("битый конфиг — 500 config_invalid", async () => {
    writeConfig("[permissions\n");
    const resp = await s.fetch("/permissions");
    expect(resp.status).toBe(500);
    expect((await resp.json()).error).toBe("config_invalid");
  });
});

describe("PUT /permissions", () => {
  test("валидные правила записываются, другие секции сохраняются, ядро их читает", async () => {
    writeConfig('# мой конфиг\n[model]\nprovider = "openai"\n');
    const body = {
      allow: ["execute:git status"],
      ask: ["write:src/**"],
      deny: ["fs:.env", "fs:~/.ssh/**", "execute:rm -rf *"],
    };
    const resp = await put(body);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual(body);
    expect(await get()).toEqual(body);
    const text = file();
    expect(text).toContain("# мой конфиг");
    expect(text).toContain('provider = "openai"');
    // тот же файл, что читает агент (`Rules.load` пользовательского config.toml)
    const rules = Rules.load([configPath(env)]);
    expect(rules.deny).toEqual(body.deny);
    expect(rules.match("read_file", { path: ".env" })).toBe("deny");
  });

  test("пустые списки убирают правила", async () => {
    await put({ allow: [], ask: [], deny: ["fs:.env"] });
    const resp = await put({ allow: [], ask: [], deny: [] });
    expect(resp.status).toBe(200);
    expect(await get()).toEqual({ allow: [], ask: [], deny: [] });
    expect(Rules.load([configPath(env)]).deny).toEqual([]);
  });

  test("повторы схлопываются, пробелы по краям срезаются", async () => {
    const resp = await put({ allow: [], ask: [], deny: [" fs:.env ", "fs:.env"] });
    expect(resp.status).toBe(200);
    expect((await resp.json()).deny).toEqual(["fs:.env"]);
  });

  test.each([
    ["без двоеточия", { allow: [], ask: [], deny: ["rm -rf"] }, "tool:pattern"],
    ["пустое имя инструмента", { allow: [], ask: [], deny: [":*.env"] }, "tool:pattern"],
    ["пустое правило", { allow: [], ask: [" "], deny: [] }, "tool:pattern"],
    ["перевод строки", { allow: [], ask: [], deny: ["fs:a\nb"] }, "control"],
    [
      "разрешает всё (ядро отказывает)",
      { allow: ["write_file:*"], ask: [], deny: [] },
      "every path",
    ],
    ["запуск любой команды", { allow: ["execute:bash *"], ask: [], deny: [] }, "any command"],
  ])("%s — 400 invalid_setting, файл не тронут", async (_name, body, detail) => {
    writeConfig('[permissions]\ndeny = ["fs:.env"]\n');
    const before = file();
    const resp = await put(body);
    expect(resp.status).toBe(400);
    const answer = await resp.json();
    expect(answer.error).toBe("invalid_setting");
    expect(answer.detail).toContain(detail);
    expect(file()).toBe(before);
  });

  test.each([
    ["не объект", []],
    ["нет списка", { allow: [], ask: [] }],
    ["не строки", { allow: [1], ask: [], deny: [] }],
    ["лишнее поле", { allow: [], ask: [], deny: [], extra: [] }],
  ])("кривое тело (%s) — 400, файл не тронут", async (_name, body) => {
    const resp = await put(body);
    expect(resp.status).toBe(400);
    expect(file()).toBe("");
  });

  test("публикует settings_changed в /stream", async () => {
    const resp = await s.fetch("/stream");
    if (resp.body === null) throw new Error("нет тела потока");
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let seen = "";
    const readUntil = async (needle: string) => {
      while (!seen.includes(needle)) {
        const { done, value } = await reader.read();
        if (done) break;
        seen += dec.decode(value);
      }
    };
    await readUntil("snapshot");
    expect((await put({ allow: [], ask: [], deny: ["fs:.env"] })).status).toBe(200);
    await readUntil("settings_changed");
    await reader.cancel();
    expect(seen).toContain("settings_changed");
  });

  test("файл не в домашнем каталоге настоящего пользователя", () => {
    expect(configPath(env).startsWith(join(tmp, "home"))).toBe(true);
  });
});
