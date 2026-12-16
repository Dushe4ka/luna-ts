import { expect, test } from "bun:test";
import { applyPath } from "../src/cli/path.ts";
import { pathRegistry, type RegistryApi } from "../src/cli/path-win32.ts";
import { main } from "../src/cli.ts";

const dir = "C:\\Мои программы & тест!\\Luna\\resources\\luna";
const exe = `${dir}\\luna.exe`;

function fixture(initial: string, kind: number | null = 2, failWrite = false) {
  const value = { raw: initial, kind, notify: 1n, missingKey: false, readError: 0 };
  const messages: string[] = [];
  let writes = 0;
  const deps = {
    env: { PATH: "MACHINE" },
    cwd: ".",
    out: (s: string) => messages.push(s),
    err: (s: string) => messages.push(s),
  };
  const log: string[] = [];
  const handle = 0x123456789abcdef0n;
  const wide = (s: string) => Buffer.from(`${s}\0`, "utf16le");
  function open(root: bigint, name: Buffer, access: number, key: BigUint64Array) {
    expect(root).toBe(0xffffffff80000001n);
    expect(name).toEqual(wide("Environment"));
    expect(key.byteLength).toBe(8);
    log.push(`open ${access}`);
    if (value.missingKey) return 2;
    key[0] = handle;
    return 0;
  }
  const api: RegistryApi = {
    RegOpenKeyExW: (root, name, _, access, key) => open(root, name, access, key),
    RegCreateKeyExW(root, name, _, _cls, _opts, access, _sec, key) {
      log.push("create");
      value.missingKey = false;
      return open(root, name, access, key);
    },
    RegQueryValueExW(key, name, _, type, data, size) {
      expect(key).toBe(handle);
      expect(name).toEqual(wide("Path"));
      log.push("query");
      if (value.readError) return value.readError;
      if (value.kind === null) return 2;
      const bytes = wide(value.raw);
      if (bytes.length > Number(size[0])) return 234;
      type[0] = value.kind;
      size[0] = bytes.copy(data);
      return 0;
    },
    RegSetValueExW(key, name, _, type, data, size) {
      expect(key).toBe(handle);
      expect(name).toEqual(wide("Path"));
      expect(size).toBe(data.length);
      expect(data.readUInt16LE(size - 2)).toBe(0);
      if (failWrite) return 5;
      value.raw = data.toString("utf16le", 0, size - 2);
      value.kind = type;
      log.push("set");
      writes++;
      return 0;
    },
    RegDeleteValueW(key, name) {
      expect(key).toBe(handle);
      expect(name).toEqual(wide("Path"));
      value.kind = null;
      value.raw = "";
      log.push("delete");
      writes++;
      return 0;
    },
    RegCloseKey(key) {
      expect(key).toBe(handle);
      log.push("close");
      return 0;
    },
  };
  const registry = pathRegistry(api, (hwnd, msg, w, data, flags, timeout, result) => {
    expect([hwnd, msg, w, data, flags, timeout, result.byteLength]).toEqual([
      65535n,
      26,
      0n,
      wide("Environment"),
      2,
      1000,
      8,
    ]);
    log.push("notify");
    return value.notify;
  });
  return {
    deps,
    messages,
    log,
    value,
    registry,
    state: () => ({ raw: value.raw, writes }),
    call: (action: Parameters<typeof applyPath>[0], file = exe) =>
      applyPath(action, file, deps, registry),
  };
}

test("path: справка, ошибки аргументов и отказ в dev без доступа к реестру", async () => {
  const { deps, messages } = fixture("");
  expect(await main(["path", "--help"], deps)).toBe(0);
  expect(messages[0]).toContain("add,remove,status");
  expect(await main(["path", "add", "extra"], deps)).toBe(2);
  expect(await main(["path", "add"], deps)).toBe(1);
});

