// Контракт моста main <-> renderer (общий для preload и renderer).

import type { PortableProfile } from "@luna/protocol";
import type { DocumentAction, ProjectDocument } from "./documents.ts";
import type { PreviewAdmin, PreviewEvent, PreviewRequest, PreviewStatus } from "./preview.ts";

export type { PreviewBounds, PreviewEvent, PreviewRequest, PreviewSource } from "./preview.ts";

export type ServerConnection = { url: string; token: string; version: string };

export type ServerState =
  | { kind: "starting" }
  | { kind: "ready"; url: string }
  | { kind: "lost"; retrying: boolean }
  | {
      kind: "failed";
      message: string;
      /** Журнал запуска окна (`luna server ensure`, stderr). */
      logPath: string;
      /** Журнал самого фонового сервера (поле `log` из `ensure --json`), если другой. */
      serverLog?: string;
    }
  | {
      kind: "busy-other";
      /** Версия другой Luna; пустая — неизвестна. */
      version: string;
      /** Другая Luna не сообщает, идут ли в ней задачи (старая версия): «Повторить» не поможет. */
      unknownWork?: boolean;
    };

export type Platform = "darwin" | "win32" | "linux";

export type BackgroundSettings = {
  background: boolean;
  keepServer: boolean;
  autoStart: boolean;
  supported: boolean;
};

export type BackgroundPatch =
  | { background: boolean; autoStart?: never; keepServer?: never }
  | { autoStart: boolean; background?: never; keepServer?: never }
  | { keepServer: boolean; background?: never; autoStart?: never };

/** Разрешена запись ровно одного переключателя. supported сообщает только main. */
export function isBackgroundPatch(value: unknown): value is BackgroundPatch {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  const key = keys[0];
  if (keys.length !== 1 || (key !== "background" && key !== "autoStart" && key !== "keepServer"))
    return false;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field?.enumerable === true && typeof field.value === "boolean";
}

export type PluginSourceKind = "folder" | "zip" | "catalog" | "mcp";
export type PickedSource = { ticket: string; name: string };

export function isPluginSourceKind(kind: unknown): kind is PluginSourceKind {
  return kind === "folder" || kind === "zip" || kind === "catalog" || kind === "mcp";
}

export type ResultDragHandle = { handle: string; expiresAt: number };

export const PROFILE_FILE_BYTES = 64 * 1024;

export const CANVAS_EXPORT_EXTENSIONS = {
  markdown: "md",
  html: "html",
  code: "txt",
  text: "txt",
  pdf: "pdf",
} as const;

export interface CanvasExportRequest {
  title: string;
  content: string;
  format: keyof typeof CANVAS_EXPORT_EXTENSIONS;
  /** Для PDF обязателен тот же crypto.randomUUID(), что в data-snapshot печатного портала. */
  snapshot?: string;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Проверяем до копирования в IPC и повторно в main. Лимиты в UTF-16, как у холста. */
export function isCanvasExportRequest(value: unknown): value is CanvasExportRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { title, content, format, snapshot } = value as Partial<CanvasExportRequest>;
  const hasSnapshot = Object.hasOwn(value, "snapshot");
  return (
    Object.keys(value).length === (hasSnapshot ? 4 : 3) &&
    (hasSnapshot ? typeof snapshot === "string" && UUID_V4.test(snapshot) : format !== "pdf") &&
    Object.hasOwn(value, "title") &&
    Object.hasOwn(value, "content") &&
    Object.hasOwn(value, "format") &&
    typeof title === "string" &&
    title.length <= 200 &&
    typeof content === "string" &&
    content.length <= 256 * 1024 &&
    !content.includes("\0") &&
    !/\p{Cs}/u.test(content) &&
    typeof format === "string" &&
    Object.hasOwn(CANVAS_EXPORT_EXTENSIONS, format)
  );
}

