import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventRule } from "@luna/protocol";
import { scanFiles } from "../src/server/events/files.ts";
import { EventProblem, type ScanOptions } from "../src/server/events/types.ts";

type Source = Extract<EventRule["source"], { type: "file" }>;
let temp: string;
let root: string;
let source: Source;

beforeEach(() => {
  temp = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-event-files-")));
  root = join(temp, "Проект");
  mkdirSync(root);
  source = { type: "file", folder: ".", pattern: "*", recursive: false, event: "written" };
});

afterEach(() => rmSync(temp, { recursive: true, force: true }));

function scan(cursor?: string, options: Partial<ScanOptions> = {}) {
  return scanFiles(root, source, cursor, {
    preview: false,
    needText: false,
    now: Date.now(),
    signal: new AbortController().signal,
    ...options,
  });
}

function save(path: string, value: string | Buffer = "Данные") {
  writeFileSync(join(root, path), value);
}

test("первая проверка и неизвестный cursor не публикуют существующие файлы", async () => {
  save("отчёт.xyz", "Содержимое не для журнала");
  const baseline = await scan(undefined, { needText: true });
  expect(baseline.items).toEqual([]);
  expect(baseline.cursor).not.toContain(root);
  expect(baseline.cursor).not.toContain("Содержимое");
  for (const cursor of ["{", "null", '{"v":0,"files":[]}', "x".repeat(140_000)]) {
    expect(await scan(cursor)).toEqual(baseline);
  }
  expect(await scan(baseline.cursor)).toEqual(baseline);
});

test("создание остаётся созданием при дозаписи и перезапуске, проба не забирает событие", async () => {
  source.event = "created";
  const start = await scan();
  save("a.csv", "Город,План,Факт\r\n");
  const first = await scan(start.cursor, { needText: true });
  expect(first.items).toEqual([]);
  const csv = 'Город,План,Факт\r\n"Тула",100,81\r\n';
  save("a.csv", csv);
  const second = await scan(first.cursor);
  expect(second.items).toEqual([]);
  const preview = await scan(second.cursor, { preview: true, needText: true });
  expect(preview.cursor).toBe(second.cursor);
  expect(preview.items).toMatchObject([{ path: "a.csv", label: "a.csv", text: csv }]);
  const stable = await scan(JSON.stringify(JSON.parse(second.cursor)), { needText: true });
  expect(stable.items).toEqual(preview.items);
  expect(stable.cursor).not.toContain("Тула");
  expect((await scan(stable.cursor)).items).toEqual([]);
  save("a.csv", "другая версия");
  const edit = await scan(stable.cursor);
  expect(edit.items).toEqual([]);
  expect((await scan(edit.cursor)).items).toEqual([]);
});

test("изменение отличает новый файл от замены и ждёт два одинаковых наблюдения", async () => {
  source.event = "changed";
  save("a", "123");
  const start = await scan();
  save("новый", "321");
  save("временный", "456");
  renameSync(join(root, "временный"), join(root, "a"));
  const pending = await scan(start.cursor);
  expect(pending.items).toEqual([]);
  const ready = await scan(pending.cursor);
  expect(ready.items).toMatchObject([{ path: "a" }]);
  expect(ready.items[0]).not.toHaveProperty("text");
  expect((await scan(ready.cursor)).items).toEqual([]);
  save("a", "Следующее изменение");
  const next = await scan(ready.cursor);
  const changed = await scan(next.cursor);
  expect(changed.items).toHaveLength(1);
  expect(changed.items[0]?.id).not.toBe(ready.items[0]?.id);
});

test("written выдаёт создание и изменение любого расширения, без содержимого и без удаления", async () => {
  save("старый", "1");
  save("удалён");
  const start = await scan();
  save("новый.not-a-document", Buffer.from([0, 255, 0]));
  save("старый", "12");
  rmSync(join(root, "удалён"));
  const pending = await scan(start.cursor);
  expect(pending.items).toEqual([]);
  const ready = await scan(pending.cursor);
  expect(ready.items.map((item) => item.path)).toEqual(["новый.not-a-document", "старый"]);
  expect(ready.items.every((item) => !("text" in item))).toBe(true);
  expect(new Set(ready.items.map((item) => item.id)).size).toBe(2);
  expect((await scan(ready.cursor)).items).toEqual([]);
});

