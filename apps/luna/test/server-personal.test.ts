// apps/luna/test/server-personal.test.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { FakeProvider, toAbsPath, userStateDir } from "@luna/core";
import { materialsName, personalDir, safeSegment } from "../src/server/personal.ts";
import { absolute, makeTrustCheck } from "../src/server/trust.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  type Served,
  serve,
  settle,
} from "./support/server.ts";

const DAY = new Date(2026, 11, 8, 10, 0).getTime() / 1000;

describe("materialsName", () => {
  test.each([
    ["Отчёт по продажам Q3", "2026-12-08 Отчёт по продажам Q3"],
    ['Счёт: 4471 / "срочно"?', "2026-12-08 Счёт_ 4471 _ _срочно__"],
    ["план.  ", "2026-12-08 план"],
    ["CON", "2026-12-08 CON"],
    ["", "2026-12-08 беседа"],
  ])("%s", (title, expected) => {
    expect(materialsName(DAY, title)).toBe(expected);
  });

  test("длинное название режется по границе слова до 60 символов", () => {
    expect(materialsName(DAY, "a".repeat(200)).length).toBe(11 + 60);
    const words = "слово ".repeat(30);
    const name = materialsName(DAY, words);
    expect(name.length).toBeLessThanOrEqual(11 + 60);
    expect(name.endsWith("слово")).toBe(true);
  });
});

test("safeSegment: зарезервированные имена Windows без учёта регистра и с расширением", () => {
  expect(safeSegment("CON")).toBe("CON_");
  expect(safeSegment("com1.txt")).toBe("com1.txt_");
  expect(safeSegment("Lpt9")).toBe("Lpt9_");
  expect(safeSegment("nul.tar.gz")).toBe("nul.tar.gz_");
  expect(safeSegment("console")).toBe("console");
  expect(safeSegment("a\u0001b")).toBe("a_b");
});

let tmp: string;
let env: Env;
let docs: string;
let served: Served | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("личное-"));
  docs = join(tmp, "Документы", "Luna");
  env.LUNA_PERSONAL_DIR = docs;
});
afterEach(async () => {
  await served?.close();
  served = null;
  cleanup(tmp);
});

const start = (opts: MakeAppOptions = {}) => {
  const app = makeApp(env, { ...opts, trustCheck: makeTrustCheck(env) });
  served = serve(app);
  return { app, s: served };
};

type Row = { workdir: string; name: string; kind: string };
const projects = async (s: Served) =>
  ((await (await s.fetch("/projects")).json()) as { projects: Row[] }).projects;
const create = async (s: Served, body: Record<string, unknown> = {}) =>
  (await (
    await s.fetch("/sessions", { method: "POST", json: { personal: true, ...body } })
  ).json()) as {
    id: string;
    workdir: string;
  };

type Listed = { id: string; materials?: string | null; materials_exists?: boolean };
const listed = async (s: Served, id: string): Promise<Listed | undefined> =>
  ((await (await s.fetch("/sessions?all=1")).json()) as { sessions: Listed[] }).sessions.find(
    (x) => x.id === id,
  );

/** Ход: сообщение через `/messages`, дождаться конца. */
async function say(app: ReturnType<typeof start>["app"], s: Served, id: string, text: string) {
  const resp = await s.fetch(`/sessions/${id}/messages`, {
    method: "POST",
    json: { workdir: app.state.log.info(id)?.workdir, content: text },
  });
  expect(resp.status).toBe(200);
  await resp.text();
  await settle(app);
}

describe("personalDir", () => {
  test("конфиг главнее окружения, окружение главнее значения по умолчанию", () => {
    const e: Env = { ...env, LUNA_PERSONAL_DIR: join(tmp, "из-окружения") };
    expect(personalDir(e)).toBe(join(tmp, "из-окружения"));
    mkdirSync(join(env.XDG_CONFIG_HOME as string, "luna"), { recursive: true });
    writeFileSync(
      join(env.XDG_CONFIG_HOME as string, "luna", "config.toml"),
      // путь Windows с `\` — строка TOML с экранированием (как у JSON)
      `[personal]\ndir = ${JSON.stringify(join(tmp, "из-конфига"))}\n`,
    );
    expect(personalDir(e)).toBe(join(tmp, "из-конфига"));
    const none: Env = { ...env, LUNA_PERSONAL_DIR: undefined };
    rmSync(join(env.XDG_CONFIG_HOME as string, "luna", "config.toml"));
    expect(personalDir(none)).toBe(join(userStateDir(env), "personal"));
  });
});

