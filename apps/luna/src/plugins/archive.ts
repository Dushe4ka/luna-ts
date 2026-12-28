import { dlopen, ptr } from "bun:ffi";
import { type BigIntStats, constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { Inflate } from "fflate";
import { check as requireStore } from "./store.ts";

export type ReadonlyPackage = ReadonlyMap<string, Uint8Array>;
const MIB = 1024 * 1024;
const MAX_ZIP = 64 * MIB;
const MAX_TOTAL = 256 * MIB;
const MAX_ENTRIES = 4096;
const skipped = new WeakMap<ReadonlyPackage, string[]>();

export function skippedPaths(tree: ReadonlyPackage): readonly string[] {
  return skipped.get(tree) ?? [];
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Недопустимый пакет, повреждённый ZIP или превышен лимит.");
}

export function packagePath(raw: string): string {
  const path = raw.replaceAll("\\", "/");
  const parts = path.split("/");
  check(path.length <= 2048 && parts.length <= 32);
  for (const part of parts) {
    check(
      part.length > 0 &&
        part.length <= 255 &&
        !/[<>:"|?*\p{Cc}\p{Cs}]/u.test(part) &&
        !/[. ]$/.test(part) &&
        !/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part),
    );
  }
  return path;
}

function sensitive(path: string) {
  return path
    .split("/")
    .some((name) =>
      /^(?:\.git|\.ssh|\.gnupg|\.env(?:$|[.-].*)|\.?credentials?(?:$|[._-].*)|id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\..*)|.*\.(?:pem|key|p12|pfx|ppk)|\.npmrc|\.netrc)$/i.test(
        name,
      ),
    );
}
function limit(path: string) {
  return /(?:^|\/)(?:plugin\.json|\.?mcp\.json|\.app\.json|hooks\.json|skill\.md)$/i.test(path)
    ? MIB
    : MAX_TOTAL;
}

/** Один реестр для явных и подразумеваемых каталогов, в том числе пропущенных. */
class Snapshot {
  readonly files = new Map<string, Uint8Array>();
  private omissions: string[] = [];
  private names = new Map<string, { path: string; dir: boolean; explicit: boolean }>();

  private total = 0;
  register(raw: string, dir: boolean, size: number) {
    const path = packagePath(raw);

    this.total += size;
    requireStore(size <= limit(path) && this.total <= MAX_TOTAL, 413);
    let prefix = "";
    for (const part of path.split("/")) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const key = prefix.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
      const explicit = prefix === path;
      const prev = this.names.get(key);
      if (prev) {
        check(prev.path === prefix && prev.dir && (!explicit || (dir && !prev.explicit)));
        if (explicit) prev.explicit = true;
      } else {
        requireStore(this.names.size < MAX_ENTRIES, 413);
        this.names.set(key, { path: prefix, dir: !explicit || dir, explicit });
      }
    }
    if (sensitive(path)) {
      this.omissions.push(path);
      return;
    }
    return path;
  }
  async add(path: string, data: Uint8Array, signal: AbortSignal) {
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    for (let i = 0; i < data.length; i += MIB) {
      if (i) await yieldLoop();
      signal.throwIfAborted();
      const chunk = buffer.subarray(i, i + MIB + 64);
      if (chunk.includes("PRIVATE KEY-----") || chunk.includes("PuTTY-User-Key-File-")) {
        this.omissions.push(path);
        return;
      }
    }
    this.files.set(path, data);
  }
  finish(unwrap = false): ReadonlyPackage {
    const first = this.files.keys().next().value?.split("/")[0];
    const prefix = `${first}/`;
    if (
      unwrap &&
      first &&
      !["skills", ".codex-plugin", ".claude-plugin", "commands", "hooks", "agents"].includes(
        first,
      ) &&
      [...this.files.keys()].every((name) => name.startsWith(prefix))
    ) {
      const entries = [...this.files];
      this.files.clear();
      for (const [name, data] of entries) this.files.set(name.slice(prefix.length), data);
      this.omissions = this.omissions.map((path) =>
        path.startsWith(prefix) ? path.slice(prefix.length) : path,
      );
    }
    skipped.set(this.files, this.omissions.sort());
    return this.files;
  }
}

function sameFile(before: Stats, after: Stats) {
  check(
    before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size &&
      before.ctimeMs === after.ctimeMs,
  );
}

