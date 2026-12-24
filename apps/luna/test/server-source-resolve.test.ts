import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient, ServerError } from "@luna/client";
import { toAbsPath } from "@luna/core";
import { assistantMessage, type SourceRef } from "@luna/protocol";
import { projectDocuments } from "../../desktop/src/main/documents.ts";
import * as documents from "../../desktop/src/shared/documents.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const name = "продажи.txt";
const locator = { kind: "lines", start: 1, end: 1 } as const;
const origin = { kind: "project", path: name } as const;
const sourceId = crypto.randomUUID();
let tmp: string, root: string, id: string, file: string, trusted: boolean;
let app: LunaApp, client: LunaClient;
let built: string[];

beforeEach(() => {
  const fixture = makeEnv();
  tmp = fixture.tmp;
  root = join(toAbsPath(tmp), "project");
  mkdirSync(root);
  file = join(root, name);
  writeFileSync(file, "18%");
  trusted = true;
  built = [];
  app = makeApp(fixture.env, { built, trustCheck: () => trusted });
  id = app.state.log.create(toAbsPath(root));
  client = new LunaClient({
    baseUrl: "http://local.test",
    token: "t",
    fetch: async (url, init) => app.request(url, init),
  });
});

afterEach(async () => {
  await client.close();
  await shutdown(app);
  cleanup(tmp);
  expect(built).toEqual([]);
});

function bind(overrides: Partial<SourceRef> = {}, session = id) {
  const ref: SourceRef = {
    sessionId: session,
    turnId: "turn",
    displayName: name,
    origin,
    locator,
    revision: hash("18%"),
    fragmentHash: hash("18%"),
    ...overrides,
  };
  const log = app.state.log;
  log.append(session, "turn_started", { turn_id: "turn" });
  log.append(session, "assistant", {
    message: assistantMessage([{ type: "text", text: "18% [S1]" }]),
    sources: [{ sourceId, ref }],
  });
}

async function attachment(text = "18%") {
  const store = app.state.materials;
  const item = await store.upload(
    id,
    { requestId: crypto.randomUUID(), displayName: name, mediaType: "text/plain" },
    (async function* () {
      yield Buffer.from(text);
    })(),
  );
  store.finishExtraction(id, item.id, [{ locator: "text", text: "18%" }]);
  return item.id;
}

function accept(key: string) {
  const store = app.state.materials;
  store.reserveSubmission(id, "message", "fingerprint", [key]);
  store.acceptSubmission(id, "message", "turn");
}

function content(key: string, range?: string, session = id) {
  return app.request(`/sessions/${session}/materials/${key}/content`, {
    headers: { authorization: "Bearer t", ...(range ? { Range: range } : {}) },
  });
}

test("вложение — подмена после current блокирует диапазон и полную выдачу при том же mtime", async () => {
  const prefix = "X".repeat(1024 * 1024);
  const text = `${prefix}18%`;
  const key = await attachment(text);
  accept(key);
  bind({ origin: { kind: "material", id: key }, revision: hash(text) });
  const path = app.state.materials.content(id, key).file.name;
  if (!path) throw new Error("Нет копии");
  utimesSync(path, 1700000000, 1700000000);
  expect((await client.resolveSource(id, sourceId)).status).toBe("current");
  const tail = "bytes=1048576-1048578";
  expect(await (await content(key, tail)).text()).toBe("18%");
  expect(await (await content(key, "bytes=1048575-1048577")).text()).toBe("X18");
  writeFileSync(path, `${prefix}12%`);
  utimesSync(path, 1700000000, 1700000000);
  for (const range of [tail, "bytes=0-2", undefined]) {
    const response = await content(key, range);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  }
});

test("вложение — новые правила действуют и на каждый диапазон, и на скачивание", async () => {
  const key = await attachment();
  accept(key);
  bind({ origin: { kind: "material", id: key } });
  expect((await client.resolveSource(id, sourceId)).status).toBe("current");
  expect(await (await content(key, "bytes=0-1")).text()).toBe("18");
  mkdirSync(join(root, ".luna"));
  const rules = join(root, ".luna", "permissions.toml");
  for (const effect of ["deny", "ask"]) {
    writeFileSync(rules, `[permissions]\n${effect} = ["read_attachment:*"]\n`);
    expect(await client.resolveSource(id, sourceId)).toEqual({ status: "denied" });
    for (const range of ["bytes=2-2", undefined]) {
      const response = await content(key, range);
      expect(response.status).toBe(403);
      expect(response.headers.has("content-disposition")).toBe(false);
    }
  }
  rmSync(rules);
  expect(await (await content(key)).text()).toBe("18%");
});

