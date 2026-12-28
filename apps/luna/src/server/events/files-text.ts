import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { sourceChunks, sourceEntry, type Workspace } from "@luna/core";
import { sensitiveText } from "../../channels/attachment.ts";
import { extractMaterial } from "../../materials/extract.ts";
import { MaterialParserError } from "../../materials/process.ts";
import { parseTextOrImage } from "../../materials/text.ts";
import { version } from "./files-workspace.ts";
import { EventProblem, type ScanOptions } from "./types.ts";

const MAX_TEXT = 1024 * 1024;
const MAX_DOCUMENT = 8 * MAX_TEXT;
const documents = new Map([
  [".pdf", "application/pdf"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
]);

/** Процесс D8 получает приватную копию, а не путь, который могли подменить. */
async function documentText(bytes: Buffer, type: string, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "luna-event-"));
  try {
    const path = join(dir, "input");
    await writeFile(path, bytes, { flag: "wx", mode: 0o600, signal });
    const segments = await extractMaterial(path, type, signal);
    return segments.map((segment) => segment.text).join("\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Не передаём условиям оборванную таблицу или часть документа. */
export async function fileText(
  workspace: Workspace,
  path: string,
  expected: string,
  { signal, canRead }: ScanOptions,
): Promise<string | undefined> {
  const entry = await sourceEntry(workspace, path);
  if (!entry.info.isFile() || version(path, entry.info) !== expected)
    throw new EventProblem("Файл изменился во время проверки. Повторите проверку.");
  const ext = extname(path).toLowerCase();
  const type = documents.get(ext);
  if (entry.info.size > (type ? MAX_DOCUMENT : MAX_TEXT)) return;
  signal.throwIfAborted();
  if (canRead && !canRead(path)) return;
  const bytes = Buffer.alloc(entry.info.size);
  let offset = 0;
  for await (const chunk of sourceChunks(workspace, entry, signal)) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  let text = "";
  try {
    if (type) text = await documentText(bytes, type, signal);
    else {
      // Декодер D8 сохраняет разделители, кавычки и переводы строк CSV.
      parseTextOrImage(bytes, ext === ".csv" ? "csv" : "txt", (_, value) => {
        text = value;
      });
    }
  } catch (error) {
    // Для двоичных, защищённых и неподдерживаемых файлов остаётся поиск по имени.
    // При повреждённом UTF-16 строгий TextDecoder бросает TypeError ещё до проверки D8.
    if (!type && error instanceof TypeError) return;
    if (!(error instanceof MaterialParserError)) throw error;
    if (error.code === "timeout" || error.code === "interrupted")
      throw new EventProblem(error.message);
    return;
  }
  if (Buffer.byteLength(text) <= MAX_TEXT && !sensitiveText(text)) return text;
  return undefined;
}