export type ExpectedSource = {
  path: string;
  kind: "folder" | "zip" | "mcp" | "catalog";
  identity: string;
};
export function sourceIdentity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}
function matchSource(stat: BigIntStats, expected: ExpectedSource) {
  requireStore(
    (expected.kind === "folder" ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) &&
      sourceIdentity(stat) === expected.identity,
    409,
  );
}
async function readFile(
  path: string,
  stat: Stats,
  max: number,
  signal: AbortSignal,
  expected?: ExpectedSource,
) {
  signal.throwIfAborted();
  check(stat.isFile() && stat.nlink === 1 && stat.size <= max);
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (expected) matchSource(await file.stat({ bigint: true }), expected);
    sameFile(stat, await file.stat());
    const bytes = new Uint8Array(stat.size);
    for (let offset = 0; offset < bytes.length; ) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(MIB, bytes.length - offset),
        offset,
      );
      check(bytesRead > 0);
      offset += bytesRead;
    }
    if (expected) matchSource(await file.stat({ bigint: true }), expected);
    sameFile(stat, await file.stat());
    signal.throwIfAborted();
    return bytes;
  } finally {
    await file.close();
  }
}

// lstat распознаёт junction и symlink, но не все Windows reparse tags.
const win32 =
  process.platform === "win32"
    ? dlopen("kernel32.dll", {
        GetFileAttributesW: { args: ["ptr"], returns: "u32" },
      })
    : null;

async function checkedStat(path: string) {
  if (win32) {
    const name = Buffer.from(`${path}\0`, "utf16le");
    const attrs = win32.symbols.GetFileAttributesW(ptr(name));
    check(attrs !== 0xffffffff && !(attrs & 0x400));
  }
  const stat = await lstat(path);
  check(stat.isDirectory() || (stat.isFile() && stat.nlink === 1));
  return stat;
}

export async function sourcePath(path: string, signal: AbortSignal) {
  check(path.length > 0 && !/^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(path));
  const absolute = resolve(path);
  const parents: string[] = [];
  for (let dir = dirname(absolute); dir !== dirname(dir); dir = dirname(dir)) parents.push(dir);
  for (const dir of parents.reverse()) {
    signal.throwIfAborted();
    // Стандартные системные ссылки macOS, включая путь os.tmpdir().
    if (
      process.platform === "darwin" &&
      ["/tmp", "/var", "/etc"].includes(dir) &&
      (await realpath(dir)) === `/private${dir}`
    )
      continue;
    check((await checkedStat(dir)).isDirectory());
  }
  return absolute;
}