test("удаление видно один раз даже после исчезновения подпапки, без чтения файла", async () => {
  source = { ...source, event: "deleted", recursive: true };
  mkdirSync(join(root, "входящие"));
  save("входящие/был.pdf", "некорректный PDF");
  const start = await scan();
  const preview = await scan(start.cursor, { preview: true });
  expect(preview.items[0]?.path).toBe("входящие/был.pdf");
  expect(preview.items[0]?.removed).toBeUndefined();
  rmSync(join(root, "входящие"), { recursive: true });
  const removed = await scan(start.cursor, { needText: true });
  expect(removed.items).toMatchObject([{ path: "входящие/был.pdf", removed: true }]);
  expect(removed.items[0]).not.toHaveProperty("text");
  expect((await scan(removed.cursor)).items).toEqual([]);
});

test("шаблон применяется к имени файла, пути с обоими разделителями считаются от проекта", async () => {
  mkdirSync(join(root, "вход", "данные", "архив"), { recursive: true });
  save("вход/данные/май-2.csv");
  save("вход/данные/май-23.csv");
  save("вход/данные/архив/май-2.csv");
  save("вход/данные/архив/май-3.xls");
  save("май-4.csv");
  source = { ...source, folder: "вход\\данные", pattern: "ма?-[1-9].csv" };
  const direct = await scan(undefined, { preview: true });
  expect(direct.items.map((item) => item.path)).toEqual(["вход/данные/май-2.csv"]);
  source.recursive = true;
  const recursive = await scan(undefined, { preview: true });
  expect(recursive.items.map((item) => item.label)).toEqual([
    "вход/данные/архив/май-2.csv",
    "вход/данные/май-2.csv",
  ]);
});

test("проба ограничена пятью файлами и не создаёт исходное состояние", async () => {
  for (let i = 0; i < 8; i++) save(String(i));
  const preview = await scan(undefined, { preview: true });
  expect(preview.items).toHaveLength(5);
  expect((await scan(preview.cursor)).items).toEqual([]);
  expect((await scan(undefined, { preview: true })).items).toEqual(preview.items);
});

test.each(["written", "created", "changed", "deleted"] as const)(
  "%s сохраняет остаток между проходами, по пять событий за раз",
  async (event) => {
    source.event = event;
    const names = Array.from({ length: 12 }, (_, index) => `${String(index).padStart(2, "0")}.txt`);
    if (event === "changed" || event === "deleted") for (const name of names) save(name);
    let { cursor } = await scan();
    if (event === "deleted") {
      for (const name of names) rmSync(join(root, name));
    } else {
      for (const name of names) save(name, name);
      const pending = await scan(cursor);
      expect(pending.items).toEqual([]);
      cursor = pending.cursor;
    }
    for (let offset = 0; offset < names.length; offset += 5) {
      const batch = await scan(cursor, { needText: event === "created" });
      expect(batch.items.map((item) => item.path)).toEqual(names.slice(offset, offset + 5));
      expect((await scan(cursor)).items.map((item) => item.id)).toEqual(
        batch.items.map((item) => item.id),
      );
      cursor = batch.cursor;
    }
    expect((await scan(cursor)).items).toEqual([]);
  },
);

