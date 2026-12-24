import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { checkAbort, OcrError, onePage, runWorker, type WorkerLimits } from "./queue.ts";

export type OcrLanguage = "rus" | "eng";
export interface OcrRaster {
  page: number;
  png: Uint8Array;
}
export interface OcrRect {
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  confidence: number;
}
export interface OcrPage {
  page: number;
  width: number;
  height: number;
  text: string;
  rects: OcrRect[];
  lowConfidence: boolean;
}
export interface OcrProvider {
  recognize(
    page: OcrRaster,
    languages: readonly OcrLanguage[],
    signal: AbortSignal,
  ): Promise<OcrPage>;
}
export interface OcrOptions extends WorkerLimits {
  enabled: boolean;
  packPath: string;
  /** Только список из доверенной сборки. Никогда из HTTP, файла пакета или проекта. */
  trustedSha256?: readonly string[];
}
export const OCR_MAX_PIXELS = 4_000_000;
export const OCR_MAX_SIDE = 4096;
export const OCR_MAX_PNG_BYTES = 16 * 1024 * 1024;
export const OCR_MAX_PACK_BYTES = 96 * 1024 * 1024;
export interface OcrPackInfo {
  sha256: string;
  version: string;
  target: string;
}

export { OcrError };

// Пополняется только при одобрении проверенной сборки вне канала доставки пакета.
// Verified standalone macOS arm64 CPU build of scripts/desktop/vision-ocr.m.
const approved: readonly string[] = [
  "9490d12e05697cc5a088d2569a78132454c3c086d8b39588d31c65340392bed6",
];
const executable = process.platform === "win32" ? "tesseract.exe" : "tesseract";
const target = `${process.platform}-${process.arch}`;

function invalidPack(): never {
  throw new OcrError("invalid_pack");
}

function manifest(header: string, size: number) {
  const data = JSON.parse(header);
  if (data?.format === 2) {
    if (
      process.platform !== "darwin" ||
      Number.parseInt(release(), 10) < 23 ||
      data.target !== target ||
      data.version !== "vision-1"
    )
      throw new OcrError("incompatible");
    if (size < 1 || JSON.stringify(data.files) !== JSON.stringify([["luna-vision", size]]))
      invalidPack();
    return { files: new Map([["luna-vision", size]]), version: "vision-1" };
  }
  if (
    data?.format !== 1 ||
    data.target !== target ||
    typeof data.version !== "string" ||
    !/^5\.\d{1,3}\.\d{1,3}$/.test(data.version)
  )
    throw new OcrError("incompatible");
  if (!Array.isArray(data.files) || data.files.length > 80) invalidPack();
  const files = new Map<string, number>();
  for (const entry of data.files) {
    if (!Array.isArray(entry) || entry.length !== 2) invalidPack();
    const [name, length] = entry;
    if (typeof name !== "string" || files.has(name) || !Number.isSafeInteger(length) || length <= 0)
      invalidPack();
    if (
      name !== executable &&
      name !== "rus.traineddata" &&
      name !== "eng.traineddata" &&
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,100}\.(?:dylib|dll|so(?:\.\d+)*)$/.test(name)
    )
      invalidPack();
    files.set(name, length);
    size -= length;
  }
  if (
    size !== 0 ||
    !files.has(executable) ||
    !files.has("rus.traineddata") ||
    !files.has("eng.traineddata")
  )
    invalidPack();
  return { files, version: data.version as string };
}

