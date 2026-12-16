import { win32 } from "node:path";

// Win64: HKEY — дескриптор, не адрес памяти. В winreg.h LONG расширяется со знаком.
const HKCU = 0xffffffff80000001n;
const KEY_QUERY_VALUE = 1;
const KEY_SET_VALUE = 2;
const ERROR_FILE_NOT_FOUND = 2;
export const REG_SZ = 1;
const REG_EXPAND_SZ = 2;
const HWND_BROADCAST = 0xffffn;
const WM_SETTINGCHANGE = 0x001a;
const SMTO_ABORTIFHUNG = 2;

const wide = (s: string) => Buffer.from(`${s}\0`, "utf16le");
const environment = wide("Environment");
const path = wide("Path");

export interface RegistryApi {
  RegOpenKeyExW(
    root: bigint,
    name: Buffer,
    options: number,
    access: number,
    key: BigUint64Array,
  ): number;
  RegCreateKeyExW(
    root: bigint,
    name: Buffer,
    reserved: number,
    cls: null,
    options: number,
    access: number,
    security: null,
    key: BigUint64Array,
    disposition: null,
  ): number;
  RegQueryValueExW(
    key: bigint,
    name: Buffer,
    reserved: null,
    type: Uint32Array,
    data: Buffer,
    size: Uint32Array,
  ): number;
  RegSetValueExW(
    key: bigint,
    name: Buffer,
    reserved: number,
    type: number,
    data: Buffer,
    size: number,
  ): number;
  RegDeleteValueW(key: bigint, name: Buffer): number;
  RegCloseKey(key: bigint): number;
}

type Send = (
  hwnd: bigint,
  msg: number,
  w: bigint,
  l: Buffer,
  flags: number,
  timeout: number,
  result: BigUint64Array,
) => bigint;

export async function openRegistry(root: string | undefined) {
  if (!root || !win32.isAbsolute(root)) throw new Error("Не найден SystemRoot.");
  const system = win32.join(root, "System32");
  const { dlopen } = await import("bun:ffi");
  const lib = dlopen(win32.join(system, "advapi32.dll"), {
    RegOpenKeyExW: { args: ["u64", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    RegCreateKeyExW: {
      args: ["u64", "ptr", "u32", "ptr", "u32", "u32", "ptr", "ptr", "ptr"],
      returns: "i32",
    },
    RegQueryValueExW: { args: ["u64", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    RegSetValueExW: { args: ["u64", "ptr", "u32", "u32", "ptr", "u32"], returns: "i32" },
    RegDeleteValueW: { args: ["u64", "ptr"], returns: "i32" },
    RegCloseKey: { args: ["u64"], returns: "i32" },
  });
  return {
    ...pathRegistry(lib.symbols, (...args) => {
      const user = dlopen(win32.join(system, "user32.dll"), {
        SendMessageTimeoutW: {
          args: ["u64", "u32", "u64", "ptr", "u32", "u32", "ptr"],
          returns: "i64",
        },
      });
      try {
        return user.symbols.SendMessageTimeoutW(...args);
      } finally {
        user.close();
      }
    }),
    close: () => lib.close(),
  };
}

function check(code: number) {
  if (code !== 0) throw new Error(`Ошибка WinAPI (${code}). Проверьте luna path status.`);
}

const missing = { type: null, raw: "" };
type Snapshot = { type: number | null; raw: string };

export function pathRegistry(api: RegistryApi, send: Send) {
  function query(key: bigint): Snapshot {
    // Один запрос для типа и данных без раскрытия %VAR%. Сохраняем прежний
    // предел чтения (~128 КБ base64). При ERROR_MORE_DATA запись запрещена.
    const data = Buffer.alloc(96000);
    const size = new Uint32Array([data.length]);
    const type = new Uint32Array(1);
    const code = api.RegQueryValueExW(key, path, null, type, data, size);
    if (code === ERROR_FILE_NOT_FOUND) return missing;
    check(code);
    const bytes = size[0] ?? 0;
    const kind = type[0];
    if ((kind !== REG_SZ && kind !== REG_EXPAND_SZ) || bytes % 2 || bytes > data.length)
      throw new Error("Не удалось прочитать пользовательский PATH.");
    // RegQueryValueExW не гарантирует завершающий NUL.
    const raw = data.toString("utf16le", 0, bytes).replace(/\0$/, "");
    if (raw.includes("\0")) throw new Error("Повреждён пользовательский PATH.");
    return { type: kind, raw };
  }

  function read(): Snapshot {
    const key = new BigUint64Array(1);
    const code = api.RegOpenKeyExW(HKCU, environment, 0, KEY_QUERY_VALUE, key);
    if (code === ERROR_FILE_NOT_FOUND) return missing;
    check(code);
    const handle = key[0];
    if (!handle) throw new Error("Не удалось открыть раздел реестра.");
    try {
      return query(handle);
    } finally {
      check(api.RegCloseKey(handle));
    }
  }

  function write(before: Snapshot, next: string) {
    const key = new BigUint64Array(1);
    const access = KEY_QUERY_VALUE | KEY_SET_VALUE;
    const data = wide(next);
    check(
      before.type === null
        ? api.RegCreateKeyExW(HKCU, environment, 0, null, 0, access, null, key, null)
        : api.RegOpenKeyExW(HKCU, environment, 0, access, key),
    );
    const handle = key[0];
    if (!handle) throw new Error("Не удалось открыть раздел реестра.");
    try {
      const current = query(handle);
      if (current.type !== before.type || current.raw !== before.raw)
        throw new Error("Пользовательский PATH изменился. Повторите команду.");
      check(
        next
          ? api.RegSetValueExW(handle, path, 0, before.type ?? REG_EXPAND_SZ, data, data.length)
          : api.RegDeleteValueW(handle, path),
      );
    } finally {
      check(api.RegCloseKey(handle));
    }
    try {
      return (
        send(
          HWND_BROADCAST,
          WM_SETTINGCHANGE,
          0n,
          environment,
          SMTO_ABORTIFHUNG,
          1000,
          new BigUint64Array(1),
        ) !== 0n
      );
    } catch {
      return false;
    }
  }
  return { read, write };
}