test("canRead закрывает путь до чтения, в снимке, пробе и при выдаче изменений", async () => {
  source.recursive = true;
  mkdirSync(join(root, "папка"));
  const hidden = "папка/скрытый.csv";
  const visible = "папка/обычный.csv";
  const paths: string[] = [];
  const access = {
    canRead(path: string) {
      paths.push(path);
      return path !== hidden;
    },
    needText: true,
  };
  const base = await scan();
  save(hidden, "закрытые данные");
  save(visible, "строка");
  const preview = await scan(undefined, { ...access, preview: true });
  expect(preview.items).toMatchObject([{ path: visible, text: "строка" }]);
  expect(new Set(paths)).toEqual(new Set([hidden, visible]));
  expect((await scan(undefined, access)).cursor).not.toContain("скрытый");
  const pending = await scan(base.cursor);
  const ready = await scan(pending.cursor, access);
  expect(ready.items).toEqual(preview.items);
  expect(JSON.stringify(ready)).not.toContain("скрытый");
  expect(JSON.stringify(ready)).not.toContain("закрытые данные");
});

test("повторная проверка прав защищает выдачу после чтения и удаление старых версий", async () => {
  save("закрытый.txt", "ничего не выдавать");
  let checks = 0;
  const probe = await scan(undefined, {
    preview: true,
    needText: true,
    canRead: () => ++checks < 3,
  });
  expect(probe.items).toEqual([]);
  source.event = "deleted";
  const base = await scan();
  const noAccess = { canRead: () => false };
  expect((await scan(base.cursor, noAccess)).items).toEqual([]);
  rmSync(join(root, "закрытый.txt"));
  const removed = await scan(base.cursor, noAccess);
  expect(removed.items).toEqual([]);
  expect(removed.cursor).not.toContain("закрытый");
  expect((await scan(removed.cursor)).items).toEqual([]);
});

test("скрытые, служебные пути и файлы с ключами не попадают в снимок и в примеры", async () => {
  source.recursive = true;
  for (const dir of [".git", ".luna", ".ssh", "node_modules", "secret"]) {
    mkdirSync(join(root, dir));
    save(`${dir}/данные.txt`);
  }
  for (const path of [
    ".env",
    ".ENV.dev",
    "КЛЮЧ.pem",
    "credentials.toml",
    "id_ed25519",
    "token.txt",
  ])
    save(path);
  expect((await scan(undefined, { preview: true, needText: true })).items).toEqual([]);
  const baseline = await scan();
  expect(JSON.parse(baseline.cursor).files).toEqual([]);
  save("notes.txt", "api_key = confidential");
  expect(JSON.stringify(await scan(undefined, { preview: true, needText: true }))).not.toContain(
    "confidential",
  );
});

