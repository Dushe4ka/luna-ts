import type { LunaClient } from "@luna/client";
import type { Material } from "@luna/protocol";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { sourcePreviewPath } from "../../../shared/documents.ts";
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
  revision?: string,
): Promise<FileData> {
  checkSize(material.byteSize, kind);
  signal.throwIfAborted();
  // On citation clicks only, freeze and verify the actual bytes before highlighting.
  // Normal D6 previews keep their original range loading.
  if (revision) {
    const parts: Blob[] = [];
    if (material.byteSize <= CHUNK) parts.push(await client.materialPreview(material, signal));
    else
      for (let i = 0; i < material.byteSize; i += CHUNK) {
        signal.throwIfAborted();
        parts.push(
          await client.materialPreviewRange(
            material,
            i,
            Math.min(CHUNK, material.byteSize - i),
            signal,
          ),
        );
      }
    const blob = new Blob(parts, { type: material.mediaType });
    signal.throwIfAborted();
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    signal.throwIfAborted();
    if (
      blob.size !== material.byteSize ||
      Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join("") !==
        revision
    )
      throw Error("Вложение изменилось. Нажмите на ссылку в ответе ещё раз.");
    return { blob };
  }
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
  revision?: string,
): Promise<FileData | null> {
  signal.throwIfAborted();
  const read = bridge.readProjectRange;
  if (!read || !bridge.projectPreviewInfo) {
    if (revision) return null;
    const bytes = await bridge.readProjectPreview?.(sessionId, path);
    signal.throwIfAborted();
    if (!bytes) return null;
    checkSize(bytes.byteLength, kind);
    return { blob: new Blob([Uint8Array.from(bytes)]) };
  }
  const input = revision ? sourcePreviewPath(path, revision) : path;
  const info = await bridge.projectPreviewInfo(sessionId, input);
  signal.throwIfAborted();
  if (!info) return null;
  if (revision && info.version !== revision)
    throw Error("Файл изменился. Нажмите на ссылку в ответе ещё раз.");
  checkSize(info.size, kind);
  return fromRanges(
    bounded(info.size, async (offset, length, abort) => {
      const bytes = await read(sessionId, input, info.version, offset, length);
      abort.throwIfAborted();
      if (!bytes || bytes.byteLength !== length)
        throw Error("Файл изменился или недоступен. Откройте его заново.");
      return new Blob([Uint8Array.from(bytes)]);
    }),
    kind,
    signal,
  );
}
