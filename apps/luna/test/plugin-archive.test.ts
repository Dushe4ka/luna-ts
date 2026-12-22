import { afterEach, expect, test } from "bun:test";
import { link, lstat, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { readPackage, readZip, skippedPaths } from "../src/plugins/archive.ts";

const signal = new AbortController().signal;
const bytes = strToU8("{}");
const mib = 1024 * 1024;
const temps: string[] = [];
async function temp() {
  const root = await mkdtemp(join(tmpdir(), "plugin-"));
  temps.push(root);
  return root;
}
afterEach(async () => {
  for (const root of temps.splice(0)) await rm(root, { recursive: true, force: true });
});

test("ZIP с общей папкой даёт снимок каталога, вложенный ZIP остаётся файлом", async () => {
  const root = await temp();
  const nested = zipSync({ "../outside": bytes });
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "plugin.json"), bytes);
  await writeFile(join(root, "docs/тест.zip"), nested);
  const zip = zipSync({ "kit/plugin.json": bytes, "kit/docs/тест.zip": nested });
  const path = join(await temp(), "kit.zip");
  await writeFile(path, zip);
  const tree = await readPackage(root, signal);
  expect(tree.size).toBe(2);
  expect(tree.get("docs/тест.zip")).toEqual(nested);
  expect(await readPackage(path, signal)).toEqual(tree);
  expect([...(await readZip(zipSync({ "skills/a/SKILL.md": bytes }), signal)).keys()]).toEqual([
    "skills/a/SKILL.md",
  ]);
});
test("одиночный JSON не захватывает соседей", async () => {
  const path = join(await temp(), "custom.json");
  await writeFile(path, bytes);
  expect([...(await readPackage(path, signal)).values()]).toEqual([bytes]);
});

test("обе ОС, пустые компоненты и имена устройств", async () => {
  for (const path of [
    "../x",
    "/x",
    "a\\..\\b",
    "C:foo",
    "C:\\x",
    "\\\\host\\share",
    "a//b",
    "a/./b",
    "x:stream",
    "CON.txt",
    "a. ",
    "x\0y",
    `${"a/".repeat(32)}x`,
  ]) {
    await expect(readZip(zipSync({ [path]: bytes }), signal)).rejects.toThrow();
  }
});
test("совпадение файла с папкой, регистра каталогов, Unicode или полных имён", async () => {
  for (const [a, b] of [
    ["x", "x/y"],
    ["a/b", "A/c"],
    ["é", "e\u0301"],
    ["a/b", "a\\b"],
  ] as const)
    await expect(readZip(zipSync({ [a]: bytes, [b]: bytes }), signal)).rejects.toThrow();
  const zip = zipSync({ x: bytes, y: bytes }, { level: 0 });
  // Оба заголовка второй записи получают имя первой.
  zip[33 + 30] = 120;
  zip[66 + 47 + 46] = 120;
  await expect(readZip(zip, signal)).rejects.toThrow();
});
test("ZIP отклоняет ссылки, устройства, reparse point, повреждение данных и подмену локального пути", async () => {
  for (const attrs of [0o120777 << 16, 0o060777 << 16, 0x400]) {
    await expect(readZip(zipSync({ x: [bytes, { attrs, os: 3 }] }), signal)).rejects.toThrow();
  }
  for (const offset of [30, 31]) {
    const zip = zipSync({ x: bytes }, { level: 0 });
    zip[offset] = 0;
    await expect(readZip(zip, signal)).rejects.toThrow();
  }
});
test("отказ по числу записей, входному размеру и объёму манифеста даже с ложным заголовком", async () => {
  await expect(readZip(new Uint8Array(64 * mib + 1), signal)).rejects.toThrow();
  await expect(
    readZip(
      zipSync(Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [String(i), bytes]))),
      signal,
    ),
  ).rejects.toThrow();
  const zip = zipSync({ "plugin.json": new Uint8Array(mib + 1) });
  await expect(readZip(zip, signal)).rejects.toThrow();
  const view = new DataView(zip.buffer, zip.byteOffset, zip.length);
  view.setUint32(22, 1, true);
  view.setUint32(view.getUint32(zip.length - 6, true) + 24, 1, true);
  await expect(readZip(zip, signal)).rejects.toThrow();
});
test("каталог отклоняет ссылки, hardlink и слишком большой файл до чтения", async () => {
  const root = await temp();
  const target = join(await temp(), "data");
  await writeFile(target, bytes);
  const path = join(root, "x");
  await symlink(join(target, ".."), path, "junction");
  await expect(readPackage(root, signal)).rejects.toThrow();
  await expect(readPackage(path, signal)).rejects.toThrow();
  await rm(path);
  await link(target, path);
  await expect(readPackage(root, signal)).rejects.toThrow();
  await rm(path);
  await writeFile(path, bytes);
  await truncate(path, 256 * mib + 1);
  await expect(readPackage(root, signal)).rejects.toThrow();
});
test("чувствительные файлы пропущены с отчётом в обоих источниках", async () => {
  const root = await temp();
  const files = {
    ".env.production": bytes,
    "credentials.toml": bytes,
    id_rsa: bytes,
    "private.pem": bytes,
    ".git/config": bytes,
    "doc.txt": strToU8("-----BEGIN PRIVATE KEY-----"),
    "plugin.json": bytes,
  };
  await mkdir(join(root, ".git"));
  for (const [path, data] of Object.entries(files)) await writeFile(join(root, path), data);
  for (const tree of [await readPackage(root, signal), await readZip(zipSync(files), signal)]) {
    expect([...tree.keys()]).toEqual(["plugin.json"]);
    expect(skippedPaths(tree).length).toBe(6);
  }
});
test("отмена до чтения и во время распаковки через таймер", async () => {
  const ctrl = new AbortController();
  const zip = zipSync({ x: new Uint8Array(8 * mib) });
  setTimeout(() => ctrl.abort(new Error("отмена")), 0);
  await expect(readZip(zip, ctrl.signal)).rejects.toThrow("отмена");
  await expect(readPackage("absent", ctrl.signal)).rejects.toThrow("отмена");
});