test("fork — ссылка остаётся у ветки с собственной копией даже после удаления родителя", async () => {
  const key = await attachment();
  accept(key);
  const { log, materials, runtimes } = app.state;
  log.append(id, "user", { materials: [materials.get(id, key)] });
  bind({ origin: { kind: "material", id: key } });
  const parent = log.records(id);
  const child = await (await runtimes.get(id, root)).fork();
  expect(log.records(id)).toEqual(parent);
  expect(log.delete(id)).toBe(true);
  expect(await client.resolveSource(child.id, sourceId)).toMatchObject({
    status: "current",
    origin: { kind: "material", id: key },
  });
  expect(await (await content(key, "bytes=0-2", child.id)).text()).toBe("18%");
});

test("fork — копирует проектную ссылку, чужая привязка остаётся недоступной", async () => {
  bind();
  const { log } = app.state;
  const child = log.fork(id, null);
  expect((await client.resolveSource(log.fork(child, null), sourceId)).status).toBe("current");
  const other = log.create(toAbsPath(root));
  bind({ sessionId: id }, other);
  expect(await client.resolveSource(log.fork(other, null), sourceId)).toEqual({
    status: "missing",
  });
  const moved = log.fork(id, null, { workdir: toAbsPath(tmp) });
  writeFileSync(join(tmp, name), "18%");
  expect(await client.resolveSource(moved, sourceId)).toEqual({ status: "missing" });
});

test("fork — сохраняет оригинал принятого скана без карточки в сообщении", async () => {
  const { log, materials } = app.state;
  const scan = await materials.upload(
    id,
    { requestId: crypto.randomUUID(), displayName: "scan.pdf", mediaType: "application/pdf" },
    (async function* () {
      yield Buffer.from("scan");
    })(),
  );
  materials.failExtraction(id, scan.id, "no_text");
  materials.reserveSubmission(id, "message", "fingerprint", []);
  materials.acceptSubmission(id, "message", "turn", {}, [scan.id]);
  bind({
    origin: { kind: "material", id: scan.id },
    displayName: scan.displayName,
    locator: { kind: "page", page: 1 },
    revision: hash("scan"),
    ocr: true,
  });
  expect((await client.resolveSource(id, sourceId)).status).toBe("current");
  const child = log.fork(id, null);
  log.delete(id);
  expect((await client.resolveSource(child, sourceId)).status).toBe("current");
  expect(await (await content(scan.id, undefined, child)).text()).toBe("scan");
});

test("materialDigest принадлежит сохранённой копии и сессии", async () => {
  const key = await attachment();
  const store = app.state.materials;
  expect(store.materialDigest(id, key)).toBe(hash("18%"));
  expect(() => store.materialDigest(app.state.log.create(toAbsPath(root)), key)).toThrow(
    "not_found",
  );
  store.deleteDraft(id, key);
  expect(() => store.materialDigest(id, key)).toThrow("not_found");
});

test("replacedSameNameAndSize — замена при прежнем mtime меняет ревизию", async () => {
  bind();
  utimesSync(file, 1700000000, 1700000000);
  expect(await client.resolveSource(id, sourceId)).toEqual({
    status: "current",
    origin,
    locator,
    revision: hash("18%"),
  });
  writeFileSync(file, "12%");
  utimesSync(file, 1700000000, 1700000000);
  expect(await client.resolveSource(id, sourceId)).toEqual({
    status: "changed",
    origin,
    locator,
    revision: hash("12%"),
  });
  rmSync(file);
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "missing" });
});

test("staleAfterRestart — старый ответ и источник переживают перезапуск", async () => {
  bind();
  const { env, log } = app.state;
  const before = log.records(id);
  await shutdown(app);
  writeFileSync(file, "12%");
  app = makeApp(env, { built });
  expect(await client.resolveSource(id, sourceId)).toMatchObject({
    status: "changed",
    revision: hash("12%"),
  });
  expect(app.state.log.records(id)).toEqual(before);
  app.state.log.delete(id);
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "missing" });
});

