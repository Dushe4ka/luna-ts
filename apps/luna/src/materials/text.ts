import { invalidMaterial } from "./process.ts";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function validatePng(data: Buffer): void {
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) invalidMaterial();
  let imageData = false;
  for (let offset = 8; offset + 12 <= data.length; ) {
    const length = data.readUInt32BE(offset);
    const type = data.toString("ascii", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (
      end > data.length ||
      Bun.hash.crc32(data.subarray(offset + 4, end - 4)) !== data.readUInt32BE(end - 4)
    )
      invalidMaterial();
    if (
      offset === 8 &&
      (type !== "IHDR" || length !== 13 || !data.readUInt32BE(16) || !data.readUInt32BE(20))
    ) {
      invalidMaterial();
    }
    if (type === "IDAT") imageData = true;
    if (type === "IEND" && length === 0 && end === data.length && imageData) return;
    offset = end;
  }
  invalidMaterial();
}

function validateJpeg(data: Buffer): void {
  if (
    data.length < 4 ||
    data.readUInt16BE(0) !== 0xffd8 ||
    data.readUInt16BE(data.length - 2) !== 0xffd9
  )
    invalidMaterial();
  let frame = false;
  for (let offset = 2; offset + 4 < data.length; ) {
    if (data[offset++] !== 0xff) invalidMaterial();
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === undefined || offset + 2 > data.length) invalidMaterial();
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length >= data.length - 2) invalidMaterial();
    if (marker === 0xda && frame && length >= 6) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      frame = length >= 8 && data.readUInt16BE(offset + 3) > 0 && data.readUInt16BE(offset + 5) > 0;
    }
    offset += length;
  }
  invalidMaterial();
}

function decodeText(data: Buffer) {
  // BOM однозначно задаёт кодировку. Повреждённые данные с BOM не пробуем как CP1251.
  const bom = data.length >= 2 ? data.readUInt16BE(0) : 0;
  if (bom === 0xfeff || bom === 0xfffe) {
    const encoding = bom === 0xfeff ? "utf-16be" : "utf-16le";
    return { encoding, text: new TextDecoder(encoding, { fatal: true }).decode(data) };
  }
  // Бинарные сигнатуры, которые могут выглядеть как печатный текст в однобайтовой кодировке.
  if (
    data.includes(0) ||
    bom === 0xffd8 ||
    /^(?:%PDF-|GIF8[79]a)/.test(data.toString("latin1", 0, 6))
  ) {
    invalidMaterial();
  }
  try {
    return { encoding: "utf-8", text: new TextDecoder("utf-8", { fatal: true }).decode(data) };
  } catch {
    if (bom === 0xefbb && data[2] === 0xbf) invalidMaterial();
    const text = new TextDecoder("windows-1251", { fatal: true }).decode(data);
    // Однобайтовая кодировка принимает почти любые байты. Требуем хотя бы две буквы.
    if (!/\p{Script=Cyrillic}\P{Script=Cyrillic}*\p{Script=Cyrillic}/u.test(text))
      invalidMaterial();
    return { encoding: "windows-1251", text };
  }
}

export function parseTextOrImage(
  data: Buffer,
  format: "txt" | "md" | "csv" | "png" | "jpeg",
  add: (locator: string, text: string) => void,
): void {
  if (format === "png" || format === "jpeg") {
    if (format === "png") validatePng(data);
    else validateJpeg(data);
    return;
  }
  const { text, encoding } = decodeText(data);
  // Управляющие символы вне обычных пробельных недопустимы и после декодирования UTF-16.
  if (/[^\P{Cc}\t\n\r\f]/u.test(text)) invalidMaterial();
  add(format === "csv" ? `csv:${encoding}` : "text", text);
}
