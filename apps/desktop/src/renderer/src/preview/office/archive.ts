import { Inflate } from "fflate";

const MiB = 1024 * 1024;
export const maxFile = 32 * MiB;

export class OfficeError extends Error {}

export function check(
  ok: unknown,
  message = "Файл повреждён или не соответствует формату.",
): asserts ok {
  if (!ok) throw new OfficeError(message);
}

export function limit(ok: boolean) {
  check(ok, "Файл слишком большой или сложный для предпросмотра.");
}

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let n = i;
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});

function crc32(data: Uint8Array) {
  let crc = -1;
  for (const byte of data) crc = (crc >>> 8) ^ (crcTable[(crc ^ byte) & 255] ?? 0);
  return ~crc >>> 0;
}

interface Entry {
  start: number;
  end: number;
  method: number;
  size: number;
  crc: number;
}

// Только выбранные части OOXML. Размеры берём из каталога (возможен data descriptor),
// сверяем заголовки, фактический вывод Inflate и CRC, на диск ничего не пишем.
export class Archive {
  private readonly entries = new Map<string, Entry>();
  private remaining = 64 * MiB;

  constructor(private readonly data: Uint8Array) {
    limit(data.length <= maxFile);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const u16 = (offset: number) => view.getUint16(offset, true);
    const u32 = (offset: number) => view.getUint32(offset, true);
    check(data.length >= 22);
    const password = "Файл защищён паролем. Откройте копию без защиты.";
    check(u32(0) !== 0xe011cfd0, password);
    check(u32(0) === 0x04034b50);
    let end = data.length - 22;
    while (
      end >= Math.max(0, data.length - 65557) &&
      (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== data.length)
    )
      end--;
    check(end >= Math.max(0, data.length - 65557));
    const count = u16(end + 10);
    limit(count <= 2000);
    const directory = u32(end + 16);
    check(u32(end + 4) === 0 && u16(end + 8) === count && directory + u32(end + 12) === end);

    const decoder = new TextDecoder("utf-8", { fatal: true });
    let cursor = directory;
    for (let i = 0; i < count; i++) {
      check(cursor + 46 <= end && u32(cursor) === 0x02014b50 && u16(cursor + 34) === 0);
      const length = u16(cursor + 28);
      const nameEnd = cursor + 46 + length;
      const next = nameEnd + u16(cursor + 30) + u16(cursor + 32);
      check(length > 0 && length <= 1024 && next <= end);
      const name = decoder.decode(data.subarray(cursor + 46, nameEnd));
      check(!this.entries.has(name) && !/^[\\/]|[\\:]|(?:^|\/)\.{1,2}(?:\/|$)/.test(name));
      check(
        !/(?:^|\/)(?:vbaProject[^/]*|macrosheets|activeX)(?:\/|$)/i.test(name),
        "Файлы с макросами и ActiveX не поддерживаются.",
      );
      const flags = u16(cursor + 8);
      const method = u16(cursor + 10);
      const offset = u32(cursor + 42);
      check(!(flags & 0x41), password);
      check(
        offset + 30 + length <= directory &&
          u32(offset) === 0x04034b50 &&
          u16(offset + 6) === flags &&
          u16(offset + 8) === method &&
          u16(offset + 26) === length &&
          decoder.decode(data.subarray(offset + 30, offset + 30 + length)) === name,
      );
      const start = offset + 30 + length + u16(offset + 28);
      const stop = start + u32(cursor + 20);
      check(stop <= directory);
      this.entries.set(name, {
        start,
        end: stop,
        method,
        size: u32(cursor + 24),
        crc: u32(cursor + 16),
      });
      cursor = next;
    }
    check(cursor === end);
  }

  read(name: string) {
    const entry = this.entries.get(name);
    check(entry);
    const { start, end, method, size, crc } = entry;
    limit(size <= 12 * MiB && size <= this.remaining);
    this.remaining -= size;
    const bytes = new Uint8Array(size);
    let written = 0;
    const collect = (chunk: Uint8Array) => {
      check(written + chunk.length <= size);
      bytes.set(chunk, written);
      written += chunk.length;
    };
    if (method === 0) collect(this.data.subarray(start, end));
    else {
      check(method === 8);
      const inflate = new Inflate(collect);
      for (let i = start; i < end; i += 4096) {
        const next = Math.min(i + 4096, end);
        inflate.push(this.data.subarray(i, next), next === end);
      }
    }
    check(written === size && crc32(bytes) === crc);
    return bytes;
  }
}
