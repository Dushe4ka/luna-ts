import type { RangeSource } from "../range.ts";

/** Загружаем PDF.js и таблицы его ресурсов только при открытии PDF. */
export async function loadPdf(
  source: Blob | RangeSource,
  signal: AbortSignal,
  onFailure: (kind: "worker" | "read") => void,
) {
  signal.throwIfAborted();
  const runtime = await import("./runtime.ts");
  signal.throwIfAborted();
  const session = runtime.open(source, signal, onFailure);
  // При остановке worker до ответа task.promise может остаться незавершённым.
  const cancelled = Promise.withResolvers<never>();
  signal.addEventListener(
    "abort",
    () => {
      session.dispose();
      cancelled.reject(signal.reason);
    },
    { once: true },
  );
  return Promise.race([session.ready, cancelled.promise]);
}

export type LoadedPdf = Awaited<ReturnType<typeof loadPdf>>;
