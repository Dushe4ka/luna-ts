import { type Input, openDocument, type Page, type Query, type ReadBlock } from "./document.ts";

export type Request = { id: number; query: Query; source?: Input };
export type Reply = { id: number; page: Page } | { id: number; error: string };
export type BlockRequest = { id: number; offset: number; length: number };
export type BlockReply = { id: number; part: ArrayBuffer | null };

export function createReader(readBlock?: ReadBlock) {
  let document: ReturnType<typeof openDocument> | undefined;
  return async ({ id, source, query }: Request): Promise<Reply> => {
    try {
      if (source) document = openDocument(source, readBlock, query);
      if (!document) throw Error("Откройте файл заново.");
      const read = await document;
      return { id, page: await read(query) };
    } catch (cause) {
      return { id, error: cause instanceof Error ? cause.message : "Не удалось прочитать файл." };
    }
  };
}
