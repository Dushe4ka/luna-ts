import { imageSize } from "./image-header.ts";
import type { LoadedPdf } from "./pdf/loadPdf.ts";
import { CHUNK, type FileData, type RangeSource } from "./range.ts";

// Reuse the open preview's worker. Never load PDF.js for images or when OCR is idle.
export const openedPdfs = new WeakMap<Blob | RangeSource, LoadedPdf>();

// Один и тот же неизменяемый Blob используется панелью и черновиком вложений.
const revisions = new WeakMap<Blob, string>();

export async function revisionOf({ blob, range }: FileData, signal: AbortSignal) {
  signal.throwIfAborted();
  const known = !range && revisions.get(blob);
  if (known) return known;
  const parts: Blob[] = [];
  if (range)
    for (let i = 0; i < range.size; i += CHUNK) {
      parts.push(await range.read(i, Math.min(CHUNK, range.size - i), signal));
    }
  signal.throwIfAborted();
  const bytes = await (range ? new Blob(parts) : blob).arrayBuffer();
  signal.throwIfAborted();
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  signal.throwIfAborted();
  const revision = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  if (!range) revisions.set(blob, revision);
  return revision;
}
export function scaleFor(width: number, height: number) {
  if (!Number.isFinite(width + height) || width <= 0 || height <= 0)
    throw Error("Некорректный размер страницы.");
  return Math.min(4096 / width, 4096 / height, Math.sqrt(4000000 / (width * height)));
}
function checkImageSize(width: number, height: number) {
  if (scaleFor(width, height) < 1) {
    throw Error(
      "Изображение слишком велико. Уменьшите его до 4 млн пикселей и 4096 пикселей по каждой стороне.",
    );
  }
}

export async function raster(
  blob: Blob,
  pdf: LoadedPdf | undefined,
  page: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!pdf) {
    const { width, height } = await imageSize(blob);
    signal.throwIfAborted();
    checkImageSize(width, height);
  }
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw Error("Не удалось подготовить страницу.");
  try {
    if (pdf) {
      const source = await pdf.doc.getPage(page);
      signal.throwIfAborted();
      const { width, height } = source.getViewport({ scale: 1 });
      const viewport = source.getViewport({ scale: Math.min(3, scaleFor(width, height)) });
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const task = source.render({ canvasContext: context, viewport });
      const cancel = () => task.cancel();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await task.promise;
      } finally {
        signal.removeEventListener("abort", cancel);
        // PDF.js откладывает очистку, пока у этой страницы есть активная отрисовка D6.
        source.cleanup();
      }
    } else {
      const image = await createImageBitmap(blob);
      try {
        signal.throwIfAborted();
        checkImageSize(image.width, image.height);
        canvas.width = image.width;
        canvas.height = image.height;
        context.fillStyle = "white";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
      } finally {
        image.close();
      }
    }
    signal.throwIfAborted();
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(Error("Не удалось подготовить изображение."))),
        "image/png",
      ),
    );
  } finally {
    canvas.width = canvas.height = 0;
  }
}
