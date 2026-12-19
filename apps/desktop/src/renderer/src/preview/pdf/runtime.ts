import { getDocument, PDFWorker, TextLayer } from "pdfjs-dist";
import LocalWorker from "pdfjs-dist/build/pdf.worker.min.mjs?worker";
import type { RangeSource } from "../range.ts";
import { pdfRange } from "./pdfRange.ts";

// Vite выпускает файлы рядом с renderer. PDF задаёт только ключ в таблице,
// а не путь для fetch. В частности, не нужен доступ к каталогу CLI.
const resources = import.meta.glob<string>(
  [
    "../../../../../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../../../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
  ],
  { eager: true, exhaustive: true, query: "?url&no-inline", import: "default" },
);
const urls = new Map(Object.entries(resources).map(([path, url]) => [path.split("/").pop(), url]));

async function resource(name: string, signal: AbortSignal) {
  const url = urls.get(name);
  if (!url) throw new Error("Нет ресурса PDF");
  const response = await fetch(url, { signal, credentials: "omit", redirect: "error" });
  if (!response.ok) throw new Error("Ресурс PDF недоступен");
  return new Uint8Array(await response.arrayBuffer());
}

export function open(
  source: Blob | RangeSource,
  signal: AbortSignal,
  onFailure: (kind: "worker" | "read") => void,
) {
  const input = pdfRange(source, () => onFailure("read"));
  // Прямой port обходит проверку origin PDF.js, которая для нестандартной
  // схемы может породить запрещённый CSP worker из blob:.
  const port = new LocalWorker({ name: "luna-pdf" });
  port.onerror = port.onmessageerror = () => onFailure("worker");
  let worker: PDFWorker | undefined;
  let terminated = false;
  function terminate() {
    if (terminated) return;
    terminated = true;
    port.onerror = port.onmessageerror = null;
    worker?.destroy();
    port.terminate();
  }
  try {
    worker = PDFWorker.fromPort({ port, verbosity: 0 });
    const task = getDocument({
      ...input,
      worker,
      isEvalSupported: false,
      enableXfa: false,
      useWorkerFetch: false,
      useSystemFonts: false,
      CMapReaderFactory: class {
        async fetch({ name }: { name: string }) {
          return { cMapData: await resource(`${name}.bcmap`, signal), isCompressed: true };
        }
      },
      StandardFontDataFactory: class {
        fetch({ filename }: { filename: string }) {
          return resource(filename, signal);
        }
      },
      canvasMaxAreaInBytes: 64 * 1024 * 1024,
      verbosity: 0,
    });
    return {
      ready: task.promise.then((doc) => ({ doc, TextLayer })),
      dispose() {
        input.range.abort();
        port.onerror = port.onmessageerror = null;
        // PDF.js не владеет переданным port. Не ждём вечно ответа от упавшего worker.
        const fallback = setTimeout(terminate, 1000);
        void task
          .destroy()
          .catch(() => {})
          .finally(() => {
            clearTimeout(fallback);
            terminate();
          });
      },
    };
  } catch (error) {
    terminate();
    throw error;
  }
}
