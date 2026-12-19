import type { LunaClient } from "@luna/client";
import type { Material } from "@luna/protocol";
import type { LunaBridge } from "../../../shared/bridge.ts";
import type { format } from "./sources.ts";

export const CHUNK = 1024 * 1024;
export type RangeSource = {
  size: number;
  read(offset: number, length: number, signal: AbortSignal): Promise<Blob>;
};

export type FileData = { blob: Blob; range?: RangeSource };
type Kind = ReturnType<typeof format>;

function checkSize(size: number, kind: Kind) {
  if (!Number.isSafeInteger(size) || size < 0 || size > 25 * CHUNK)
    throw Error("Для просмотра выберите файл до 25 МиБ.");
  if (kind === "html" && size > 4 * CHUNK) throw Error("Размер HTML превышает 4 МиБ.");
}

function bounded(size: number, read: RangeSource["read"]): RangeSource {
  return {
    size,
    async read(offset, length, signal) {
      signal.throwIfAborted();
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length < 1 ||
        length > CHUNK ||
        offset + length > size
      )
        throw Error("Запрошен неверный участок файла.");
      const blob = await read(offset, length, signal);
      signal.throwIfAborted();
      if (blob.size !== length) throw Error("Получена только часть файла. Откройте его заново.");
      return blob;
    },
  };
}

// Данные таблиц, текста и PDF запрашивает сам просмотрщик. Для форматов,
// требующих целого архива или URL, собираем Blob из частей без общего ArrayBuffer.
async function fromRanges(source: RangeSource, kind: Kind, signal: AbortSignal): Promise<FileData> {
  if (source.size > CHUNK && (kind === "text" || kind === "table" || kind === "pdf"))
    return { blob: new Blob(), range: source };
  const parts: Blob[] = [];
  for (let offset = 0; offset < source.size; offset += CHUNK)
    parts.push(await source.read(offset, Math.min(CHUNK, source.size - offset), signal));
  return { blob: new Blob(parts, { type: parts[0]?.type ?? "" }) };
}

export async function materialData(
  client: Pick<LunaClient, "materialPreview" | "materialPreviewRange">,
  material: Material,
  kind: Kind,
  signal: AbortSignal,
): Promise<FileData> {
  checkSize(material.byteSize, kind);
  signal.throwIfAborted();
  if (material.byteSize <= CHUNK) return { blob: await client.materialPreview(material, signal) };
  return fromRanges(
    bounded(material.byteSize, (offset, length, abort) =>
      client.materialPreviewRange(material, offset, length, abort),
    ),
    kind,
    signal,
  );
}

export async function projectData(
  bridge: Pick<LunaBridge, "projectPreviewInfo" | "readProjectRange" | "readProjectPreview">,
  sessionId: string,
  path: string,
  kind: Kind,
  signal: AbortSignal,
): Promise<FileData | null> {
  signal.throwIfAborted();
  const read = bridge.readProjectRange;
  if (!read || !bridge.projectPreviewInfo) {
    const bytes = await bridge.readProjectPreview?.(sessionId, path);
    signal.throwIfAborted();
    if (!bytes) return null;
    checkSize(bytes.byteLength, kind);
    return { blob: new Blob([Uint8Array.from(bytes)]) };
  }
  const info = await bridge.projectPreviewInfo(sessionId, path);
  signal.throwIfAborted();
  if (!info) return null;
  checkSize(info.size, kind);
  return fromRanges(
    bounded(info.size, async (offset, length, abort) => {
      const bytes = await read(sessionId, path, info.version, offset, length);
      abort.throwIfAborted();
      if (!bytes || bytes.byteLength !== length)
        throw Error("Файл изменился или недоступен. Откройте его заново.");
      return new Blob([Uint8Array.from(bytes)]);
    }),
    kind,
    signal,
  );
}
