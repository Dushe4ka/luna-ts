import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCUMENT_LIMIT, IMAGE_LIMIT, type MaterialSegment } from "@luna/core";
import {
  invalidMaterial,
  isParserRequest,
  MATERIAL_PARSER_ABI,
  MAX_REPLY,
  type MaterialFormat,
  MaterialParserError,
  parseMaterial,
} from "./process.ts";
import { parseTextOrImage } from "./text.ts";

const MAX_TEXT = 2_000_000;
const mediaFormats = new Map<string, MaterialFormat>([
  ["application/pdf", "pdf"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
  ["text/plain", "txt"],
  ["text/markdown", "md"],
  ["text/csv", "csv"],
  ["text/tab-separated-values", "csv"],
  ["image/png", "png"],
  ["image/jpeg", "jpeg"],
]);

// Резервируем освобождённый слот за первым ожидающим до возобновления его хода.
let active = 0;
const waiting = new Set<() => void>();
async function acquire(signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new MaterialParserError("interrupted");
  if (active < 2) {
    active++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const wake = () => {
      waiting.delete(wake);
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      waiting.delete(wake);
      reject(new MaterialParserError("interrupted"));
    };
    waiting.add(wake);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function extractMaterial(
  path: string,
  mediaType: string,
  signal: AbortSignal,
): Promise<MaterialSegment[]> {
  const format = mediaFormats.get(mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "");
  if (format === undefined) invalidMaterial();
  await acquire(signal);
  try {
    const segments = await parseMaterial({ abi: MATERIAL_PARSER_ABI, path, format }, { signal });
    if (format === "csv" && mediaType.toLowerCase().startsWith("text/tab-separated-values")) {
      for (const segment of segments) segment.locator = segment.locator.replace(/^csv:/, "tsv:");
    }
    return segments;
  } finally {
    const next = waiting.values().next().value;
    if (next === undefined) active--;
    else next();
  }
}

/** Изолированный парсер получает только снимок уже проверенного источника. */
export async function extractSnapshot(
  bytes: Buffer,
  format: MaterialFormat,
  signal: AbortSignal,
): Promise<MaterialSegment[]> {
  signal.throwIfAborted();
  if (bytes.length > DOCUMENT_LIMIT) throw new MaterialParserError("limit");
  if (format === "txt" || format === "md" || format === "csv") {
    const segments: MaterialSegment[] = [];
    try {
      parseTextOrImage(bytes, format, (locator, text) => {
        if (!text.trim()) throw new MaterialParserError("no_text");
        if (text.length > MAX_TEXT) throw new MaterialParserError("limit");
        segments.push({ locator, text });
      });
    } catch (error) {
      if (error instanceof MaterialParserError) throw error;
      invalidMaterial();
    }
    return segments;
  }
  const media = [...mediaFormats].find(([, value]) => value === format);
  if (!media) invalidMaterial();
  const dir = await mkdtemp(join(tmpdir(), "luna-material-"));
  try {
    const path = join(dir, "input");
    await writeFile(path, bytes, { flag: "wx", mode: 0o600, signal });
    return await extractMaterial(path, media[0], signal);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readInput(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) invalidMaterial();
    const { size } = stat;
    if (size > limit) throw new MaterialParserError("limit");
    const data = Buffer.alloc(size + 1);
    let total = 0;
    while (total < data.length) {
      const { bytesRead } = await file.read(data, total, data.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total !== size) invalidMaterial();
    return data.subarray(0, size);
  } finally {
    await file.close();
  }
}

async function readRequest(): Promise<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let input = "";
  for await (const chunk of process.stdin) {
    input += decoder.decode(chunk, { stream: true });
    if (input.length > 64 * 1024) invalidMaterial();
  }
  return JSON.parse(input + decoder.decode());
}

/** Внутренний вход процесса. Единственная строка stdout — ответ ABI. */
export async function runMaterialParser(
  argv: string[],
  out: (text: string) => void,
): Promise<number> {
  // PDF.js может писать диагностику ещё при загрузке модуля. В ответе и логах её не храним.
  const { log, info, warn } = console;
  console.log = () => {};
  console.info = () => {};
  console.warn = () => {};
  try {
    const request = await readRequest();
    if (!isParserRequest(request)) invalidMaterial();
    const { format, path } = request;
    const image = format === "png" || format === "jpeg";
    const data = await readInput(path, image ? IMAGE_LIMIT : DOCUMENT_LIMIT);
    let count = 0;
    let replySize = 64;
    const segments: MaterialSegment[] = [];
    const add = (locator: string, text: string) => {
      if (!text.trim() && !locator.endsWith(":no_text")) return;
      for (const _ of text) {
        if (++count > MAX_TEXT) throw new MaterialParserError("limit");
      }
      const segment = { locator, text };
      replySize += JSON.stringify(segment).length + 1;
      if (replySize > MAX_REPLY) throw new MaterialParserError("limit");
      segments.push(segment);
    };
    if (format === "pdf") {
      const { parsePdf } = await import("./pdf.ts");
      const [flag, worker] = argv;
      if (flag !== "--worker" || !worker) invalidMaterial();
      await parsePdf(data, worker, add, request.countPdfPages === true);
    } else if (format === "docx" || format === "xlsx" || format === "pptx") {
      const { parseOffice } = await import("./ooxml.ts");
      parseOffice(data, format, add);
    } else {
      const { parseTextOrImage } = await import("./text.ts");
      parseTextOrImage(data, format, add);
    }
    if (!image && count === 0) throw new MaterialParserError("no_text");
    out(JSON.stringify({ abi: MATERIAL_PARSER_ABI, ok: true, segments }));
  } catch (cause) {
    const error = cause instanceof MaterialParserError ? cause : new MaterialParserError("corrupt");
    out(
      JSON.stringify({
        abi: MATERIAL_PARSER_ABI,
        ok: false,
        error: { code: error.code, message: error.message },
      }),
    );
  } finally {
    Object.assign(console, { log, info, warn });
  }
  return 0;
}
