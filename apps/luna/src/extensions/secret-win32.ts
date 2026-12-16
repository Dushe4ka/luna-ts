import { dlopen, ptr, toBuffer } from "bun:ffi";
import { win32 } from "node:path";

const CRYPTPROTECT_UI_FORBIDDEN = 1;
const crypt = {
  args: ["ptr", "ptr", "ptr", "ptr", "ptr", "u32", "ptr"],
  returns: "i32",
} as const;

type Crypt = (
  input: Buffer,
  description: null,
  entropy: null,
  reserved: null,
  prompt: null,
  flags: number,
  output: Buffer,
) => number;

export interface DpapiApi {
  CryptProtectData: Crypt;
  CryptUnprotectData: Crypt;
  LocalFree(address: bigint): number | bigint | null;
}

function withDpapi(use: (api: DpapiApi) => string): string {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !root ||
    !/^[a-z]:[\\/]/i.test(root)
  )
    throw new Error("DPAPI недоступен.");

  const system = win32.join(root, "System32");
  const kernel = dlopen(win32.join(system, "kernel32.dll"), {
    LocalFree: { args: ["ptr"], returns: "ptr" },
  });
  try {
    const library = dlopen(win32.join(system, "crypt32.dll"), {
      CryptProtectData: crypt,
      CryptUnprotectData: crypt,
    });
    try {
      return use({ ...library.symbols, LocalFree: kernel.symbols.LocalFree });
    } finally {
      library.close();
    }
  } finally {
    kernel.close();
  }
}

function transform(api: DpapiApi, encrypt: boolean, data: Buffer, length: number): string {
  // DATA_BLOB на Win64: DWORD cbData, 4 байта выравнивания, BYTE* pbData.
  const input = Buffer.alloc(16);
  input.writeUInt32LE(length, 0);
  input.writeBigUInt64LE(BigInt(ptr(data)), 8);
  const output = Buffer.alloc(16);
  const call = encrypt ? api.CryptProtectData : api.CryptUnprotectData;
  let bytes: Buffer | undefined;
  let result = "";
  let freeError: number | bigint | null = null;
  try {
    if (!call(input, null, null, null, null, CRYPTPROTECT_UI_FORBIDDEN, output))
      throw new Error("Ошибка DPAPI.");
    const size = output.readUInt32LE(0);
    const address = output.readBigUInt64LE(8);
    if ((encrypt && !size) || (size && !address)) throw new Error("Нет данных DPAPI.");
    if (size) {
      bytes = toBuffer(address, 0, size);
      result = encrypt
        ? bytes.toString("base64")
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    }
  } finally {
    bytes?.fill(0);
    const address = output.readBigUInt64LE(8);
    if (address) freeError = api.LocalFree(address);
  }
  if (freeError) throw new Error("Ошибка LocalFree.");
  return result;
}

export function dpapiSecrets(run: typeof withDpapi) {
  function convert(value: string, encrypt: boolean): string {
    try {
      const data = Buffer.from(value, encrypt ? "utf8" : "base64");
      if (!encrypt && (!value || data.toString("base64") !== value))
        throw new Error("Некорректный base64.");
      // ptr требует непустой буфер даже при cbData = 0.
      const storage = data.length ? data : Buffer.alloc(1);
      try {
        return run((api) => transform(api, encrypt, storage, data.length));
      } finally {
        // Держим буфер живым до возврата из FFI и затираем открытый текст.
        storage.fill(0);
      }
    } catch {
      throw new Error(
        encrypt
          ? "DPAPI: не удалось зашифровать секрет."
          : "DPAPI: не удалось расшифровать секрет.",
      );
    }
  }

  return {
    protect: (value: string) => convert(value, true),
    unprotect: (value: string) => convert(value, false),
  };
}

export const { protect, unprotect } = dpapiSecrets(withDpapi);