// Две операции чтения максимум. Не ставим в очередь входные ZIP.
let reading = 0;
async function limitedRead(read: () => Promise<ReadonlyPackage>) {
  requireStore(reading < 2, 413);
  reading++;
  try {
    return await read();
  } finally {
    reading--;
  }
}
export async function readPackage(
  path: string,
  signal: AbortSignal,
  expected?: ExpectedSource | (() => void),
): Promise<ReadonlyPackage> {
  try {
    return await limitedRead(async () => {
      if (typeof expected !== "function") return readLocal(path, signal, expected);
      const source = await sourcePath(path, signal);
      const stat = await lstat(source, { bigint: true });
      expected();
      const result = await readLocal(source, signal, {
        path: source,
        identity: sourceIdentity(stat),
        kind: stat.isDirectory() ? "folder" : /\.zip$/i.test(source) ? "zip" : "mcp",
      });
      expected();
      return result;
    });
  } catch (error) {
    signal.throwIfAborted();
    if (expected && error instanceof Error && "code" in error) requireStore(false, 409);
    throw error;
  }
}
async function readLocal(
  path: string,
  signal: AbortSignal,
  expected?: ExpectedSource,
): Promise<ReadonlyPackage> {
  signal.throwIfAborted();
  const source = await sourcePath(path, signal);
  async function verifyRoot() {
    if (!expected) return;
    requireStore(
      source === expected.path &&
        (expected.kind === "folder" ||
          (expected.kind === "zip"
            ? /\.zip$/i.test(source)
            : expected.kind === "mcp" && /\.json$/i.test(source))),
      409,
    );
    matchSource(await lstat(source, { bigint: true }), expected);
  }
  await verifyRoot();
  const stat = await checkedStat(source);
  await verifyRoot();
  if (expected) requireStore(stat.isDirectory() === (expected.kind === "folder"), 409);
  const snapshot = new Snapshot();
  if (!stat.isDirectory()) {
    const name = basename(source);
    if (/\.json$/i.test(name)) {
      check(snapshot.register(name, false, stat.size));
      await snapshot.add(name, await readFile(source, stat, MIB, signal, expected), signal);
      await verifyRoot();
      return snapshot.finish();
    }
    const data = await readFile(source, stat, MAX_ZIP, signal, expected);
    await verifyRoot();
    return unpack(data, signal);
  }
  const root = await realpath(source);
  await verifyRoot();
  sameFile(stat, await lstat(root));
  async function walk(dir: string, before: Stats) {
    signal.throwIfAborted();
    sameFile(before, await checkedStat(dir));
    const handle = await opendir(dir);
    for await (const item of handle) {
      signal.throwIfAborted();
      check(!item.name.includes("\\"));
      const file = join(dir, item.name);
      const info = await checkedStat(file);
      const name = snapshot.register(
        relative(root, file),
        info.isDirectory(),
        info.isDirectory() ? 0 : info.size,
      );
      if (!name) continue;
      check(relative(file, await realpath(file)) === "");
      if (info.isDirectory()) await walk(file, info);
      else await snapshot.add(name, await readFile(file, info, MAX_TOTAL, signal), signal);
    }
    if (dir === root) await verifyRoot();
    sameFile(before, await lstat(dir));
  }
  await walk(root, stat);
  await sourcePath(source, signal);
  await verifyRoot();
  signal.throwIfAborted();
  return snapshot.finish();
}

interface Member {
  path: string;
  start: number;
  end: number;
  size: number;
  method: number;
  crc: number;
}

/** Проверяем каталог до распаковки. unzipSync теряет дубликаты и доверяет размеру записи. */
async function directory(bytes: Uint8Array, snapshot: Snapshot, signal: AbortSignal) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const u16 = (i: number) => view.getUint16(i, true);
  const u32 = (i: number) => view.getUint32(i, true);
  const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
  let end = bytes.length - 22;
  while (
    end >= Math.max(0, bytes.length - 65557) &&
    !(u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length)
  )
    end--;
  check(end >= Math.max(0, bytes.length - 65557) && u32(end + 4) === 0);
  const count = u16(end + 10);
  const central = u32(end + 16);
  check(count === u16(end + 8) && count <= MAX_ENTRIES && central + u32(end + 12) === end);
  const members: Member[] = [];
  const ranges: { start: number; end: number }[] = [];
  let pos = central;
  // Как при распаковке, отдаём управление по времени. На Windows каждое
  // ожидание в большой серии мелких записей может занимать целый такт таймера.
  let deadline = 0;
  for (let i = 0; i < count; i++) {
    if (performance.now() >= deadline) {
      await yieldLoop();
      deadline = performance.now() + 5;
    }
    signal.throwIfAborted();
    check(pos + 46 <= end && u32(pos) === 0x02014b50 && u16(pos + 34) === 0);
    const flags = u16(pos + 8),
      method = u16(pos + 10),
      crc = u32(pos + 16);
    const compressed = u32(pos + 20),
      size = u32(pos + 24),
      length = u16(pos + 28);
    const attrs = u32(pos + 38),
      local = u32(pos + 42);
    check(
      !(flags & ~0x80e) && (method === 0 || method === 8) && length <= 8192 && !(attrs & 0x448),
    );
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + length));
    const dir = /[\\/]$/.test(name);
    const mode = attrs >>> 28;
    check((mode === 0 || mode === (dir ? 4 : 8)) && (dir ? size === 0 : !(attrs & 16)));
    const path = snapshot.register(dir ? name.slice(0, -1) : name, dir, size);
    check(
      local + 30 <= central &&
        u32(local) === 0x04034b50 &&
        u16(local + 6) === flags &&
        u16(local + 8) === method &&
        u16(local + 26) === length &&
        decoder.decode(bytes.subarray(local + 30, local + 30 + length)) === name,
    );
    if (!(flags & 8))
      check(u32(local + 14) === crc && u32(local + 18) === compressed && u32(local + 22) === size);
    const start = local + 30 + length + u16(local + 28);
    check(start + compressed <= central && (method !== 0 || compressed === size));
    let next = start + compressed;
    if (flags & 8) {
      check(
        (u32(local + 14) === 0 || u32(local + 14) === crc) &&
          (u32(local + 18) === 0 || u32(local + 18) === compressed) &&
          (u32(local + 22) === 0 || u32(local + 22) === size),
      );
      const descriptor = (at: number) =>
        at + 12 <= central && u32(at) === crc && u32(at + 4) === compressed && u32(at + 8) === size;
      if (!descriptor(next)) {
        check(next + 16 <= central && u32(next) === 0x08074b50 && descriptor(next + 4));
        next += 4;
      }
      next += 12;
    }
    ranges.push({ start: local, end: next });
    if (path && !dir) members.push({ path, start, end: start + compressed, size, method, crc });
    pos += 46 + length + u16(pos + 30) + u16(pos + 32);
  }
  check(pos === end);
  let last = 0;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    check(range.start >= last);
    last = range.end;
  }
  return members;
}