test("foreignSession — другая сессия, подмена turnId, короткая метка и путь не дают доступа", async () => {
  bind();
  const other = app.state.log.create(toAbsPath(root));
  expect(await client.resolveSource(other, sourceId)).toEqual({ status: "missing" });
  bind({ sessionId: id }, other);
  expect(await client.resolveSource(other, sourceId)).toEqual({ status: "missing" });
  const wrong = app.state.log.create(toAbsPath(root));
  bind({ turnId: "other" }, wrong);
  expect(await client.resolveSource(wrong, sourceId)).toEqual({ status: "missing" });
  expect(await client.resolveSource(id, "S1")).toEqual({ status: "missing" });
  const spoof = await app.request(
    `/sessions/${id}/sources/unknown?path=${encodeURIComponent(file)}`,
    { headers: { authorization: "Bearer t" } },
  );
  expect(await spoof.json()).toEqual({ status: "missing" });
  app.state.log.append(id, "rewound", { turn_id: "turn" });
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "missing" });
  app.state.log.append(id, "restored", { turn_id: "turn" });
  expect((await client.resolveSource(id, sourceId)).status).toBe("current");
});

test("revokedProfile — действующий профиль без чтения блокирует сохранённую ссылку", async () => {
  const key = await attachment();
  accept(key);
  const spec = (await client.profiles(id)).cards[1]?.record.spec;
  if (!spec) throw new Error("Нет тестового профиля");
  const record = await client.saveProfile(id, {
    scope: "user",
    spec: { ...spec, name: "Без чтения", capabilities: [] },
  });
  const card = (await client.profiles(id)).cards.find((c) => c.record.ref.id === record.ref.id);
  if (!card) throw new Error("Профиль не сохранился");
  bind();
  expect((await client.resolveSource(id, sourceId)).status).toBe("current");
  app.state.log.setMeta(id, { leadProfile: { version: 1, record, reviewId: card.reviewId } });
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "denied" });
  expect((await content(key, "bytes=0-1")).status).toBe(403);
  expect((await content(key)).status).toBe(403);
});

test("отзыв доверия и новые запреты применяются до проверки существования файла", async () => {
  bind();
  trusted = false;
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "denied" });
  trusted = true;
  mkdirSync(join(root, ".luna"));
  writeFileSync(
    join(root, ".luna", "permissions.toml"),
    '[permissions]\ndeny = ["read_file:*.txt"]\n',
  );
  rmSync(file);
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "denied" });
});

test.skipIf(process.platform === "win32")("промежуточная ссылка не расширяет корень", async () => {
  symlinkSync(tmp, join(root, "alias"));
  writeFileSync(join(tmp, name), "18%");
  bind({ origin: { kind: "project", path: `alias/${name}` } });
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "denied" });
});

test("missingAttachment — черновик и пропавшие байты не заменяются одноимённым файлом", async () => {
  const key = await attachment();
  const material = { kind: "material", id: key } as const;
  bind({ origin: material });
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "missing" });
  accept(key);
  expect(await client.resolveSource(id, sourceId)).toEqual({
    status: "current",
    origin: material,
    locator,
    revision: hash("18%"),
  });
  const path = app.state.materials.content(id, key).file.name;
  if (!path) throw new Error("Нет копии");
  rmSync(path);
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "missing" });
});

test("клиент проверяет схему результата даже при ответе 200", async () => {
  const broken = new LunaClient({
    baseUrl: "http://local.test",
    token: "t",
    fetch: async () => Response.json({ status: "denied", path: file }),
  });
  try {
    await expect(broken.resolveSource(id, sourceId)).rejects.toBeInstanceOf(ServerError);
  } finally {
    await broken.close();
  }
});