export interface LunaBridge {
  backgroundGet?(): Promise<BackgroundSettings>;
  backgroundSet?(patch: BackgroundPatch): Promise<BackgroundSettings>;
  /** Сайты и внешние действия требуют пользовательского жеста. Результат загрузки приходит через onPreview. */
  previewServers?(action?: PreviewAdmin): Promise<PreviewStatus>;
  preview?(request: PreviewRequest): Promise<boolean>;
  onPreview?(listener: (event: PreviewEvent) => void): () => void;
  orbCommand?(command: import("./orb.ts").OrbCommand): void;
  onOrb?(cb: (event: import("./orb.ts").OrbEvent) => void): () => void;
  /** Адрес и токен сервера; отклоняется, пока сервер не готов. */
  server(): Promise<ServerConnection>;
  /** Подписка на состояние сервера; текущее состояние приходит сразу. Возвращает отписку. */
  onServerState(cb: (s: ServerState) => void): () => void;
  /** «Повторить»: запустить сервер заново. */
  retryServer(): Promise<void>;
  /**
   * «Остановить другую версию» (экран `busy-other`, после подтверждения): перезапустить
   * сервер другой версии, даже если в нём идут задачи. В другом состоянии ничего не делает.
   */
  replaceServer(): Promise<void>;
  pickFolder(): Promise<string | null>;
  /** Системный выбор в Electron. Путь и подтверждение остаются в main. */
  choosePluginSource?(sessionId: string, kind: PluginSourceKind): Promise<PickedSource | null>;
  /**
   * Методы экспорта присутствуют в Electron. Моки моста могут их опустить.
   * Подготовить снимок до dragstart. Handle действует час и привязан к окну и серверу.
   */
  prepareResultExport?(sessionId: string, id: string): Promise<ResultDragHandle>;
  /** Сохранить снимок результата в путь, выбранный в системном диалоге. */
  saveResultAs?(sessionId: string, id: string): Promise<"saved" | "cancelled">;
  /** Из обработчика кнопки. true — сохранено, false — отмена или отказ. PDF печатает окно. */
  exportCanvas?(request: CanvasExportRequest): Promise<boolean>;
  /** Копия, проверенная пользователем. Путь выбирается только в main. */
  exportProfileFile?(value: PortableProfile): Promise<"saved" | "cancelled">;
  /** Черновик без записи в каталог и без активации. */
  importProfileFile?(): Promise<PortableProfile | null>;
  /** Вызвать сразу из dragstart. false — main отклонил запуск перетаскивания. */
  startResultDrag?(handle: string): Promise<boolean>;
  readProjectPreview?(sessionId: string, path: string): Promise<Uint8Array | null>;
  projectPreviewInfo?(
    sessionId: string,
    path: string,
  ): Promise<{ size: number; version: string } | null>;
  /** Ровно length байт (1…1 МиБ). За концом файла или при смене версии — null. */
  readProjectRange?(
    sessionId: string,
    path: string,
    version: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array | null>;
  describeDocuments?(sessionId: string, paths: string[]): Promise<(ProjectDocument | null)[]>;
  openDocument?(sessionId: string, path: string, action: DocumentAction): Promise<boolean>;
  /** «Показать в папке». */
  openPath(path: string): Promise<void>;
  /** Открыть ссылку в системном браузере; в офлайне — скопировать в буфер обмена. */
  openExternal(url: string): Promise<"opened" | "copied">;
  /** Файлы для `@`: относительные пути (через `/`) внутри `workdir`, не больше 50. */
  listFiles(workdir: string, prefix: string): Promise<string[]>;
  /**
   * Есть ли файл `path` (относительный — от `workdir`): карточка записи пишет «создать» или
   * «перезаписать». `null` — неизвестно (путь вне проекта, нет прав).
   */
  fileExists(workdir: string, path: string): Promise<boolean | null>;
  /**
   * Путь на диске для `File` из перетаскивания (`webUtils.getPathForFile`): в sandbox
   * renderer сам его не видит. Пустая строка — файл не с диска.
   */
  pathForFile(file: File): string;
  /**
   * Какая задача открыта в окне (`null` — никакая): о ней главный процесс не шлёт
   * уведомлений, пока окно в фокусе. Необязательный — моки тестов могут его не задавать.
   */
  setOpenTask(sessionId: string | null): void;
  /**
   * Щелчок по системному уведомлению: открыть задачу. Возвращает отписку.
   * Необязательный — моки тестов могут его не задавать.
   */
  onOpenTask(cb: (task: { id: string; workdir: string }) => void): () => void;
  platform: Platform;
}

/** Каналы IPC (preload `invoke`/`on` <-> main `handle`/`send`). */
export const IPC = {
  backgroundGet: "luna:background-get",
  backgroundSet: "luna:background-set",
  server: "luna:server",
  serverState: "luna:server-state",
  getServerState: "luna:get-server-state",
  retryServer: "luna:retry-server",
  replaceServer: "luna:replace-server",
  pickFolder: "luna:pick-folder",
  choosePluginSource: "luna:choose-plugin-source",
  prepareResultExport: "luna:prepare-result-export",
  saveResultAs: "luna:save-result-as",
  exportCanvas: "luna:export-canvas",
  exportProfileFile: "luna:export-profile-file",
  importProfileFile: "luna:import-profile-file",
  startResultDrag: "luna:start-result-drag",
  readProjectPreview: "luna:read-project-preview",
  projectPreviewInfo: "luna:project-preview-info",
  readProjectRange: "luna:read-project-range",
  describeDocuments: "luna:describe-documents",
  openDocument: "luna:open-document",
  openPath: "luna:open-path",
  openExternal: "luna:open-external",
  listFiles: "luna:list-files",
  fileExists: "luna:file-exists",
  /** renderer → main, без ответа: открытая задача. */
  setOpenTask: "luna:set-open-task",
  /** main → renderer: открыть задачу (щелчок по уведомлению). */
  openTask: "luna:open-task",
} as const;
