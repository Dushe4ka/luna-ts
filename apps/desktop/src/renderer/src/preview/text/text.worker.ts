import { type BlockReply, type BlockRequest, createReader, type Request } from "./reader.ts";

// usePage отменяет незавершённый запрос вместе с worker. Одновременно
// запрашиваем только одну часть, поэтому очередь байтов не накапливается.
let current = 0;
let deliver: ((part: ArrayBuffer | null) => void) | undefined;
const read = createReader(async (offset, length) => {
  const part = await new Promise<ArrayBuffer | null>((resolve) => {
    deliver = resolve;
    self.postMessage({ id: current, offset, length } satisfies BlockRequest);
  });
  if (!part) throw Error("Не удалось прочитать часть файла. Откройте его заново.");
  return part;
});

self.onmessage = async ({ data }: MessageEvent<Request | BlockReply>) => {
  if ("part" in data) {
    if (data.id === current) {
      deliver?.(data.part);
      deliver = undefined;
    }
    return;
  }
  current = data.id;
  self.postMessage(await read(data));
};
