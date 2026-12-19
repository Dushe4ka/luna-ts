import type { MaterialReading } from "@luna/protocol";

// Индексатор принимает до 2 млн кодовых точек (до 4 байт каждая плюс BOM).
export const TABLE_BYTES_LIMIT = 8 * 1024 * 1024;

/** Для контекста нужен лишь префикс и ещё один символ для определения продолжения. */
export async function decodeTable(
  file: Blob,
  size: number,
  encoding: MaterialReading["encoding"],
  limit?: number,
): Promise<string> {
  const end = limit === undefined ? size : Math.min(size, 4 * (limit + 1) + 4);
  const bytes = await file.slice(0, end).arrayBuffer();
  if (bytes.byteLength !== end) throw new Error("Incomplete table attachment");
  const text = new TextDecoder(encoding).decode(bytes, { stream: end < size });
  // При смене кодировки могут появиться управляющие символы. Заменяем их
  // один к одному, чтобы смещения совпадали и за пределами первого окна.
  return text.replace(/[^\P{Cc}\t\n\r\f]/gu, "\ufffd");
}