test("своя CLI первая, сохраняются другие установки, переменные и пустые сегменты", async () => {
  const other = "%USERPROFILE%\\bin;;C:\\old\\Luna; C:\\Tools ;";
  const f = fixture(`${other}"${dir.toUpperCase()}\\";${dir.replaceAll("\\", "/")};`);
  expect(await f.call("status")).toBe(0);
  expect(f.state().writes).toBe(0);
  expect(await f.call("add")).toBe(0);
  expect(await f.call("add")).toBe(0);
  expect(f.state()).toEqual({ raw: `${dir};${other}`, writes: 1 });
  expect(await f.call("remove")).toBe(0);
  expect(await f.call("remove")).toBe(0);
  expect(f.state()).toEqual({ raw: other, writes: 2 });
});

test("пустой PATH и отказ от неоднозначного пути", async () => {
  const f = fixture("", null);
  expect(await f.call("add", "C:\\a;b\\luna.exe")).toBe(1);
  expect(await f.call("add")).toBe(0);
  expect(f.state()).toEqual({ raw: dir, writes: 1 });
  expect(await f.call("remove")).toBe(0);
  expect(f.state()).toEqual({ raw: "", writes: 2 });
});

test("неизвестный тип реестра и ошибка записи не приводят к сообщению об успехе", async () => {
  const raw = "%TOOLS%\\bin";
  const unsupported = fixture(raw, 7);
  expect(await unsupported.call("add")).toBe(1);
  expect(unsupported.messages.join("")).toContain("Не удалось прочитать");
  expect(unsupported.state()).toEqual({ raw, writes: 0 });
  const failed = fixture(raw, 1, true);
  expect(await failed.call("add")).toBe(1);
  expect(failed.messages.join("")).toContain("Ошибка WinAPI");
  expect(failed.state()).toEqual({ raw, writes: 0 });
});

test("status и повторный add запрашивают только KEY_QUERY_VALUE", async () => {
  const f = fixture(dir);
  expect(await f.call("status")).toBe(0);
  expect(f.messages[0]).toContain("позиция 1");
  expect(await f.call("add")).toBe(0);
  expect(f.log).toEqual(["open 1", "query", "close", "open 1", "query", "close"]);
});

test("отсутствующий ключ создаётся только для записи, уведомление после закрытия", async () => {
  const f = fixture("", null);
  f.value.missingKey = true;
  expect(await f.call("remove")).toBe(0);
  expect(f.log).toEqual(["open 1"]);
  expect(await f.call("add")).toBe(0);
  expect(f.value.kind).toBe(2);
  expect(f.log.slice(2)).toEqual(["create", "open 3", "query", "set", "close", "notify"]);
  expect(await f.call("remove")).toBe(0);
  expect(f.value.kind).toBeNull();
  expect(f.log.slice(-3)).toEqual(["delete", "close", "notify"]);
});

test("изменение текста, типа или появление значения отменяет запись", async () => {
  for (const kind of [null, 1, 2]) {
    const f = fixture("", kind);
    const read = f.registry.read;
    f.registry.read = () => {
      const before = read();
      if (kind === 2) f.value.raw = "C:\\new";
      else f.value.kind = 2;
      return before;
    };
    expect(await f.call("add")).toBe(1);
    expect(f.messages[0]).toContain("изменился");
    expect(f.log.slice(-3)).toEqual(["open 3", "query", "close"]);
    expect(f.state().writes).toBe(0);
  }
});

test("REG_SZ сохраняет буквальный %VAR%, сбой рассылки не отменяет запись", async () => {
  const file = "C:\\%TOOLS%\\luna.exe";
  for (const kind of [null, 2]) {
    const f = fixture("", kind);
    expect(await f.call("add", file)).toBe(1);
    expect(f.state().writes).toBe(0);
  }
  const f = fixture("", 1);
  f.value.notify = 0n;
  expect(await f.call("add", file)).toBe(0);
  expect(f.value.kind).toBe(1);
  expect(f.value.raw).toBe("C:\\%TOOLS%");
  expect(f.messages.join("")).toContain("Выйдите из Windows");
});

test("ошибка чтения, встроенный NUL и превышение длины исключают запись", async () => {
  for (const raw of ["", "a\0b", "x".repeat(32766 - dir.length)]) {
    const f = fixture(raw);
    if (!raw) f.value.readError = 5;
    expect(await f.call("add")).toBe(1);
    expect(f.log).toEqual(["open 1", "query", "close"]);
  }
});
