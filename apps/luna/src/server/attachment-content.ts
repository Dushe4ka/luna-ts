import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  DOCUMENT_LIMIT,
  type MaterialStore,
  SOURCE_BLOCK_SIZE,
  sameSourceFile,
  sourceChunks,
  sourceEntry,
  Workspace,
} from "@luna/core";

type Blocks = { info: Stats; digest: string; hashes: string[] };

/** Общая проверка для разрешения ссылки, OCR и выдачи оригинала. В памяти
 * остаются только отпечатки блоков, без байтов документа и прав доступа. */
export class AttachmentReader {
  private readonly cache = new Map<string, Blocks>();

  async verify(
    { material, file, digest }: ReturnType<MaterialStore["content"]>,
    signal: AbortSignal,
    snapshot?: Buffer[],
    range?: { start: number; end: number } | null,
  ): Promise<boolean> {
    const size = material.byteSize;
    if (!file.name || !digest || material.kind !== "input" || size > DOCUMENT_LIMIT) return false;
    const folder = dirname(file.name);
    if (!(await lstat(folder)).isDirectory()) return false;
    const storage = new Workspace(folder);
    const entry = await sourceEntry(storage, basename(file.name));
    if (!entry.info.isFile() || entry.info.size !== size) return false;

    const start = range?.start ?? 0;
    const end = range ? range.end + 1 : size;
    const cached = range && this.cache.get(file.name);
    const known =
      cached && cached.digest === digest && sameSourceFile(entry.info, cached.info)
        ? cached.hashes
        : null;
    // При первом обращении (в том числе без resolveSource в D6) сверяем весь
    // файл с SHA загрузки. Дальше читаем только пересекающие диапазон блоки.
    let offset = known ? Math.floor(start / SOURCE_BLOCK_SIZE) * SOURCE_BLOCK_SIZE : 0;
    const limit = known
      ? Math.min(size, Math.ceil(end / SOURCE_BLOCK_SIZE) * SOURCE_BLOCK_SIZE)
      : size;
    const hash = known ? null : createHash("sha256");
    const hashes: string[] = [];
    for await (const chunk of sourceChunks(storage, entry, signal, offset, limit)) {
      const block = createHash("sha256").update(chunk).digest("hex");
      if (hash) {
        hash.update(chunk);
        hashes.push(block);
      } else if (block !== known?.[offset / SOURCE_BLOCK_SIZE]) {
        this.cache.delete(file.name);
        return false;
      }
      if (offset < end && offset + chunk.length > start)
        snapshot?.push(chunk.subarray(Math.max(0, start - offset), end - offset));
      offset += chunk.length;
    }
    if (hash) {
      this.cache.delete(file.name);
      if (hash.digest("hex") !== digest) return false;
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined && this.cache.size >= 32) this.cache.delete(oldest);
      this.cache.set(file.name, { info: entry.info, digest, hashes });
    }
    return true;
  }
}