test("отклоняет обход, абсолютные пути и некорректные шаблоны без вывода исходных данных", async () => {
  for (const folder of [
    "../outside",
    "a/../b",
    "a\\..\\b",
    ".luna",
    "/tmp",
    "C:\\Windows",
    "\\\\srv\\share",
    "~",
    "folder:stream",
    "NUL",
    "нет-секретного-пути",
  ]) {
    source.folder = folder;
    const error = await scan(undefined, { preview: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EventProblem);
    expect(String(error)).not.toContain(root);
    expect(String(error)).not.toContain(folder);
  }
  source.folder = ".";
  for (const pattern of ["../*.csv", "a\\*", "x".repeat(129), ".."]) {
    source.pattern = pattern;
    await expect(scan()).rejects.toBeInstanceOf(EventProblem);
  }
});

test("жёсткие ссылки не считаются файлами источника", async () => {
  writeFileSync(join(temp, "снаружи"), "за пределами проекта");
  linkSync(join(temp, "снаружи"), join(root, "внутри.txt"));
  expect((await scan(undefined, { preview: true, needText: true })).items).toEqual([]);
});

test.skipIf(process.platform === "win32")(
  "не переходит по ссылкам, в том числе в компонентах папки",
  async () => {
    mkdirSync(join(temp, "снаружи", "вложенная"), { recursive: true });
    writeFileSync(join(temp, "снаружи", "вложенная", "a.txt"), "закрыто");
    source = { ...source, event: "deleted", recursive: true };
    save("был.txt");
    const base = await scan();
    rmSync(join(root, "был.txt"));
    symlinkSync(join(temp, "снаружи", "вложенная", "a.txt"), join(root, "был.txt"));
    symlinkSync(join(temp, "снаружи"), join(root, "подмена"));
    symlinkSync(root, join(root, "цикл"));
    expect((await scan(base.cursor)).items).toEqual([]);
    expect((await scan(undefined, { preview: true, needText: true })).items).toEqual([]);
    source.folder = "подмена/вложенная";
    await expect(scan()).rejects.toBeInstanceOf(EventProblem);
    source.folder = ".";
    root = join(root, "подмена");
    await expect(scan()).rejects.toBeInstanceOf(EventProblem);
  },
);

test("отмена до старта и во время обхода не раскрывает причину и не даёт частичного снимка", async () => {
  save("a");
  const controller = new AbortController();
  const options = {
    signal: controller.signal,
    canRead: () => {
      controller.abort(new Error("Секретная причина"));
      return true;
    },
  };
  await expect(scan(undefined, options)).rejects.toThrow("Проверка файлов отменена");
  await expect(scan(undefined, options)).rejects.toThrow("Проверка файлов отменена");
});

test("неформатный и большой файл доступны по имени без выдачи части содержимого", async () => {
  save("data.bin", Buffer.from([0, 1, 2]));
  save("таблица.csv", "Город,План,Факт");
  truncateSync(join(root, "таблица.csv"), 1024 * 1024 + 1);
  save("документ.pdf");
  truncateSync(join(root, "документ.pdf"), 8 * 1024 * 1024 + 1);
  const metadata = await scan(undefined, { preview: true });
  expect(metadata.items).toHaveLength(3);
  expect(metadata.detail).toBeUndefined();
  const text = await scan(undefined, { preview: true, needText: true });
  expect(text.items).toEqual(metadata.items);
  expect(text.detail).toContain("только имя");
});

test("D8 извлекает PDF и документы Office из локальных снимков, без данных в cursor", async () => {
  const start = await scan();
  for (const ext of ["pdf", "docx", "xlsx", "pptx"]) {
    const name = `known.${ext}`;
    copyFileSync(join(import.meta.dir, "fixtures/materials", name), join(root, name));
  }
  const pending = await scan(start.cursor, { needText: true });
  expect(pending.items).toEqual([]);
  const ready = await scan(pending.cursor, { needText: true });
  expect(ready.items).toHaveLength(4);
  for (const item of ready.items) expect(item.text).toContain("LUNA_D2_OFFLINE");
  expect(ready.cursor).not.toContain("LUNA_D2_OFFLINE");
  expect((await scan(ready.cursor)).items).toEqual([]);
}, 12_000);

test("удаление в очереди относится к старой версии, даже если путь снова занят", async () => {
  source.event = "deleted";
  const names = ["a", "b", "c", "d", "e", "f", "g"];
  for (const name of names) save(name);
  const start = await scan();
  for (const name of names) rmSync(join(root, name));
  const first = await scan(start.cursor);
  expect(first.items).toHaveLength(5);
  save("f", "другая версия");
  const second = await scan(first.cursor, { canRead: (path) => path !== "g" });
  expect(second.items).toMatchObject([{ path: "f", removed: true }]);
  const stable = await scan(second.cursor);
  expect(stable.items).toEqual([]);
  rmSync(join(root, "f"));
  const removed = await scan(stable.cursor);
  expect(removed.items).toMatchObject([{ path: "f", removed: true }]);
  expect(removed.items[0]?.id).not.toBe(second.items[0]?.id);
});

test("незавершённая запись и переполнение лимита не создают ложных удалений", async () => {
  source = { ...source, event: "deleted", recursive: true };
  save("до.txt");
  const start = await scan();
  save("черновик");
  const pending = await scan(start.cursor);
  rmSync(join(root, "черновик"));
  expect((await scan(pending.cursor)).items).toEqual([]);
  const dir = "д".repeat(55);
  mkdirSync(join(root, dir));
  for (let i = 0; i < 850; i++) save(join(dir, String(i)));
  await expect(scan(start.cursor)).rejects.toThrow("Список файлов слишком велик");
  rmSync(join(root, dir), { recursive: true });
  expect(await scan(start.cursor)).toEqual(start);
});

test("готовый остаток имеет приоритет перед новыми файлами в начале алфавита", async () => {
  const start = await scan();
  for (let i = 0; i < 6; i++) save(`z${i}`);
  const pending = await scan(start.cursor);
  for (let i = 0; i < 5; i++) save(`a${i}`);
  const first = await scan(pending.cursor);
  expect(first.items).toHaveLength(5);
  const second = await scan(first.cursor);
  expect(second.items.map((item) => item.path)).toEqual(["z5", "a0", "a1", "a2", "a3"]);
  const last = await scan(second.cursor);
  expect(last.items.map((item) => item.path)).toEqual(["a4"]);
  expect((await scan(last.cursor)).items).toEqual([]);
});

test("повреждённый UTF-16 остаётся доступен по имени и не блокирует другие файлы", async () => {
  const start = await scan();
  save("a.txt", Buffer.from([0xff, 0xfe, 0x61]));
  save("b.txt", Buffer.from([0xfe, 0xff, 0xd8, 0x00]));
  save("c.txt", "образец");
  const pending = await scan(start.cursor);
  const ready = await scan(pending.cursor, { needText: true });
  expect(ready.items.map(({ path, text }) => [path, text])).toEqual([
    ["a.txt", undefined],
    ["b.txt", undefined],
    ["c.txt", "образец"],
  ]);
  expect(ready.detail).toContain("только имя");
  expect((await scan(ready.cursor, { needText: true })).items).toEqual([]);
});

test("проба удаления, как и само удаление, проверяет только имя", async () => {
  source.event = "deleted";
  save("sample.txt", "слово только в содержимом");
  const start = await scan();
  const preview = await scan(start.cursor, { preview: true, needText: true });
  expect(preview.items).toMatchObject([{ path: "sample.txt" }]);
  expect(preview.items[0]).not.toHaveProperty("text");
  expect(preview.cursor).toBe(start.cursor);
  rmSync(join(root, "sample.txt"));
  const removed = await scan(start.cursor, { needText: true });
  expect(removed.items).toMatchObject([{ path: "sample.txt", removed: true }]);
  expect(removed.items[0]).not.toHaveProperty("text");
});

test.skipIf(process.platform === "win32")("chmod не считается записью файла", async () => {
  save("mode.txt", "данные");
  const start = await scan();
  chmodSync(join(root, "mode.txt"), 0o700);
  const after = await scan(start.cursor);
  expect((await scan(after.cursor)).items).toEqual([]);
  save("mode.txt", "другие данные");
  const pending = await scan(after.cursor);
  expect((await scan(pending.cursor)).items).toMatchObject([{ path: "mode.txt" }]);
});

test("изменения старых файлов не переполняют снимок правила created", async () => {
  source.event = "created";
  const names = Array.from(
    { length: 1000 },
    (_, i) => `${"a".repeat(67)}${String(i).padStart(4, "0")}.csv`,
  );
  for (const name of names) save(name, "1");
  const start = await scan();
  for (const name of names) save(name, "22");
  save("new.csv");
  const pending = await scan(start.cursor);
  expect(Buffer.byteLength(pending.cursor)).toBeLessThanOrEqual(128 * 1024);
  const ready = await scan(pending.cursor);
  expect(ready.items).toMatchObject([{ path: "new.csv" }]);
}, 12_000);

test.each(["created", "written"] as const)(
  "%s не выдаёт восстановление доступа за создание файла",
  async (event) => {
    source.event = event;
    save("скрытый.txt");
    const start = await scan();
    save("закрытый.txt");
    const deny = { canRead: () => false };
    const hidden = await scan(start.cursor, deny);
    const again = await scan(hidden.cursor, deny);
    for (const result of [hidden, again]) {
      expect(result.items).toEqual([]);
      expect(result.cursor).not.toContain("скрытый");
      expect(result.cursor).not.toContain("закрытый");
    }
    save("доступный.txt");
    const restored = await scan(again.cursor);
    expect(restored.items).toEqual([]);
    const ready = await scan(restored.cursor);
    expect(ready.items.map((item) => item.path)).toEqual(["доступный.txt"]);
    rmSync(join(root, "скрытый.txt"));
    const gone = await scan(ready.cursor);
    save("скрытый.txt", "создан заново");
    const pending = await scan(gone.cursor);
    expect((await scan(pending.cursor)).items).toMatchObject([{ path: "скрытый.txt" }]);
  },
);

test.each(["created", "changed", "written"] as const)(
  "%s сохраняет готовые события по имени при исчезновении и замене файлов за границей порции",
  async (event) => {
    source.event = event;
    const names = Array.from({ length: 13 }, (_, i) => String(i).padStart(2, "0"));
    if (event === "changed") for (const name of names) save(name, "до");
    const start = await scan();
    for (const name of names) save(name, "исходное");
    const pending = await scan(start.cursor);
    const first = await scan(pending.cursor, { needText: true });
    expect(first.items.map((item) => item.path)).toEqual(names.slice(0, 5));
    rmSync(join(root, "05"));
    save("06", "новая версия");
    rmSync(join(root, "10"));
    save("11", "ещё одна версия");
    const access = { canRead: (path: string) => path !== "12", needText: true };
    const second = await scan(first.cursor, access);
    expect(second.items.map(({ path, text }) => [path, text])).toEqual([
      ["05", undefined],
      ["06", undefined],
      ["07", "исходное"],
      ["08", "исходное"],
      ["09", "исходное"],
    ]);
    expect(second.cursor).not.toContain('"12"');
    const third = await scan(second.cursor, access);
    const expected: [string, string | undefined][] = [
      ["10", undefined],
      ["11", undefined],
    ];
    if (event !== "created") expected.push(["06", "новая версия"], ["11", "ещё одна версия"]);
    expect(third.items.map(({ path, text }) => [path, text])).toEqual(expected);
    if (event !== "created") expect(third.items[1]?.id).not.toBe(third.items[3]?.id);
    expect((await scan(third.cursor)).items).toEqual([]);
  },
);

test("при отзыве прав во время проверки имя исчезает из выдачи и снимка одновременно", async () => {
  const start = await scan();
  save("закрыто.txt", "пример");
  const pending = await scan(start.cursor);
  for (let revokeAt = 1; revokeAt <= 6; revokeAt++) {
    let checks = 0;
    const result = await scan(pending.cursor, {
      needText: true,
      canRead: () => ++checks < revokeAt,
    });
    if (checks < revokeAt) {
      expect(result.items).toMatchObject([{ path: "закрыто.txt", text: "пример" }]);
    } else {
      expect(result.items).toEqual([]);
      expect(result.cursor).not.toContain("закрыто.txt");
      const restored = await scan(result.cursor);
      expect((await scan(restored.cursor)).items).toEqual([]);
    }
  }
});

test("переход со снимка v1 сохраняет ожидающую запись и не повторяет остальные", async () => {
  save("existing");
  save("pending");
  const { scope } = JSON.parse((await scan()).cursor);
  function oldId(path: string) {
    const { dev, ino, size, mtimeMs, ctimeMs } = statSync(join(root, path));
    return createHash("sha256")
      .update(JSON.stringify([path, dev, ino, size, mtimeMs, ctimeMs]))
      .digest("base64url");
  }
  const cursor = JSON.stringify({
    v: 1,
    scope,
    files: [
      ["existing", oldId("existing")],
      ["pending", oldId("pending"), "created"],
    ],
  });
  save("new");
  const first = await scan(cursor, { needText: true });
  expect(first.items.map((item) => item.path)).toEqual(["pending"]);
  expect(first.items[0]?.text).toBe("Данные");
  const second = await scan(first.cursor);
  expect(second.items.map((item) => item.path)).toEqual(["new"]);
  expect((await scan(second.cursor)).items).toEqual([]);
});
