import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RangeSource } from "../range.ts";
import { BLOCK, type Input, type Query, type Source } from "./document.ts";
import type { View } from "./memory.ts";
import {
  type BlockReply,
  type BlockRequest,
  createReader,
  type Reply,
  type Request,
} from "./reader.ts";

function connect(source: Source, range: RangeSource | undefined, receive: (reply: Reply) => void) {
  const size = range?.size ?? source.blob.size;
  const local = !range && size <= 64 * 1024 ? createReader() : null;
  let worker: Worker | undefined;
  let active: AbortController | undefined;
  let first = true;

  function close() {
    active?.abort();
    worker?.terminate();
    worker = undefined;
    first = true;
  }

  function failure(id: number) {
    close();
    receive({ id, error: "Не удалось обработать файл. Откройте его заново." });
  }

  async function respond({ id, offset, length }: BlockRequest, signal: AbortSignal) {
    let part: ArrayBuffer | null = null;
    try {
      if (
        Number.isSafeInteger(offset) &&
        Number.isSafeInteger(length) &&
        offset >= 0 &&
        length >= 1 &&
        length <= BLOCK &&
        offset + length <= size
      ) {
        const blob = range
          ? await range.read(offset, length, signal)
          : source.blob.slice(offset, offset + length);
        if (!signal.aborted && blob.size === length) part = await blob.arrayBuffer();
      }
    } catch {
      // Ошибки транспорта могут содержать закрытые данные.
    }
    if (signal.aborted) return;
    try {
      worker?.postMessage({ id, part } satisfies BlockReply, part ? [part] : []);
    } catch {
      failure(id);
    }
  }

  return {
    request(query: Query, id: number) {
      if (active && !local) close();
      const { name, encoding, separator, header, tail } = source;
      const input: Input = local ? source : { size, name, encoding, separator, header, tail };
      const request: Request = first ? { source: input, query, id } : { query, id };
      first = false;
      if (local) {
        void local(request).then(receive);
        return;
      }
      active = new AbortController();
      const { signal } = active;
      try {
        worker ??= new Worker(new URL("./text.worker.ts", import.meta.url), { type: "module" });
        worker.onmessage = ({ data }: MessageEvent<Reply | BlockRequest>) => {
          if (signal.aborted || data.id !== id) return;
          if ("offset" in data) {
            void respond(data, signal);
          } else {
            active = undefined;
            receive(data);
          }
        };
        worker.onerror = worker.onmessageerror = () => {
          if (!signal.aborted) failure(id);
        };
        worker.postMessage(request);
      } catch {
        failure(id);
      }
    },
    close,
  };
}

export function usePage(view: View) {
  const { range } = view;
  const { blob, name, encoding, separator, header } = view.source;
  // «В конец» меняет только страницу, индекс всего лога уже есть.
  const source = useMemo(
    () => ({ blob, name, encoding, separator, header, tail: false }),
    [blob, name, encoding, separator, header],
  );
  const connection = useRef<ReturnType<typeof connect> | null>(null);
  const pending = useRef({ id: 0, query: view.query });
  const [result, setResult] = useState<{ reply: Reply; query: Query }>();
  useLayoutEffect(() => {
    setResult(undefined);
    let live = true;
    const reader = connect(source, range, (reply) => {
      const { id, query } = pending.current;
      if (live && reply.id === id) setResult({ reply, query });
    });
    connection.current = reader;
    return () => {
      live = false;
      reader.close();
    };
  }, [source, range]);
  useLayoutEffect(() => {
    pending.current = { id: pending.current.id + 1, query: view.query };
    connection.current?.request(view.query, pending.current.id);
  }, [view]);
  return result;
}
