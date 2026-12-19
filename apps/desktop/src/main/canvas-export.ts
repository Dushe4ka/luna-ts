import { lstat, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import type {
  IpcMainInvokeEvent,
  SaveDialogOptions,
  SaveDialogReturnValue,
  WebContents,
} from "electron";
import { CANVAS_EXPORT_EXTENSIONS, isCanvasExportRequest } from "../shared/bridge.ts";

const MAX_PDF_BYTES = 32 * 1024 * 1024;
// В код страницы не подставляем ни идентификатор, ни содержимое запроса.
const READ_SNAPSHOT = 'document.querySelector(".canvas-print")?.dataset.snapshot';
const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[ .]|$)/i;

function suggestedName(title: string, ext: string): string {
  const leaf = title.normalize("NFKC").split(/[\\/]/).at(-1) ?? "";
  const stem = leaf
    .replace(/\.(?:md|html|txt|pdf)$/i, "")
    .replace(/[^\p{L}\p{N}\p{M} _-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Оставляем место для расширения даже при четырёхбайтовых символах UTF-8.
  const name = Array.from(stem).slice(0, 60).join("").trim() || "Холст";
  return `${reserved.test(name) ? "_" : ""}${name}.${ext}`;
}

function validDestination(path: string, ext: string): boolean {
  const name = basename(path);
  return (
    isAbsolute(path) &&
    !name.startsWith(".") &&
    !reserved.test(name) &&
    !/[\\/:<>?"|*\p{Cc}\p{Cf}]/u.test(name) &&
    extname(name).toLowerCase() === `.${ext}`
  );
}

type ChooseFile = (
  sender: WebContents,
  options: SaveDialogOptions,
) => Promise<SaveDialogReturnValue>;

const chooseFile: ChooseFile = (sender, options) => {
  // Как в orb-host, загружаем Electron только в нативном обработчике.
  const { BrowserWindow, dialog }: typeof import("electron") = createRequire(import.meta.url)(
    "electron",
  );
  const parent = BrowserWindow.fromWebContents(sender);
  if (!parent || parent.isDestroyed()) throw new Error("Окно Luna закрыто");
  return dialog.showSaveDialog(parent, options);
};

/** Записываем рядом и заменяем файл целиком, не переходя по ссылке в месте назначения. */
async function save(path: string, data: string | Buffer, current: () => boolean): Promise<boolean> {
  const target = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if ((target && !target.isFile()) || !current()) return false;
  const dir = await mkdtemp(join(dirname(path), ".luna-canvas-"));
  const file = join(dir, "export");
  try {
    await writeFile(file, data, { flag: "wx", mode: 0o600 });
    if (!current()) return false;
    await rename(file, path);
    return true;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Один диалог на главное окно. Единственный источник пути — системный диалог. */
export function createCanvasExporter(choose: ChooseFile = chooseFile) {
  let busy = false;
  return async (event: unknown, request: unknown, trusted: () => boolean): Promise<boolean> => {
    if (busy || !isCanvasExportRequest(request)) return false;
    busy = true;
    try {
      const { sender, senderFrame } = event as IpcMainInvokeEvent;
      const current = () =>
        trusted() && !!senderFrame && !sender.isDestroyed() && sender.mainFrame === senderFrame;
      if (!current()) return false;
      const { title, content, format, snapshot } = request;
      const ext = CANVAS_EXPORT_EXTENSIONS[format];
      const { canceled, filePath } = await choose(sender, {
        title: "Сохранить холст",
        defaultPath: suggestedName(title, ext),
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
        properties: ["createDirectory", "showOverwriteConfirmation"],
      });
      if (canceled || !current() || !validDestination(filePath, ext)) return false;
      // HTML сохраняем буквально. Для PDF печатаем только уже открытое окно с @media print.
      if (format !== "pdf") return await save(filePath, content, current);
      if (!snapshot) return false;
      // Пока открыт диалог или идёт печать, в том же кадре может смениться документ.
      if ((await sender.executeJavaScript(READ_SNAPSHOT)) !== snapshot || !current()) return false;
      const pdf = await sender.printToPDF({ pageSize: "A4", preferCSSPageSize: true });
      if (!current() || !pdf.length || pdf.length > MAX_PDF_BYTES) return false;
      if ((await sender.executeJavaScript(READ_SNAPSHOT)) !== snapshot || !current()) return false;
      return await save(filePath, pdf, current);
    } catch {
      // Ошибки файловой системы могут содержать выбранный путь.
      return false;
    } finally {
      busy = false;
    }
  };
}
