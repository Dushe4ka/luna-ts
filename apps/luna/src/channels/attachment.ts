/** Проверка содержимого вложений перед подтверждением. Не открываем документы
 * в приложениях, не извлекаем файлы на диск и не разрешаем внешние ссылки. */
import { extname } from "node:path";
import { crc32 } from "node:zlib";
import { Inflate, Unzlib } from "fflate";

export const documentFile = /\.(?:pdf|xlsx|docx|png|jpe?g|gif|webp)$/i;
const MiB = 1024 * 1024;
const expandedLimit = (inputSize: number) => Math.max(16 * MiB, Math.min(64 * MiB, 2 * inputSize));
export const SCAN_BLOCK = 32 * 1024;
type Checkpoint = () => Promise<void>;
const MAX_PARTS = 512;

const standalone =
  /-----BEGIN [^\n]{0,80}PRIVATE KEY|\b(?:sk-[a-z\d_-]{15,}|gh[pousr]_[a-z\d_]{12,})/i;
// Каждое выражение этой группы требует «:» или «=». В числовых CSV без них
// не запускаем поиск длинных последовательностей цифр и адресов в каждом блоке.
const withSeparator =
  /\b\d{5,}:AA[a-z\d_-]{20,}|(?:password|api[_-]?key|access[_-]?token|authorization|client[_-]?secret)["']?\s*[:=]\s*\S|\b\w{1,24}:\/\/[^\s/:@]+:[^\s/@]+@/i;
export const privateData = new RegExp(`${standalone.source}|${withSeparator.source}`, "i");

export function sensitiveText(text: string) {
  return (
    (text.includes(":") || text.includes("=") ? privateData : standalone).test(text) ||
    /(?:\b(?:bearer\s+[\w./+=-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|github_pat_[\w]{12,}|xox[baprs]-[\w-]+|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]+\.[\w-]+)|(?:token|secret|passwd|pwd|private[_-]?key|secret[_-]?access[_-]?key|пароль|токен)["']?\s*[:=]\s*\S)/i.test(
      text,
    ) ||
    /(?:^|[,;\t>]) *["']?(?:password|passwd|api[_-]?key|(?:(?:access|refresh)[_-]?)?token|(?:client[_-]?)?secret|пароль|токен)["']? *(?=[,;\t<\r\n]|$)/im.test(
      text,
    )
  );
}

function check(ok: boolean): asserts ok {
  if (!ok) throw Error("Недоступное вложение");
}

/** Проверяем и границы блоков. Полная декодированная копия файла не нужна. */
function scanner(utf8: boolean, office = false) {
  const decoder = new TextDecoder(utf8 ? "utf-8" : "latin1", { fatal: utf8 });
  let tail = "";
  return (data: Uint8Array, final: boolean) => {
    const text = tail + decoder.decode(data, { stream: !final });
    if (utf8) check(!text.includes("\0"));
    check(!text.includes("PK\x03\x04") && !text.includes("PK\x05\x06"));
    check(!sensitiveText(text));
    if (office) {
      check(
        !/<!DOCTYPE|<!ENTITY|macroEnabled|vbaProject|oleObject|TargetMode\s*=\s*["']External/i.test(
          text,
        ),
      );
      check(!sensitiveText(text.replace(/<[^<>]*>/g, "")));
    }
    tail = text.slice(-512);
  };
}

export function textScanner() {
  const accept = scanner(true);
  return (chunk: Buffer, final: boolean) => {
    check(chunk.toString("ascii", 0, 5) !== "%PDF-");
    accept(chunk, final);
  };
}

/** Подаём сжатые данные малыми порциями, ограничивая фактический выход
 * независимо от размеров из заголовка. */
async function inflate(
  bytes: Buffer,
  pdf: boolean,
  consume: (chunk: Uint8Array, final: boolean) => void,
  checkpoint: Checkpoint,
) {
  const stream = pdf ? new Unzlib(consume) : new Inflate(consume);
  check(bytes.length > 0);
  for (let i = 0; i < bytes.length; i += 1024) {
    await checkpoint();
    stream.push(bytes.subarray(i, i + 1024), i + 1024 >= bytes.length);
  }
}

/** Разрешаем только содержимое обычного OOXML. Для каждого элемента сверяем
 * центральную и локальную записи, размер и CRC, проверяем и скрытые листы. */
async function office(bytes: Buffer, excel: boolean, checkpoint: Checkpoint) {
  const end = bytes.length - 22;
  const u16 = (at: number) => bytes.readUInt16LE(at);
  const u32 = (at: number) => bytes.readUInt32LE(at);
  check(end > 0 && u32(end) === 0x06054b50 && !u16(end + 20) && !u32(end + 4));
  const count = u16(end + 10);
  const directory = u32(end + 16);
  check(count <= MAX_PARTS && count === u16(end + 8) && directory + u32(end + 12) === end);
  const parts = new Set<string>();
  const ranges: [number, number][] = [];
  const main = excel ? "xl/workbook.xml" : "word/document.xml";
  let pos = directory;
  let remaining = expandedLimit(bytes.length);
  let manifest = false;
  for (let i = 0; i < count; i++) {
    await checkpoint();
    check(pos + 46 <= end && u32(pos) === 0x02014b50 && !u16(pos + 34));
    const flags = u16(pos + 8);
    const method = u16(pos + 10);
    const packed = u32(pos + 20);
    const size = u32(pos + 24);
    const length = u16(pos + 28);
    const local = u32(pos + 42);
    const mode = u32(pos + 38) >>> 28;
    check(
      !(flags & ~0x80e) && (method === 0 || method === 8) && size <= remaining && length <= 256,
    );
    remaining -= size;
    const name = bytes.toString("utf8", pos + 46, pos + 46 + length);
    const folder = name.endsWith("/");
    const media =
      /^(?:(?:word|xl)\/media\/[\w-]+|docProps\/thumbnail)\.(?:png|jpe?g|gif|webp)$/i.test(name);
    check(!parts.has(name) && (mode === 0 || mode === (folder ? 4 : 8)));
    check(
      name === "[Content_Types].xml" ||
        name === "_rels/.rels" ||
        (/^(?:docProps|customXml|_rels|xl|word)\/[\w./-]*$/.test(name) &&
          !name.includes("..") &&
          (folder || media || /\.(?:xml|rels)$/i.test(name))),
    );
    parts.add(name);
    check(
      local + 30 <= directory &&
        u32(local) === 0x04034b50 &&
        u16(local + 6) === flags &&
        u16(local + 8) === method &&
        u16(local + 26) === length &&
        bytes.toString("utf8", local + 30, local + 30 + length) === name,
    );
    const start = local + 30 + length + u16(local + 28);
    const stop = start + packed;
    check(stop <= directory && (!folder || size === 0));
    const descriptor = flags & 8 ? stop + (u32(stop) === 0x08074b50 ? 4 : 0) : local + 14;
    check(
      u32(descriptor) === u32(pos + 16) &&
        u32(descriptor + 4) === packed &&
        u32(descriptor + 8) === size,
    );
    ranges.push([local, flags & 8 ? descriptor + 12 : stop]);
    const inspect = scanner(!media, !media);
    let sum = 0;
    let written = 0;
    let prefix = "";
    const consume = (chunk: Uint8Array, final: boolean) => {
      written += chunk.length;
      check(written <= size);
      sum = crc32(chunk, sum);
      inspect(chunk, final);
      if (name === "[Content_Types].xml" && prefix.length < SCAN_BLOCK)
        prefix += new TextDecoder().decode(chunk.subarray(0, SCAN_BLOCK - prefix.length));
    };
    const data = bytes.subarray(start, stop);
    if (method === 8) await inflate(data, false, consume, checkpoint);
    else {
      check(packed === size);
      for (let j = 0; j < size; j += SCAN_BLOCK) {
        await checkpoint();
        consume(data.subarray(j, j + SCAN_BLOCK), j + SCAN_BLOCK >= size);
      }
    }
    check(written === size && sum === u32(pos + 16));
    if (prefix)
      manifest =
        prefix.includes(`/${main}`) &&
        prefix.includes(
          excel ? "spreadsheetml.sheet.main+xml" : "wordprocessingml.document.main+xml",
        );
    pos += 46 + length + u16(pos + 30) + u16(pos + 32);
  }
  let last = 0;
  for (const [start, stop] of ranges.sort((a, b) => a[0] - b[0])) {
    check(start === last);
    last = stop;
  }
  check(
    last === directory && pos === end && manifest && parts.has(main) && parts.has("_rels/.rels"),
  );
}

async function pdf(bytes: Buffer, checkpoint: Checkpoint) {
  check(
    /^%PDF-[12]\.\d/.test(bytes.toString("latin1", 0, 8)) &&
      /%%EOF\s*$/.test(bytes.toString("latin1", Math.max(0, bytes.length - 128))) &&
      bytes.includes("startxref"),
  );
  let remaining = expandedLimit(bytes.length);
  let streams = 0;
  for (let i = 0; i < bytes.length; i += SCAN_BLOCK) {
    await checkpoint();
    const part = bytes.toString("latin1", i, i + SCAN_BLOCK + 64);
    check(!/\/(?:Encrypt|JavaScript|JS|Launch|EmbeddedFiles?|OpenAction|RichMedia)\b/i.test(part));
  }
  // Проверяем также сжатый текст. Картинки не декодируем в пиксели.
  let cursor = 0;
  for (;;) {
    await checkpoint();
    const marker = bytes.indexOf("stream", cursor);
    if (marker < 0) break;
    check(++streams <= MAX_PARTS);
    const dict = bytes.toString("latin1", Math.max(cursor, marker - 2048), marker);
    let start = marker + 6;
    if (bytes[start] === 13) start++;
    if (bytes[start] === 10) start++;
    const end = bytes.indexOf("endstream", start);
    check(end >= start);
    if (/\/FlateDecode\b/.test(dict) && !/\/Subtype\s*\/Image\b/.test(dict)) {
      const accept = scanner(false);
      await inflate(
        bytes.subarray(start, end),
        true,
        (chunk, final) => {
          remaining -= chunk.length;
          check(remaining >= 0);
          accept(chunk, final);
        },
        checkpoint,
      );
    }
    cursor = end + 9;
  }
}

/** Только PDF и Office требуют произвольного доступа к исходным байтам. */
export async function checkDocument(path: string, bytes: Buffer, checkpoint: Checkpoint) {
  const ext = extname(path).toLowerCase();
  if (ext === ".xlsx" || ext === ".docx") return office(bytes, ext === ".xlsx", checkpoint);
  check(ext === ".pdf");
  await pdf(bytes, checkpoint);
  const accept = scanner(false);
  for (let i = 0; i < bytes.length; i += SCAN_BLOCK) {
    await checkpoint();
    accept(bytes.subarray(i, i + SCAN_BLOCK), i + SCAN_BLOCK >= bytes.length);
  }
}

/** Текст и изображения проверяем по мере чтения. Последние байты сигнатуры
 * могут попасть на границу двух блоков одного и того же буфера. */
export function streamScanner(path: string, size: number) {
  if (!documentFile.test(path)) return textScanner();
  const ext = extname(path).toLowerCase();
  if (ext === ".pdf" || ext === ".xlsx" || ext === ".docx") return;
  const accept = scanner(false);
  const tail = Buffer.alloc(8);
  let first = true;
  return (chunk: Buffer, final: boolean) => {
    if (first) {
      first = false;
      if (ext === ".png")
        check(
          size >= 45 &&
            chunk.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
            chunk.toString("ascii", 12, 16) === "IHDR",
        );
      else if (ext === ".gif") check(size > 13 && /^GIF8[79]a/.test(chunk.toString("ascii", 0, 6)));
      else if (ext === ".webp")
        check(
          chunk.toString("ascii", 0, 4) === "RIFF" &&
            chunk.readUInt32LE(4) === size - 8 &&
            chunk.toString("ascii", 8, 15) === "WEBPVP8",
        );
      else
        check(
          (ext === ".jpg" || ext === ".jpeg") &&
            size > 10 &&
            chunk.toString("hex", 0, 3) === "ffd8ff",
        );
    }
    accept(chunk, final);
    const end = chunk.subarray(-tail.length);
    if (end.length < tail.length) tail.copyWithin(0, end.length);
    tail.set(end, tail.length - end.length);
    if (!final) return;
    if (ext === ".png") check(tail.toString("hex") === "49454e44ae426082");
    if (ext === ".gif") check(tail.at(-1) === 59);
    if (ext === ".jpg" || ext === ".jpeg") check(tail.readUInt16BE(6) === 0xffd9);
  };
}
