/** Безопасный доступ к JSON провайдера: неожиданная форма не роняет разбор TypeError'ом. */
export type Json = Record<string, unknown>;

export const obj = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