export async function readZip(bytes: Uint8Array, signal: AbortSignal): Promise<ReadonlyPackage> {
  signal.throwIfAborted();
  return limitedRead(() => unpack(bytes, signal));
}
async function unpack(bytes: Uint8Array, signal: AbortSignal): Promise<ReadonlyPackage> {
  requireStore(bytes.length <= MAX_ZIP, 413);
  const snapshot = new Snapshot();
  const members = await directory(bytes, snapshot, signal);
  let deadline = performance.now() + 5;
  for (const { path, start, end, size, method, crc } of members) {
    signal.throwIfAborted();
    // У несжатой записи размер уже проверен по фактическому диапазону байтов.
    // Для deflate наращиваем буфер только по мере выдачи данных.
    const backing =
      method === 0 ? new ArrayBuffer(size) : new ArrayBuffer(0, { maxByteLength: size });
    const data = new Uint8Array(backing);
    let written = 0,
      sum = 0;
    function consume(chunk: Uint8Array) {
      check(written + chunk.length <= size);
      if (method !== 0) backing.resize(written + chunk.length);
      data.set(chunk, written);
      written += chunk.length;
      sum = crc32(chunk, sum);
    }
    // Даже при ложном размере deflate получает лишь 4 КиБ за один push.
    const inflate = method === 8 ? new Inflate(consume) : undefined;
    const step = inflate ? 4096 : MIB;
    let stalled = 0;
    check(!inflate || start < end);
    for (let offset = start; offset < end; offset += step) {
      if (performance.now() >= deadline) {
        await yieldLoop();
        signal.throwIfAborted();
        deadline = performance.now() + 5;
      }
      const chunk = bytes.subarray(offset, Math.min(end, offset + step));
      if (inflate) {
        const before = written;
        inflate.push(chunk, offset + step >= end);
        // fflate сохраняет непрочитанный хвост. Разрешаем полный сырой блок
        // deflate (до 65535 байт) с запасом на заголовки и границы порций.
        stalled = before === written ? stalled + chunk.length : 0;
        check(stalled <= 72 * 1024);
      } else consume(chunk);
    }
    if (inflate) {
      // В fflate 0.8 после push в p остаётся хвост, s.p — биты последнего байта.
      // Публичный ondata сообщает только длину выхода. При смене ABI отказываем.
      const state = inflate as unknown as {
        p: Uint8Array;
        s: { p: number; f: number; l: unknown };
      };
      check(state.s?.f === 1 && !state.s.l && state.p?.length === Math.ceil(state.s.p / 8));
    }
    check(written === size && sum === crc);
    await snapshot.add(
      path,
      method === 0 ? data : new Uint8Array(backing.transferToFixedLength()),
      signal,
    );
  }
  signal.throwIfAborted();
  return snapshot.finish(true);
}

/** Переносимый блок — единственный JSON-файл, без распаковки и запуска. */
export function blockManifestBytes(input: { path: string; bytes: Uint8Array }) {
  check(
    packagePath(input.path) === "block.json" &&
      input.bytes instanceof Uint8Array &&
      input.bytes.byteLength > 0 &&
      input.bytes.byteLength <= MIB,
  );
  return new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
}
