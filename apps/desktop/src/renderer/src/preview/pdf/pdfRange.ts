import { PDFDataRangeTransport } from "pdfjs-dist";
import { CHUNK, type RangeSource } from "../range.ts";

class PdfRange extends PDFDataRangeTransport {
  private readonly controller = new AbortController();

  constructor(
    private readonly source: RangeSource | Blob,
    private readonly onFailure: () => void,
  ) {
    if (!Number.isSafeInteger(source.size) || source.size <= 0) throw new Error("Размер PDF");
    super(source.size, null);
  }

  override abort() {
    this.controller.abort();
  }

  override requestDataRange(begin: number, end: number) {
    const { signal } = this.controller;
    if (signal.aborted) return;
    void this.read(begin, end, signal).catch(() => {
      if (signal.aborted) return;
      // У PDFDataRangeTransport нет ответа с ошибкой. Закрываем всю сессию,
      // иначе worker продолжит ждать этот диапазон даже после открытия документа.
      this.abort();
      this.onFailure();
    });
  }

  private async read(begin: number, end: number, signal: AbortSignal) {
    if (
      !Number.isSafeInteger(begin) ||
      !Number.isSafeInteger(end) ||
      begin < 0 ||
      end > this.length ||
      end <= begin
    )
      throw new Error("Диапазон PDF");

    // PDF.js объединяет соседние блоки, но ждёт один onDataRange на запрос.
    const joined = end - begin > CHUNK ? new Uint8Array(end - begin) : undefined;
    for (let offset = begin; offset < end; offset += CHUNK) {
      const length = Math.min(end - offset, CHUNK);
      const blob =
        "read" in this.source
          ? await this.source.read(offset, length, signal)
          : this.source.slice(offset, offset + length);
      if (signal.aborted) return;
      if (blob.size !== length) throw new Error("Размер фрагмента PDF");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (signal.aborted) return;
      if (bytes.length !== length) throw new Error("Неполный фрагмент PDF");
      if (!joined) return this.onDataRange(begin, bytes);
      joined.set(bytes, offset - begin);
    }
    if (joined) this.onDataRange(begin, joined);
  }
}

export function pdfRange(source: RangeSource | Blob, onFailure: () => void) {
  return {
    range: new PdfRange(source, onFailure),
    rangeChunkSize: 64 * 1024,
    disableStream: true,
    disableAutoFetch: true,
  };
}