describe("«Личное»", () => {
  test("сервер запрещает HOME, USERPROFILE и корень даже без проверки пути клиентом", async () => {
    env.USERPROFILE = join(tmp, "профиль");
    const { app, s } = start();
    for (const dir of [String(env.HOME), env.USERPROFILE, parse(tmp).root]) {
      env.LUNA_PERSONAL_DIR = dir;
      const response = await s.fetch("/sessions", { method: "POST", json: { personal: true } });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "personal_dir_unsafe" });
      expect(app.state.trustCheck?.(dir)).toBe(false);
    }
    expect(existsSync(env.USERPROFILE)).toBe(false);
    expect(app.state.log.list()).toEqual([]);
  });

  test("проверка пути до mkdir и доверия: перемещение родителя не меняет подтверждённый путь", async () => {
    const shown = toAbsPath(docs);
    const { app, s } = start();
    const other = join(tmp, "другая");
    mkdirSync(other);
    symlinkSync(other, join(tmp, "Документы"), "junction");
    const request = (expected: unknown) =>
      s.fetch("/sessions", {
        method: "POST",
        json: { personal: true, expected_personal_dir: expected },
      });
    for (const invalid of [false, null, "", "relative", `${shown}\0`])
      expect((await request(invalid)).status).toBe(400);
    const response = await request(shown);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "personal_dir_changed" });
    expect(existsSync(docs)).toBe(false);
    expect(app.state.trustCheck?.(docs)).toBe(false);
    expect(app.state.log.list()).toEqual([]);
    const current = toAbsPath(docs);
    expect((await request(current)).status).toBe(200);
    expect(app.state.trustCheck?.(current)).toBe(true);
  });

  test("на новом профиле все чаты в одной служебной папке без Documents/Luna", async () => {
    delete env.LUNA_PERSONAL_DIR;
    const { app, s } = start();
    const root = join(userStateDir(env), "personal");
    expect(await projects(s)).toEqual([]);
    expect(existsSync(root)).toBe(false);
    for (const question of ["Привет", "Как дела?"]) {
      const made = await create(s);
      expect(made.workdir).toBe(toAbsPath(root));
      await say(app, s, made.id, question);
    }
    expect((await projects(s)).map((p) => p.kind)).toEqual(["personal"]);
    expect(readdirSync(root)).toEqual([]);
    expect(existsSync(join(env.HOME as string, "Documents", "Luna"))).toBe(false);
  });

  test("старый чат после перезапуска: /projects восстанавливает закреплённый корень и сохраняет историю", async () => {
    docs = join(env.HOME as string, "Documents", "Luna");
    delete env.LUNA_PERSONAL_DIR;
    const first = start();
    expect(
      (
        await first.s.fetch("/settings", {
          method: "PATCH",
          json: { personal_dir: docs },
        })
      ).status,
    ).toBe(200);
    const { id, workdir } = await create(first.s);
    await say(first.app, first.s, id, "до удаления");
    const before = await listed(first.s, id);
    expect(before?.materials).toBeTruthy();
    await first.s.close();
    rmSync(docs, { recursive: true });

    const { app, s } = start();
    expect(await projects(s)).toMatchObject([{ kind: "personal", workdir, exists: true }]);
    expect(readdirSync(docs)).toEqual([]);
    expect(await listed(s, id)).toEqual(before);
    await say(app, s, id, "после удаления");
    expect(app.state.log.records(id).filter((r) => r.type === "user")).toHaveLength(2);
    expect((await create(s)).workdir).toBe(workdir);
    expect(await projects(s)).toHaveLength(1);
  });

  test("старый путь без закрепления сохраняется и при продолжении напрямую без /projects", async () => {
    docs = join(env.HOME as string, "Documents", "Luna");
    env.LUNA_PERSONAL_DIR = docs;
    const { app, s } = start();
    const { id, workdir } = await create(s);
    await say(app, s, id, "до");
    delete env.LUNA_PERSONAL_DIR;
    rmSync(docs, { recursive: true });
    await say(app, s, id, "после");
    expect(existsSync(docs)).toBe(true);
    expect((await create(s)).workdir).toBe(workdir);
    expect((await projects(s)).map((p) => p.kind)).toEqual(["personal"]);
  });

  test("не восстанавливает снятое доверие, чужой проект или ещё не использованную папку", async () => {
    const { s } = start();
    const other = join(tmp, "чужой");
    mkdirSync(other);
    await s.fetch("/projects", { method: "POST", json: { workdir: other, trust: true } });
    rmSync(other, { recursive: true });
    expect(await projects(s)).toMatchObject([{ kind: "project", exists: false }]);
    expect(existsSync(docs)).toBe(false);
    const { workdir } = await create(s);
    await s.fetch(`/projects?workdir=${encodeURIComponent(workdir)}`, { method: "DELETE" });
    rmSync(docs, { recursive: true });
    expect(await projects(s)).toMatchObject([{ kind: "project", exists: false }]);
    expect(existsSync(docs)).toBe(false);
    expect(existsSync(other)).toBe(false);
  });

  test("путь Документов ОС используется только при наличии прежнего доверия", async () => {
    env.LUNA_LEGACY_PERSONAL_DIR = docs;
    delete env.LUNA_PERSONAL_DIR;
    mkdirSync(docs, { recursive: true });
    const { s } = start();
    expect(personalDir(env)).toBe(join(userStateDir(env), "personal"));
    env.LUNA_PERSONAL_DIR = docs;
    const { workdir } = await create(s);
    delete env.LUNA_PERSONAL_DIR;
    rmSync(docs, { recursive: true });
    expect(await projects(s)).toMatchObject([{ kind: "personal", workdir, exists: true }]);
    expect((await create(s)).workdir).toBe(workdir);
  });

  test("произвольный путь из конфига не восстанавливается при чтении проектов", async () => {
    const { s } = start();
    const other = join(tmp, "внешняя папка");
    expect(
      (
        await s.fetch("/settings", {
          method: "PATCH",
          json: { personal_dir: other },
        })
      ).status,
    ).toBe(200);
    const { workdir } = await create(s);
    rmSync(other, { recursive: true });
    expect(await projects(s)).toMatchObject([{ kind: "personal", workdir, exists: false }]);
    expect(existsSync(other)).toBe(false);
  });

  test("обновление списка только при создании или восстановлении корня", async () => {
    const { app, s } = start();
    const events: string[] = [];
    app.state.status.subscribe((e) => events.push(e.event));
    const { workdir } = await create(s);
    await create(s);
    expect(events).toEqual(["projects_changed"]);
    rmSync(docs, { recursive: true });
    expect((await create(s)).workdir).toBe(workdir);
    expect(events).toEqual(["projects_changed", "projects_changed"]);
    expect(readdirSync(docs)).toEqual([]);
  });

  test("подмена корня симлинком не выдаёт доверие чужой папке", async () => {
    const { s } = start();
    const { workdir } = await create(s);
    rmSync(docs, { recursive: true });
    const other = join(tmp, "чужой");
    mkdirSync(other);
    symlinkSync(other, docs, "junction");
    expect(await projects(s)).toMatchObject([{ kind: "personal", workdir, exists: false }]);
    expect((await s.fetch("/sessions", { method: "POST", json: { personal: true } })).status).toBe(
      500,
    );
    expect((await s.fetch(`/sessions?workdir=${encodeURIComponent(other)}`)).status).toBe(403);
  });

  test("сессия создаётся в каталоге «Личного», он доверен и есть в /projects первым", async () => {
    const { s } = start();
    const other = join(tmp, "проект");
    mkdirSync(other);
    await s.fetch("/projects", { method: "POST", json: { workdir: other, trust: true } });
    // до первой личной беседы «Личного» в списке нет (выбор: строка появляется вместе с папкой)
    expect((await projects(s)).map((p) => p.kind)).toEqual(["project"]);
    expect(existsSync(docs)).toBe(false);

    // `workdir` из тела игнорируется
    const made = await create(s, { workdir: other });
    expect(made.workdir).toBe(toAbsPath(docs));
    expect(existsSync(docs)).toBe(true);
    const list = await projects(s);
    expect(list.map((p) => p.kind)).toEqual(["personal", "project"]);
    expect(list[0]).toMatchObject({ name: "Личное", workdir: toAbsPath(docs) });
    expect((await s.fetch(`/sessions?workdir=${encodeURIComponent(made.workdir)}`)).status).toBe(
      200,
    );
  });

  test("простой вопрос-ответ не создаёт папку материалов", async () => {
    const prompts: string[] = [];
    const { app, s } = start({ providers: new Map() });
    const { id } = await create(s);
    await say(app, s, id, "Сколько будет 2+2?");
    const row = await listed(s, id);
    expect(row?.materials).toBeTruthy();
    expect(row?.materials_exists).toBe(false);
    expect(readdirSync(docs)).toEqual([]);
    prompts.length = 0;
  });

  test("в промпт хода попадает строка про папку материалов, только в «Личном»", async () => {
    const providers = new Map<string, FakeProvider>();
    const { app, s } = start({ providers });
    const { id } = await create(s);
    await say(app, s, id, "Привет");
    const materials = (await listed(s, id))?.materials as string;
    const system = JSON.stringify(providers.get(id)?.requests[0]?.system ?? "");
    // `system` — JSON-строка: и кавычки, и `\` пути Windows в ней экранированы
    const line = `Save any files you create for the user into "${materials}" (create the folder when you write the first file). Do not create it otherwise.`;
    expect(system).toContain(JSON.stringify(line).slice(1, -1));
    // обычный проект такой строки не получает
    const other = join(tmp, "проект");
    mkdirSync(other);
    await s.fetch("/projects", { method: "POST", json: { workdir: other, trust: true } });
    const plain = (await (
      await s.fetch("/sessions", { method: "POST", json: { workdir: other } })
    ).json()) as { id: string };
    await say(app, s, plain.id, "Привет");
    expect(JSON.stringify(providers.get(plain.id)?.requests[0]?.system ?? "")).not.toContain(
      "Save any files you create",
    );
  });

  test("агент пишет файл → папка materials появилась, materials_exists = true", async () => {
    const scripts: NonNullable<MakeAppOptions["scripts"]> = {};
    const { app, s } = start({ scripts });
    const { id } = await create(s, { access: "auto" });
    const info = app.state.log.info(id);
    const title = "Сделай таблицу";
    // имя папки известно заранее: оно считается от даты создания и названия
    const folder = join(toAbsPath(docs), materialsName(info?.created ?? 0, title));
    scripts[id] = [
      FakeProvider.call(
        "write_file",
        { file_path: join(folder, "таблица.txt"), content: "x" },
        "w1",
      ),
      FakeProvider.text("готово"),
    ];
    await say(app, s, id, title);
    const row = await listed(s, id);
    expect(row?.materials).toBe(folder);
    expect(row?.materials_exists).toBe(true);
    expect(existsSync(join(folder, "таблица.txt"))).toBe(true);
  });

  test("DELETE ?files=keep и по умолчанию оставляют папку, ?files=delete удаляет", async () => {
    const { app, s } = start();
    const make = async (text: string) => {
      const { id } = await create(s);
      await say(app, s, id, text);
      const folder = (await listed(s, id))?.materials as string;
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "a.txt"), "x");
      return { id, folder };
    };
    const a = await make("первая");
    const b = await make("вторая");
    const c = await make("третья");
    expect(await (await s.fetch(`/sessions/${a.id}`, { method: "DELETE" })).json()).toMatchObject({
      deleted: true,
      files_deleted: false,
    });
    expect(existsSync(a.folder)).toBe(true);
    await s.fetch(`/sessions/${b.id}?files=keep`, { method: "DELETE" });
    expect(existsSync(b.folder)).toBe(true);
    const resp = await s.fetch(`/sessions/${c.id}?files=delete`, { method: "DELETE" });
    expect(await resp.json()).toMatchObject({ deleted: true, files_deleted: true });
    expect(existsSync(c.folder)).toBe(false);
    expect(existsSync(docs)).toBe(true);
    expect(app.state.log.info(c.id)).toBeNull();
    expect((await s.fetch(`/sessions/x?files=bogus`, { method: "DELETE" })).status).toBe(400);
  });

  test("путь вне personalDir не удаляется: папка-симлинк на внешний каталог", async () => {
    const { app, s } = start();
    const { id } = await create(s);
    await say(app, s, id, "ссылка");
    const folder = (await listed(s, id))?.materials as string;
    const outside = join(tmp, "снаружи");
    mkdirSync(outside);
    writeFileSync(join(outside, "важное.txt"), "не трогать");
    symlinkSync(outside, folder);
    const resp = await s.fetch(`/sessions/${id}?files=delete`, { method: "DELETE" });
    expect(await resp.json()).toMatchObject({ deleted: true, files_deleted: false });
    expect(existsSync(join(outside, "важное.txt"))).toBe(true);
    expect(app.state.log.info(id)).toBeNull();
  });

  test("в «Личном» удаление беседы без папки материалов просто удаляет", async () => {
    const { app, s } = start();
    const { id } = await create(s);
    const resp = await s.fetch(`/sessions/${id}?files=delete`, { method: "DELETE" });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ deleted: true });
    expect(app.state.log.info(id)).toBeNull();
  });

  test("две беседы с одним названием в один день — разные папки", async () => {
    const { app, s } = start();
    const a = await create(s);
    const b = await create(s);
    await say(app, s, a.id, "Отчёт");
    await say(app, s, b.id, "Отчёт");
    const fa = (await listed(s, a.id))?.materials;
    const fb = (await listed(s, b.id))?.materials;
    expect(fa).toBeTruthy();
    expect(fb).toBeTruthy();
    expect(fa).not.toBe(fb);
  });

  test("«План» и «план» в один день — разные папки и без учёта регистра", async () => {
    const { app, s } = start();
    const a = await create(s);
    const b = await create(s);
    await say(app, s, a.id, "План");
    await say(app, s, b.id, "план");
    const fa = (await listed(s, a.id))?.materials as string;
    const fb = (await listed(s, b.id))?.materials as string;
    expect(fa).toBeTruthy();
    expect(fb).toBeTruthy();
    expect(fa.toLowerCase()).not.toBe(fb.toLowerCase());
  });
});

