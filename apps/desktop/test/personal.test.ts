import { describe, expect, test } from "bun:test";
import { personalDirPatch, pinPersonalDir } from "../src/main/personal.ts";

const DIR = "/Users/me/Documents/Luna";
const CONN = { url: "http://127.0.0.1:1", token: "T", version: "1" };

describe("папка «Личного» закрепляется в конфиге", () => {
  test("решение: env и default — записать, config и старый сервер — нет", () => {
    expect(personalDirPatch({ personal_dir_source: "env" }, DIR)).toEqual({ personal_dir: DIR });
    expect(personalDirPatch({ personal_dir_source: "default" }, DIR)).toEqual({
      personal_dir: DIR,
    });
    expect(personalDirPatch({ personal_dir_source: "config" }, DIR)).toBeNull();
    // сервер старее: поля нет — не трогаем
    expect(personalDirPatch({ personal_dir: "/x" }, DIR)).toBeNull();
    expect(personalDirPatch(null, DIR)).toBeNull();
    expect(personalDirPatch("x", DIR)).toBeNull();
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
    const s = server({ personal_dir_source: "default" });
    expect(await pinPersonalDir(CONN, DIR, s.fetchFn)).toBe(true);
    expect(s.calls).toEqual([
      { method: "GET", url: "http://127.0.0.1:1/settings", auth: "Bearer T" },
      {
        method: "PATCH",
        url: "http://127.0.0.1:1/settings",
        body: { personal_dir: DIR },
        auth: "Bearer T",
      },
    ]);
  });

  test("источник config — только чтение", async () => {
    const s = server({ personal_dir_source: "config" });
    expect(await pinPersonalDir(CONN, DIR, s.fetchFn)).toBe(true);
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  test("ошибка сервера или сети — false (повторить при следующем подключении)", async () => {
    expect(await pinPersonalDir(CONN, DIR, server({}, { getOk: false }).fetchFn)).toBe(false);
    expect(
      await pinPersonalDir(
        CONN,
        DIR,
        server({ personal_dir_source: "env" }, { patchOk: false }).fetchFn,
      ),
    ).toBe(false);
    expect(
      await pinPersonalDir(CONN, DIR, async () => {
        throw new Error("ECONNREFUSED");
      }),
    ).toBe(false);
  });
});