test("ссылка в родительском каталоге не позволяет читать внешний источник", async () => {
  const root = await temp();
  const outside = await temp();
  await writeFile(join(outside, "mcp.json"), bytes);
  await symlink(outside, join(root, "redirect"), "junction");
  await expect(readPackage(join(root, "redirect", "mcp.json"), signal)).rejects.toThrow();
});
test("потоковая распаковка нескольких порций сверяет CRC всего файла", async () => {
  const input = new Uint8Array(6 * mib);
  input[5 * mib] = 91;
  const zip = zipSync({ data: input });
  const output = (await readZip(zip, signal)).get("data");
  expect(output?.length).toBe(input.length);
  expect(output?.[5 * mib]).toBe(91);
});
test("прерванный поток deflate не накапливает длинный хвост без вывода", async () => {
  const zip = zipSync({ x: bytes });
  const end = zip.length - 22;
  const view = new DataView(zip.buffer, zip.byteOffset, zip.length);
  const catalog = view.getUint32(end + 16, true);
  const padding = 128 * 1024;
  const padded = new Uint8Array(zip.length + padding);
  padded.set(zip.subarray(0, catalog));
  padded.set(zip.subarray(catalog), catalog + padding);
  const changed = new DataView(padded.buffer);
  changed.setUint32(18, view.getUint32(18, true) + padding, true);
  changed.setUint32(catalog + padding + 20, view.getUint32(18, true) + padding, true);
  changed.setUint32(end + padding + 16, catalog + padding, true);
  await expect(readZip(padded, signal)).rejects.toThrow();
});

test("4096 узлов включают неявные каталоги, явный родитель не дублируется", async () => {
  const records = Object.fromEntries(Array.from({ length: 2048 }, (_, i) => [`d${i}/x`, bytes]));
  expect(
    (await readZip(zipSync({ ...records, "d0/": new Uint8Array() }, { level: 0 }), signal)).size,
  ).toBe(2048);
  await expect(readZip(zipSync({ ...records, z: bytes }, { level: 0 }), signal)).rejects.toThrow();
});
test("порядок пропусков и упаковочная папка не меняют диагностику", async () => {
  const tree = await readZip(
    zipSync({ "wrap/z.key": bytes, "wrap/a.key": bytes, "wrap/file": bytes }),
    signal,
  );
  expect(skippedPaths(tree)).toEqual(["a.key", "z.key"]);
});
test("билет связывает открытие с конкретным файлом и типом", async () => {
  const path = join(await temp(), "file.zip");
  const data = zipSync({ x: bytes });
  await writeFile(path, data);
  const info = await lstat(path, { bigint: true });
  const pick = {
    path,
    kind: "zip" as const,
    identity: [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":"),
  };
  expect((await readPackage(path, signal, pick)).size).toBe(1);
  await rm(path);
  await writeFile(path, data);
  await expect(readPackage(path, signal, pick)).rejects.toMatchObject({ status: 409 });
  await rm(path);
  await mkdir(path);
  await expect(readPackage(path, signal, pick)).rejects.toMatchObject({ status: 409 });
});

function insertTail(length: number, descriptor: boolean) {
  const zip = zipSync({ x: bytes });
  const original = new DataView(zip.buffer, zip.byteOffset, zip.length);
  const offset = original.getUint32(zip.length - 6, true);
  const result = new Uint8Array(zip.length + length);
  result.set(zip.subarray(0, offset));
  result.set(zip.subarray(offset), offset + length);
  const view = new DataView(result.buffer);
  view.setUint32(result.length - 6, offset + length, true);
  if (descriptor) {
    view.setUint16(6, 8, true);
    view.setUint16(offset + length + 8, 8, true);
    if (length === 16) view.setUint32(offset, 0x08074b50, true);
    if (length) result.set(zip.subarray(14, 26), offset + length - 12);
    result.fill(0, 14, 26);
  } else {
    const size = original.getUint32(18, true) + length;
    view.setUint32(18, size, true);
    view.setUint32(offset + length + 20, size, true);
  }
  return result;
}
test("ZIP проверяет обязательный descriptor с сигнатурой и без неё", async () => {
  for (const length of [12, 16]) {
    const zip = insertTail(length, true);
    expect((await readZip(zip, signal)).get("x")).toEqual(bytes);
    zip[zip.length - 22 - 47 - 1] = 99;
    await expect(readZip(zip, signal)).rejects.toThrow();
  }
  await expect(readZip(insertTail(0, true), signal)).rejects.toThrow();
});
test("после deflate не остаётся даже одного лишнего байта", async () => {
  await expect(readZip(insertTail(1, false), signal)).rejects.toThrow();
});
test("чтение резервирует общий лимит до распаковки и освобождает при отказе", async () => {
  const zip = zipSync({ x: bytes });
  const first = readZip(zip, signal);
  const second = readZip(zip, signal);
  await expect(readZip(zip, signal)).rejects.toMatchObject({ status: 413 });
  await Promise.all([first, second]);
  await expect(readZip(bytes, signal)).rejects.toThrow();
  expect((await readZip(zip, signal)).size).toBe(1);
});
test("погашенный билет повторно проверяется при открытии", async () => {
  const path = join(await temp(), "file.json");
  await writeFile(path, bytes);
  await expect(
    readPackage(path, signal, () => {
      throw new Error("changed");
    }),
  ).rejects.toThrow("changed");
});
