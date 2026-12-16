import { ptr, toBuffer } from "bun:ffi";
import { expect, test } from "bun:test";
import { type DpapiApi, dpapiSecrets, protect, unprotect } from "../src/extensions/secret-win32.ts";

const windows = process.platform === "win32" && process.arch === "x64";
const secret = "\uFEFFТест\0🌙";
const cipher = Buffer.from([0, 255, 1, 0, 128]);
const encoded = cipher.toString("base64");

function fixture(ok = 1) {
  const calls: string[] = [];
  let allocation = Buffer.alloc(0);
  function operation(name: string, expected: Buffer, result: Buffer): DpapiApi["CryptProtectData"] {
    return (input, description, entropy, reserved, prompt, flags, output) => {
      calls.push(name);
      expect([description, entropy, reserved, prompt, flags]).toEqual([null, null, null, null, 1]);
      expect(input.length).toBe(16);
      expect(input.readUInt32LE(0)).toBe(expected.length);
      expect(input.readUInt32LE(4)).toBe(0);
      const address = input.readBigUInt64LE(8);
      expect(address).not.toBe(0n);
      if (expected.length) expect(toBuffer(address, 0, expected.length)).toEqual(expected);
      expect(output).toEqual(Buffer.alloc(16));
      allocation = Buffer.from(result);
      output.writeUInt32LE(result.length, 0);
      if (result.length) output.writeBigUInt64LE(BigInt(ptr(allocation)), 8);
      return ok;
    };
  }
  const api: DpapiApi = {
    CryptProtectData: operation("protect", Buffer.from(secret), cipher),
    CryptUnprotectData: operation("unprotect", cipher, Buffer.from(secret)),
    LocalFree(address) {
      expect(address).toBe(BigInt(ptr(allocation)));
      if (ok) expect(allocation).toEqual(Buffer.alloc(allocation.length));
      calls.push("free");
      return null;
    },
  };
  const secrets = dpapiSecrets((use) => {
    calls.push("open");
    return use(api);
  });
  return { ...secrets, calls, api, operation };
}

test("DPAPI: ленивое открытие, Win64 DATA_BLOB, только UI_FORBIDDEN, UTF-8 и base64", () => {
  const fake = fixture();
  expect(fake.calls).toEqual([]);
  expect(fake.protect(secret)).toBe(encoded);
  expect(fake.unprotect(encoded)).toBe(secret);
  expect(fake.calls).toEqual(["open", "protect", "free", "open", "unprotect", "free"]);
});

test("DPAPI: пустая строка тоже шифруется, пустой шифротекст недопустим", () => {
  const fake = fixture();
  const empty = Buffer.alloc(0);
  fake.api.CryptProtectData = fake.operation("protect", empty, cipher);
  fake.api.CryptUnprotectData = fake.operation("unprotect", cipher, empty);
  expect(fake.unprotect(fake.protect(""))).toBe("");
  expect(fake.calls).toEqual(["open", "protect", "free", "open", "unprotect"]);
  fake.api.CryptProtectData = fake.operation("empty", empty, empty);
  expect(() => fake.protect("")).toThrow(/DPAPI/);
});

test("DPAPI: ошибка освобождения памяти не считается успехом", () => {
  const fake = fixture();
  fake.api.LocalFree = (address) => address;
  expect(() => fake.protect(secret)).toThrow(/^DPAPI: не удалось зашифровать секрет\.$/);
});

test("DPAPI: отказ WinAPI не возвращает секрет и не теряет выделенную память", () => {
  const fake = fixture(0);
  expect(() => fake.protect(secret)).toThrow(/^DPAPI: не удалось зашифровать секрет\.$/);
  expect(() => fake.unprotect(encoded)).toThrow(/^DPAPI: не удалось расшифровать секрет\.$/);
  expect(fake.calls).toEqual(["open", "protect", "free", "open", "unprotect", "free"]);
});

test("DPAPI: ошибки загрузки и FFI не раскрывают входные данные", () => {
  const fail = () => {
    throw new Error(secret + encoded);
  };
  const fake = fixture();
  fake.api.CryptUnprotectData = fail;
  expect(() => dpapiSecrets(fail).protect(secret)).toThrow(
    /^DPAPI: не удалось зашифровать секрет\.$/,
  );
  expect(() => fake.unprotect(encoded)).toThrow(/^DPAPI: не удалось расшифровать секрет\.$/);
});

test("DPAPI: некорректный base64 отклоняется до FFI, повреждённый UTF-8 освобождается", () => {
  const fake = fixture();
  for (const value of ["", secret, `${encoded}!`, "YQ"]) {
    expect(() => fake.unprotect(value)).toThrow(/DPAPI/);
  }
  expect(fake.calls).toEqual([]);
  fake.api.CryptUnprotectData = fake.operation("invalid", cipher, Buffer.from([255]));
  expect(() => fake.unprotect(encoded)).toThrow(/DPAPI/);
  expect(fake.calls).toEqual(["open", "invalid", "free"]);
});

test.skipIf(windows)("DPAPI: вне Windows x64 нет запасного способа хранения", () => {
  expect(() => protect(secret)).toThrow(/DPAPI/);
  expect(() => unprotect(encoded)).toThrow(/DPAPI/);
});

test.skipIf(!windows)("DPAPI: Windows x64, roundtrip текущего пользователя", () => {
  for (const value of ["", "synthetic-test-value", secret]) {
    const encrypted = protect(value);
    expect(encrypted).not.toBe(value);
    expect(unprotect(encrypted)).toBe(value);
  }
  expect(() => unprotect(encoded)).toThrow(/DPAPI/);
});