// Хешируем ровно те байты, которые попадут в приватный каталог. До сверки у файлов
// нет бита исполнения. Никогда не запускаем исходник по пути, заданному установщиком.
async function unpack(
  path: string,
  trust: readonly string[],
  dir?: string,
  signal?: AbortSignal,
): Promise<OcrPackInfo> {
  if (
    !isAbsolute(path) ||
    /^[\\/]{2}/.test(path) ||
    (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(path))
  )
    invalidPack();
  const stat = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") throw new OcrError("missing");
    invalidPack();
  });
  if (!stat.isFile() || stat.size > OCR_MAX_PACK_BYTES) invalidPack();
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const current = await file.stat();
    if (
      !current.isFile() ||
      current.size !== stat.size ||
      current.ino !== stat.ino ||
      current.dev !== stat.dev
    )
      invalidPack();
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let position = 0;
    async function read(size: number) {
      if (signal) checkAbort(signal);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await file.read(buffer, offset, size - offset, position + offset);
        if (!bytesRead) invalidPack();
        offset += bytesRead;
      }
      return buffer.subarray(0, size);
    }
    const prefix = await read(Math.min(stat.size, 16384));
    const end = prefix.indexOf(10);
    if (end < 1) invalidPack();
    position = end + 1;
    const { files, version } = manifest(prefix.toString("utf8", 0, end), stat.size - position);
    hash.update(prefix.subarray(0, position));
    for (const [name, length] of files) {
      const dest = dir ? await open(join(dir, name), "wx", 0o600) : undefined;
      try {
        for (let left = length; left > 0; ) {
          const chunk = await read(Math.min(left, buffer.length));
          hash.update(chunk);
          await dest?.writeFile(chunk);
          position += chunk.length;
          left -= chunk.length;
        }
      } finally {
        await dest?.close();
      }
    }
    const sha256 = hash.digest("hex");
    if (!trust.includes(sha256)) throw new OcrError("untrusted");
    if (dir && process.platform !== "win32")
      await chmod(join(dir, version === "vision-1" ? "luna-vision" : executable), 0o700);
    return { sha256, version, target };
  } finally {
    await file.close();
  }
}

async function readPack(
  packPath: string,
  trustedSha256: readonly string[],
  directory?: string,
  signal?: AbortSignal,
): Promise<OcrPackInfo> {
  try {
    return await unpack(packPath, trustedSha256, directory, signal);
  } catch (error) {
    if (error instanceof OcrError) throw error;
    invalidPack();
  }
}

export function verifyOcrPack(
  packPath: string,
  trustedSha256: readonly string[] = approved,
): Promise<OcrPackInfo> {
  return readPack(packPath, [...trustedSha256]);
}

export function ocrCacheKey(
  revision: string,
  page: number,
  languages: readonly OcrLanguage[],
  sha256: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([1, revision, page, languages, sha256]))
    .digest("hex");
}

// Только плоский восьмибитный растр. В частности, не принимаем APNG и сжатые
// текстовые или цветовые профили, для которых лимита числа пикселей недостаточно.
function raster(input: OcrRaster) {
  if (!Number.isSafeInteger(input.page) || input.page < 1 || !(input.png instanceof Uint8Array))
    throw new OcrError("invalid_page");
  if (input.png.byteLength > OCR_MAX_PNG_BYTES) throw new OcrError("limit");
  const data = Buffer.from(input.png.buffer, input.png.byteOffset, input.png.byteLength);
  if (data.length < 45 || data.toString("hex", 0, 8) !== "89504e470d0a1a0a")
    throw new OcrError("invalid_page");
  const width = data.readUInt32BE(16),
    height = data.readUInt32BE(20);
  if (width > OCR_MAX_SIDE || height > OCR_MAX_SIDE || width * height > OCR_MAX_PIXELS)
    throw new OcrError("limit");
  if (
    !width ||
    !height ||
    data[24] !== 8 ||
    ![0, 2, 4, 6].includes(data.readUInt8(25)) ||
    data[26] ||
    data[27] ||
    data[28]
  )
    throw new OcrError("invalid_page");
  let image = false;
  for (let start = 8, count = 0; start + 12 <= data.length && count < 4096; count++) {
    const length = data.readUInt32BE(start);
    const next = start + 12 + length;
    if (
      next > data.length ||
      Bun.hash.crc32(data.subarray(start + 4, next - 4)) !== data.readUInt32BE(next - 4)
    )
      break;
    const type = data.toString("latin1", start + 4, start + 8);
    if (start === 8) {
      if (type !== "IHDR" || length !== 13) break;
    } else if (type === "IDAT") image = true;
    else if (type === "IEND" && length === 0 && image && next === data.length)
      return { data: Buffer.from(data), width, height };
    else if (image || !["sRGB", "pHYs", "gAMA", "cHRM"].includes(type) || length > 32) break;
    start = next;
  }
  throw new OcrError("invalid_page");
}

