import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { toAbsPath, userConfigDir } from "@luna/core";
import { shutdown } from "../src/server/app.ts";
import { startSourceAuth, tokenPath } from "../src/server/auth.ts";
import { consumeCheckedSource, consumeSource } from "../src/server/plugin-source.ts";
import { runServe } from "../src/server/run.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let tmp: string, app: ReturnType<typeof makeApp>, id: string, folder: string, secret: string;
let trusted: boolean, stop: () => void, built: string[];

beforeEach(() => {
  const x = makeEnv();
  tmp = x.tmp;
  trusted = true;
  built = [];
  app = makeApp(x.env, { built, trustCheck: () => trusted });
  id = app.state.log.create(toAbsPath(tmp));
  folder = join(tmp, "Съёмный диск", "Мой пакет");
  mkdirSync(folder, { recursive: true });
  stop = startSourceAuth(app.state, 1234);
  secret = JSON.parse(readFileSync(join(userConfigDir(x.env), "server-source.key"), "utf8")).secret;
});

afterEach(async () => {
  setSystemTime();
  stop?.();
  await shutdown(app);
  cleanup(tmp);
});

function post(body: unknown, proof = secret, session = id, bearer = "t") {
  return app.request(`/sessions/${session}/plugins/local-source`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      ...(proof ? { "x-luna-source-secret": proof } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function issue(path = folder, kind = "folder") {
  const response = await post({ path, kind });
  expect(response.status).toBe(200);
  const value = (await response.json()) as { ticket: string };
  expect(value).toEqual({ ticket: expect.any(String) });
  return value.ticket;
}

test("одного bearer или секрета недостаточно, доверие проверяется до диска", async () => {
  const body = { path: join(tmp, "нет файла.zip"), kind: "zip" };
  expect((await post(body, secret, id, "wrong")).status).toBe(401);
  expect((await post(body, "")).status).toBe(403);
  expect((await post(body, "0".repeat(64))).status).toBe(403);
  expect((await post(body, secret, "missing")).status).toBe(404);
  trusted = false;
  const denied = await post(body);
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain(tmp);
});

test("билет привязан к сессии, погашается один раз, выбор не устанавливает пакет", async () => {
  const ticket = await issue();
  expect(consumeSource(app.state.log.create(toAbsPath(tmp)), ticket)).toBeUndefined();
  expect(consumeSource(id, ticket)).toEqual({ kind: "folder", path: toAbsPath(folder) });
  expect(consumeSource(id, ticket)).toBeUndefined();
  expect(built).toEqual([]);
  const installationCount = Number(
    existsSync(join(userConfigDir(app.state.env), "plugins", "index.json")),
  );
  expect(installationCount).toBe(0);
});

test("истечение, отзыв доверия и смена секрета сервера закрывают доступ", async () => {
  const old = await issue();
  setSystemTime(Date.now() + 11 * 60_000);
  expect(consumeSource(id, old)).toBeUndefined();
  const revoked = await issue();
  trusted = false;
  expect(consumeSource(id, revoked)).toBeUndefined();
  trusted = true;
  expect(consumeSource(id, revoked)).toBeUndefined();
  const previous = await issue();
  stop();
  stop = startSourceAuth(app.state, 1234);
  expect((await post({ kind: "folder", path: folder })).status).toBe(403);
  expect(consumeSource(id, previous)).toBeUndefined();
});

test("ZIP, индекс и MCP сохраняют тип, исчезновение и замена гасят билет", async () => {
  for (const [kind, name] of [
    ["zip", "Архив.ZIP"],
    ["catalog", "catalog.json"],
    ["mcp", ".mcp.json"],
  ] as const) {
    const path = join(folder, name);
    writeFileSync(path, "{}");
    expect(consumeSource(id, await issue(path, kind))).toEqual({ kind, path: toAbsPath(path) });
    const replaced = await issue(path, kind);
    renameSync(path, `${path}.old`);
    writeFileSync(path, "{}");
    expect(consumeSource(id, replaced)).toBeUndefined();
    const removed = await issue(path, kind);
    rmSync(path);
    expect(consumeSource(id, removed)).toBeUndefined();
  }
  const ticket = await issue();
  renameSync(folder, `${folder}.old`);
  symlinkSync(`${folder}.old`, folder, "junction");
  expect(consumeSource(id, ticket)).toBeUndefined();
  expect((await post({ path: folder, kind: "folder" })).ok).toBe(false);
});

test("отказ без раскрытия пути для чужого типа, лишних полей и слишком большого архива", async () => {
  const path = join(folder, "file.zip");
  writeFileSync(path, "");
  for (const body of [
    { path, kind: "mcp" },
    { path, kind: "catalog" },
    { path, kind: "folder" },
    { path: folder, kind: "zip" },
    { path, kind: "direct" },
    { path, kind: "zip", workdir: tmp },
    { path: "../x.zip", kind: "zip" },
    { path: "//host/file.zip", kind: "zip" },
  ]) {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(tmp);
  }
  const ticket = await issue(path, "zip");
  truncateSync(path, 64 * 1024 * 1024 + 1);
  expect(consumeSource(id, ticket)).toBeUndefined();
  expect((await post({ path, kind: "zip" })).status).toBe(413);
  rmSync(path);
  const missing = await post({ path, kind: "zip" });
  expect(missing.status).toBe(409);
  expect(await missing.text()).not.toContain(tmp);
});

test("до выдачи билета действуют ограничения T7 и T8 на ссылки и JSON", async () => {
  const archive = join(folder, "pkg.zip");
  writeFileSync(archive, "");
  linkSync(archive, `${archive}.copy`);
  expect((await post({ path: archive, kind: "zip" })).status).toBe(400);
  for (const [kind, name] of [
    ["catalog", "catalog.json"],
    ["mcp", "mcp.json"],
  ] as const) {
    const path = join(folder, name);
    writeFileSync(path, "");
    truncateSync(path, 1024 * 1024 + 1);
    expect((await post({ path, kind })).status).toBe(413);
  }
});

test("удаление сессии закрывает выданный билет", async () => {
  const ticket = await issue();
  app.state.log.delete(id);
  expect(consumeSource(id, ticket)).toBeUndefined();
});

test("serve создаёт отдельный приватный секрет только на время работы", async () => {
  const x = makeEnv();
  const file = join(userConfigDir(x.env), "server-source.key");
  try {
    expect(
      await runServe([], {
        env: x.env,
        err: () => {},
        listen: () => ({ port: 4321, stop: async () => {} }),
        wait: async () => {
          const data = JSON.parse(readFileSync(file, "utf8"));
          expect(data.port).toBe(4321);
          expect(data.secret).toMatch(/^[a-f0-9]{64}$/);
          expect(readFileSync(tokenPath(x.env), "utf8")).not.toContain(data.secret);
          if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
        },
      }),
    ).toBe(0);
    expect(existsSync(file)).toBe(false);
  } finally {
    cleanup(x.tmp);
  }
});

test("промежуточная ссылка запрещена для всех источников до проверки конечного объекта", async () => {
  const alias = join(tmp, "ссылка");
  symlinkSync(folder, alias, "junction");
  mkdirSync(join(folder, "пакет"));
  for (const [kind, name] of [
    ["folder", "пакет"],
    ["zip", "пакет.ZIP"],
    ["catalog", "catalog.json"],
    ["mcp", ".mcp.json"],
  ] as const) {
    if (kind !== "folder") writeFileSync(join(folder, name), "{}");
    const result = await post({ kind, path: join(alias, name) });
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain("ticket");
  }
  expect((await post({ kind: "zip", path: join(alias, "нет.zip") })).status).toBe(400);
});

test("исполнитель не получает билет даже на отсутствующий файл, fork допустим до смены роли", async () => {
  const child = app.state.log.create(toAbsPath(tmp), { parentId: id, meta: { kind: "subagent" } });
  expect((await post({ path: join(tmp, "нет.zip"), kind: "zip" }, secret, child)).status).toBe(404);
  id = app.state.log.create(toAbsPath(tmp), { parentId: id, meta: { kind: "fork" } });
  const ticket = await issue();
  app.state.log.setMeta(id, { kind: "subagent" });
  expect(consumeSource(id, ticket)).toBeUndefined();
});

test("проверка после погашения замечает замену типа, файла того же размера и ссылку", async () => {
  for (const [kind, name] of [
    ["zip", "a.zip"],
    ["mcp", ".mcp.json"],
    ["catalog", "catalog.json"],
  ] as const) {
    const path = join(folder, name);
    writeFileSync(path, "{}");
    const ticket = await issue(path, kind);
    const selected = consumeCheckedSource(id, ticket);
    expect(selected?.path).toBe(toAbsPath(path));
    expect(selected?.kind).toBe(kind);
    const stat = lstatSync(path, { bigint: true });
    expect(selected?.identity).toBe(
      [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":"),
    );
    if (!selected) throw new Error();
    selected.verify();
    renameSync(path, `${path}.old`);
    if (kind === "zip") mkdirSync(path);
    else if (kind === "catalog") symlinkSync(`${path}.old`, path, "file");
    else writeFileSync(path, "[]");
    expect(selected.verify).toThrow("revision_conflict");
    expect(consumeSource(id, ticket)).toBeUndefined();
  }
});

test("повторная проверка папки отклоняет исчезновение и отзыв доверия", async () => {
  const choice = consumeCheckedSource(id, await issue());
  if (!choice) throw new Error();
  choice.verify();
  trusted = false;
  expect(choice.verify).toThrow("revision_conflict");
  trusted = true;
  const next = consumeCheckedSource(id, await issue());
  if (!next) throw new Error();
  rmSync(folder, { recursive: true });
  expect(next.verify).toThrow("revision_conflict");
});