describe("/projects: правки по итогам ревью", () => {
  test("абсолютный путь проверяется строже Node isAbsolute: \\foo — не абсолютный", async () => {
    expect(absolute("\\foo")).toBe(false);
    expect(absolute("relative")).toBe(false);
    const { s } = start();
    const resp = await s.fetch("/projects", {
      method: "POST",
      json: { workdir: "\\foo", trust: true },
    });
    expect(resp.status).toBe(400);
    expect((await s.fetch("/projects?workdir=%5Cfoo", { method: "DELETE" })).status).toBe(400);
  });

  test("петля симлинков в пути одной строки не роняет весь список", async () => {
    const { s } = start();
    const good = join(tmp, "хороший");
    const bad = join(tmp, "плохой");
    mkdirSync(good);
    mkdirSync(bad);
    for (const dir of [good, bad]) {
      await s.fetch("/projects", { method: "POST", json: { workdir: dir, trust: true } });
    }
    const realBad = toAbsPath(bad);
    rmSync(bad, { recursive: true });
    symlinkSync(`${bad}-b`, bad);
    symlinkSync(bad, `${bad}-b`);
    const resp = await s.fetch("/projects");
    expect(resp.status).toBe(200);
    const list = ((await resp.json()) as { projects: Row[] }).projects;
    expect(list.map((p) => p.workdir).sort()).toEqual([realBad, toAbsPath(good)].sort());
  });
});
