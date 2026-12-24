import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { invalidMaterial, MaterialParserError } from "./process.ts";

export async function parsePdf(
  data: Buffer,
  worker: string,
  add: (locator: string, text: string) => void,
  countOnly = false,
): Promise<void> {
  if (data.subarray(0, 5).toString("ascii") !== "%PDF-" || !isAbsolute(worker)) invalidMaterial();
  const { getDocument, GlobalWorkerOptions } = await import("pdfjs-dist");
  GlobalWorkerOptions.workerSrc = pathToFileURL(worker).href;
  const workerDir = dirname(worker);
  const assets = basename(worker) === "pdf.worker.min.mjs" ? dirname(workerDir) : workerDir;
  const task = getDocument({
    data: new Uint8Array(data),
    cMapUrl: join(assets, "cmaps") + sep,
    cMapPacked: true,
    standardFontDataUrl: join(assets, "standard_fonts") + sep,
    useWorkerFetch: false,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: true,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    if (countOnly) return add("pages", String(doc.numPages));
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number);
      const reader = page.streamTextContent().getReader();
      let text = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if ("str" in item) text += item.str + (item.hasEOL ? "\n" : "");
          }
          if (text.length > 4_000_000) throw new MaterialParserError("limit");
        }
        if (text.trim()) add(`page:${number}`, text);
        else add(`page:${number}:no_text`, "");
      } finally {
        reader.releaseLock();
        page.cleanup();
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === "PasswordException") {
      throw new MaterialParserError("password_required");
    }
    throw error;
  } finally {
    await task.destroy();
  }
}
