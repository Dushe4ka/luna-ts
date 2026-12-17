import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { personalDirPatch, personalEnv, pinPersonalDir } from "../src/main/personal.ts";

const DIR = "/Users/me/Documents/Luna";
const CONN = { url: "http://127.0.0.1:1", token: "T", version: "1" };

describe("папка «Личного» закрепляется в конфиге", () => {
  test("решение: env и default — записать, config и старый сервер — нет", () => {
    expect(personalDirPatch({ personal_dir_source: "env", personal_dir: DIR })).toEqual({
      personal_dir: DIR,
    });
    expect(personalDirPatch({ personal_dir_source: "default", personal_dir: DIR })).toEqual({
      personal_dir: DIR,
    });
    expect(personalDirPatch({ personal_dir_source: "config", personal_dir: DIR })).toBeNull();
    expect(personalDirPatch({ personal_dir_source: "default" })).toBeNull();
    expect(personalDirPatch({ personal_dir_source: "env", personal_dir: " " })).toBeNull();
    // сервер старее: поля нет — не трогаем
    expect(personalDirPatch({ personal_dir: "/x" })).toBeNull();
    expect(personalDirPatch(null)).toBeNull();
    expect(personalDirPatch("x")).toBeNull();
  });

  /** Поддельный сервер: ответ GET и запись запросов. */
  function server(settings: unknown, opts: { getOk?: boolean; patchOk?: boolean } = {}) {
    const calls: { method: string; url: string; body?: unknown; auth?: string }[] = [];
    const fetchFn = async (url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      const headers = init.headers as Record<string, string>;
      calls.push({
        method,
        url,
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
        ...(headers.Authorization ? { auth: headers.Authorization } : {}),
      });
      const ok = method === "GET" ? opts.getOk !== false : opts.patchOk !== false;
      return Response.json(settings, { status: ok ? 200 : 500 });
    };
    return { calls, fetchFn };
  }

  test("источник default — PATCH /settings с папкой, с токеном", async () => {
    const workspace = "/Users/me/.local/state/luna/personal";
    const s = server({ personal_dir_source: "default", personal_dir: workspace });
    expect(await pinPersonalDir(CONN, s.fetchFn)).toBe(true);
    expect(s.calls).toEqual([
      { method: "GET", url: "http://127.0.0.1:1/settings", auth: "Bearer T" },
      {
        method: "PATCH",
        url: "http://127.0.0.1:1/settings",
        body: { personal_dir: workspace },
        auth: "Bearer T",
      },
    ]);
  });

  test("источник config — только чтение", async () => {
    const s = server({ personal_dir_source: "config", personal_dir: DIR });
    expect(await pinPersonalDir(CONN, s.fetchFn)).toBe(true);
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  test("ошибка сервера или сети — false (повторить при следующем подключении)", async () => {
    expect(await pinPersonalDir(CONN, server({}, { getOk: false }).fetchFn)).toBe(false);
    expect(
      await pinPersonalDir(
        CONN,
        server({ personal_dir_source: "env", personal_dir: DIR }, { patchOk: false }).fetchFn,
      ),
    ).toBe(false);
    expect(
      await pinPersonalDir(CONN, async () => {
        throw new Error("ECONNREFUSED");
      }),
    ).toBe(false);
  });
});

describe("запуск без системной папки документов", () => {
  test("явная папка исключает запрос к ОС", () => {
    let calls = 0;
    const env = { LUNA_PERSONAL_DIR: DIR };
    expect(
      personalEnv(env, () => {
        calls++;
        return "ignored";
      }),
    ).toEqual(env);
    expect(calls).toBe(0);
  });

  test("недоступная папка не мешает открыть окно", () => {
    const env = { USERPROFILE: "home" };
    expect(
      personalEnv(env, () => {
        throw new Error("documents unavailable");
      }),
    ).toEqual(env);
    expect(personalEnv(env, () => "")).toEqual(env);
  });

  test("перенаправленная папка нужна для обнаружения старых чатов", () => {
    expect(personalEnv({}, () => "Documents")).toEqual({
      LUNA_LEGACY_PERSONAL_DIR: join("Documents", "Luna"),
    });
  });
});
