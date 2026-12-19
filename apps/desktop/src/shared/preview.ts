// Отдельные каналы, как у мини-окна. В гостевом WebContents этого моста нет.
export const PREVIEW_IPC = {
  admin: "luna:preview-servers",
  request: "luna:preview",
  event: "luna:preview-event",
} as const;

export type PreviewBounds = { x: number; y: number; width: number; height: number };
export type PreviewSource =
  | { kind: "html"; html: string }
  | { kind: "site"; url: string; assets?: boolean }
  | { kind: "project"; sessionId: string };
/** Новый UUID v4 на открытие. Координаты относительно viewport в CSS px, null скрывает view. */
export type PreviewRequest = { id: string } & (
  | { kind: "open"; bounds: PreviewBounds; scrollY?: number; source: PreviewSource }
  | { kind: "bounds"; bounds: PreviewBounds | null }
  | { kind: "inspect"; enabled: boolean }
  | { kind: "navigate"; url: string }
  | { kind: "reload" }
  | { kind: "close" | "park" | "pin" | "external" | "stop" }
);
export type PreviewEvent = { id: string } & (
  | { kind: "navigate"; url: string }
  | { kind: "quote"; text: string }
  | { kind: "server"; pinned: boolean; owned: boolean }
  | { kind: "notice"; message: string }
  | { kind: "ready"; url?: string }
  | { kind: "scroll"; scrollY: number }
  | { kind: "selected"; selector: string; label: string }
  | { kind: "error"; message: string }
);

export const MAX_PREVIEW_HTML = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bounds(value: unknown): boolean {
  if (!record(value) || Object.keys(value).length !== 4) return false;
  const { x, y, width, height } = value;
  return (
    [x, y, width, height].every((n) => typeof n === "number" && Math.abs(n) <= 100_000) &&
    typeof width === "number" &&
    width > 0 &&
    typeof height === "number" &&
    height > 0
  );
}

export function validScroll(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100_000_000;
}

/** До копирования в IPC и повторно в main. Политика loopback применяется только в main. */
export function isPreviewRequest(value: unknown): value is PreviewRequest {
  if (!record(value) || typeof value.id !== "string" || !UUID.test(value.id)) return false;
  const count = Object.keys(value).length;
  if (
    typeof value.kind === "string" &&
    ["reload", "close", "park", "stop", "pin", "external"].includes(value.kind)
  )
    return count === 2;
  if (value.kind === "navigate")
    return count === 3 && typeof value.url === "string" && value.url.length <= 4096;
  if (value.kind === "inspect") return count === 3 && typeof value.enabled === "boolean";
  if (value.kind === "bounds")
    return count === 3 && (value.bounds === null || bounds(value.bounds));
  if (value.kind !== "open" || !bounds(value.bounds)) return false;
  if (Object.hasOwn(value, "scrollY") ? count !== 5 || !validScroll(value.scrollY) : count !== 4)
    return false;
  const source = value.source;
  if (!record(source)) return false;
  const size = Object.keys(source).length;
  if (source.kind === "site") {
    return (
      typeof source.url === "string" &&
      source.url.length <= 4096 &&
      (Object.hasOwn(source, "assets")
        ? size === 3 && typeof source.assets === "boolean"
        : size === 2)
    );
  }
  if (size !== 2) return false;
  if (source.kind === "project")
    return typeof source.sessionId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(source.sessionId);
  return source.kind === "html"
    ? typeof source.html === "string" &&
        source.html.length <= MAX_PREVIEW_HTML &&
        !source.html.includes("\0")
    : false;
}

export type PreviewHours = 0 | 1 | 6 | 12 | 24;
export type PreviewAdmin =
  | { kind: "timeout"; hours: PreviewHours }
  | { kind: "stop" | "pin" | "external"; id: string };
export type PreviewStatus = {
  hours: PreviewHours;
  servers: { id: string; title: string; url: string; pinned: boolean; lastUsed: number }[];
};
export function isPreviewHours(n: unknown): n is PreviewHours {
  return typeof n === "number" && [0, 1, 6, 12, 24].includes(n);
}
export function isPreviewAdmin(value: unknown): value is PreviewAdmin {
  if (!record(value) || Object.keys(value).length !== 2) return false;
  return value.kind === "timeout"
    ? isPreviewHours(value.hours)
    : (value.kind === "stop" || value.kind === "external" || value.kind === "pin") &&
        typeof value.id === "string" &&
        UUID.test(value.id);
}