function parseTsv(tsv: string, page: number, width: number, height: number): OcrPage {
  const rows = tsv.trimEnd().split(/\r?\n/);
  if (!rows.shift()?.startsWith("level\tpage_num\t")) throw new OcrError("worker");
  const rects: OcrRect[] = [];
  let text = "",
    line = "",
    lowConfidence = false;
  for (const row of rows) {
    if (!row.startsWith("5\t")) continue;
    const fields = row.split("\t");
    const word = fields[11]?.trim();
    if (!word) continue;
    const x = Number(fields[6]),
      y = Number(fields[7]),
      w = Number(fields[8]),
      h = Number(fields[9]),
      confidence = Number(fields[10]);
    if (
      fields[1] !== "1" ||
      ![x, y, w, h].every(Number.isSafeInteger) ||
      x < 0 ||
      y < 0 ||
      w <= 0 ||
      h <= 0 ||
      x + w > width ||
      y + h > height ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 100
    )
      throw new OcrError("worker");
    const key = fields.slice(2, 5).join("/");
    text += (line ? (line === key ? " " : "\n") : "") + word;
    line = key;
    lowConfidence ||= confidence < 60;
    rects.push({ x, y, width: w, height: h, text: word, confidence });
    if (rects.length > 12000 || text.length > 100000) throw new OcrError("limit");
  }
  return { page, width, height, text, rects, lowConfidence: lowConfidence || !text };
}

export function createOcrProvider(options: OcrOptions): OcrProvider {
  const trust = [...(options.trustedSha256 ?? approved)];
  const { packPath } = options;
  return {
    async recognize(input, languages, signal) {
      if (options.enabled !== true) throw new OcrError("disabled");
      const { page, png } = input;
      if (!(png instanceof Uint8Array)) throw new OcrError("invalid_page");
      if (png.byteLength > OCR_MAX_PNG_BYTES) throw new OcrError("limit");
      const selected = [...languages];
      if (
        !selected.length ||
        new Set(selected).size !== selected.length ||
        selected.some((lang) => lang !== "rus" && lang !== "eng")
      )
        throw new OcrError("languages");
      return onePage(signal, async () => {
        const { data, width, height } = raster({ page, png });
        const dir = await mkdtemp(join(tmpdir(), "luna-ocr-"));
        try {
          const pack = await readPack(packPath, trust, dir, signal);
          checkAbort(signal);
          const path = join(dir, "page.png");
          await writeFile(path, data, { flag: "wx", mode: 0o600 });
          const output = await runWorker(
            pack.version === "vision-1"
              ? [
                  join(dir, "luna-vision"),
                  path,
                  selected.map((l) => (l === "rus" ? "ru-RU" : "en-US")).join(","),
                  String(width),
                  String(height),
                ]
              : [
                  join(dir, executable),
                  path,
                  "stdout",
                  "-l",
                  selected.join("+"),
                  "--tessdata-dir",
                  dir,
                  "--oem",
                  "1",
                  "-c",
                  "tessedit_create_tsv=1",
                ],
            dir,
            signal,
            options,
          );
          checkAbort(signal);
          return parseTsv(output, page, width, height);
        } catch (error) {
          if (error instanceof OcrError) throw error;
          throw new OcrError("worker");
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
    },
  };
}