test("mutatedBetweenRanges — проверка байтов до первого и версии до следующего диапазона, без запуска кода", async () => {
  const docs = projectDocuments({
    session: async () => (trusted ? { workdir: root } : undefined),
    openPath: async () => "",
    showItemInFolder: () => {},
  });
  const code = "run.js";
  const path = join(root, code);
  writeFileSync(path, "18%");
  const source = documents.sourcePreviewPath(code, hash("18%"));
  expect(await docs.projectPreviewInfo(id, code)).toBeNull();
  expect(await docs.openDocument(id, code, "open")).toBe(false);
  expect(await docs.openDocument(id, source, "open")).toBe(false);
  const info = await docs.projectPreviewInfo(id, source);
  if (!info) throw new Error("Нет версии");
  expect(info.size).toBe(3);
  const read = () => docs.readProjectRange(id, source, info.version, 0, 1);
  expect(await read()).toEqual(Uint8Array.of(49));
  writeFileSync(path, "12%");
  expect(await read()).toBeNull();
  expect(await docs.projectPreviewInfo(id, source)).toBeNull();
  expect(await docs.readProjectPreview(id, source)).toBeNull();
  expect(
    await docs.projectPreviewInfo(id, documents.sourcePreviewPath("../run.js", hash("12%"))),
  ).toBeNull();
});

test("личный источник не переходит в соседнюю беседу даже по сохранённому пути", async () => {
  app.state.env.LUNA_PERSONAL_DIR = root;
  const chat = join(root, "Чат");
  const other = join(root, "Сосед");
  for (const folder of [chat, other]) {
    mkdirSync(folder);
    writeFileSync(join(folder, name), "18%");
  }
  const second = app.state.log.create(toAbsPath(root));
  app.state.runtimes.store.setMaterials(id, root, chat);
  app.state.runtimes.store.setMaterials(second, root, other);
  const local = { kind: "project", path: `Чат/${name}` } as const;
  bind({ origin: local });
  bind({ origin: local }, second);
  expect(await client.resolveSource(id, sourceId)).toMatchObject({
    status: "current",
    origin: local,
  });
  expect(await client.resolveSource(second, sourceId)).toEqual({ status: "denied" });
});

test("подменённая копия вложения с тем же размером не выдаётся за принятую", async () => {
  const key = await attachment();
  accept(key);
  bind({ origin: { kind: "material", id: key } });
  const store = app.state.materials;
  const path = store.content(id, key).file.name;
  if (!path) throw new Error("Нет копии");
  writeFileSync(path, "12%");
  expect(store.materialDigest(id, key)).toBe(hash("18%"));
  expect(await client.resolveSource(id, sourceId)).toEqual({ status: "missing" });
});

test("у обычного просмотра D6 и перехода по ссылке разные версии и полномочия", async () => {
  const docs = projectDocuments({
    session: async () => ({ workdir: root }),
    openPath: async () => "",
    showItemInFolder: () => {},
  });
  const revision = hash("18%");
  const input = documents.sourcePreviewPath(name, revision);
  const normal = await docs.projectPreviewInfo(id, name);
  if (!normal) throw new Error("Нет документа");
  expect(normal.version).not.toBe(revision);
  expect(await docs.projectPreviewInfo(id, input)).toEqual({ size: 3, version: revision });
  expect(await docs.readProjectRange(id, input, normal.version, 0, 3)).toBeNull();
  expect(await docs.readProjectRange(id, name, revision, 0, 3)).toBeNull();
  expect(await docs.readProjectRange("other", input, revision, 0, 3)).toBeNull();
  expect(await docs.readProjectRange(id, input, revision, 0, 3)).toEqual(
    Uint8Array.from(Buffer.from("18%")),
  );
});

test("граничный диапазон затрагивает оба блока, отзыв доступа прерывает чтение", async () => {
  const text = `${"X".repeat(1024 * 1024 - 1)}AB`;
  writeFileSync(file, text);
  const docs = projectDocuments({
    session: async () => (trusted ? { workdir: root } : undefined),
    openPath: async () => "",
    showItemInFolder: () => {},
  });
  const revision = hash(text);
  const input = documents.sourcePreviewPath(name, revision);
  expect(await docs.projectPreviewInfo(id, input)).toEqual({
    size: text.length,
    version: revision,
  });
  const read = () => docs.readProjectRange(id, input, revision, text.length - 2, 2);
  expect(await read()).toEqual(Uint8Array.of(65, 66));
  trusted = false;
  expect(await read()).toBeNull();
});
