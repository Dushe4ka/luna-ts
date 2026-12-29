import { AutomationStoreError } from "@luna/core";
import { sensitiveEventText } from "../events/sensitive.ts";
import { sourceUrl } from "../events/web-http.ts";
import type { AutomationEnvironment, Connection } from "./environment.ts";

export type ResourceRef = Pick<Connection, "id" | "revision">;
export interface ResourceContext {
  environment: AutomationEnvironment;
  current: (id: string) => Connection | undefined;
  authorized: (connection: Connection) => boolean;
}

function invalid(): never {
  throw new AutomationStoreError(422, "service_unavailable");
}

function checkQuery(params: Iterable<[string, string]>) {
  for (const [key, value] of params) {
    if (
      /key|passw|secret|token|auth|signature|session|credential|cookie|^(sig|sid|login|user|pwd|pass|code|_?method)$/i.test(
        key,
      ) ||
      /[\p{Cc}]/u.test(key + value) ||
      sensitiveEventText(value) ||
      /\bbasic\s+\S+/i.test(value)
    )
      invalid();
  }
}

export function requestQuery(query: unknown) {
  const params = new URLSearchParams();
  if (query === undefined) return params;
  if (!query || typeof query !== "object" || Array.isArray(query)) invalid();
  const entries = Object.entries(query);
  if (entries.length > 32) invalid();
  for (const [name, value] of entries) {
    if (
      !/^[\p{L}\p{N}_.-]{1,64}$/u.test(name) ||
      !(typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) ||
      String(value).length > 1024
    )
      invalid();
    params.append(name, String(value));
  }
  checkQuery(params);
  if (params.toString().length > 2048) invalid();
  return params;
}

/** Параметры дополняют только query. Origin и путь задаёт проверенный адрес. */
export function requestUrl(raw: string, params: URLSearchParams, network: Connection["network"]) {
  if (raw.length > 2048 || /[\p{Cc}\\#]/u.test(raw) || raw.trim() !== raw) invalid();
  const url = network === "public" ? sourceUrl(raw) : new URL(raw);
  checkQuery(url.searchParams);
  if (sensitiveEventText(decodeURIComponent(url.pathname))) invalid();
  if (!params.size) return url.href;
  for (const name of params.keys()) if (url.searchParams.has(name)) invalid();
  url.search += (url.search ? "&" : "?") + params.toString();
  if (url.href.length > 2048) invalid();
  return network === "public" ? sourceUrl(url.href).href : url.href;
}

/** The graph carries a reference only. Route, trust zone and policy come from the host. */
export function resolveResource(ref: ResourceRef, ctx: ResourceContext) {
  const actual = ctx.current(ref.id);
  if (
    !actual ||
    !ref.id ||
    actual.id !== ref.id ||
    actual.revision !== ref.revision ||
    actual.purpose !== "result"
  )
    return;
  const c = { ...actual };
  if (!ctx.environment.allows(c) || !ctx.authorized(c)) return;
  try {
    const url = c.network === "public" ? sourceUrl(c.url) : new URL(c.url);
    if (url.username || url.password || url.hash || !["https:", "http:"].includes(url.protocol))
      return;
    return { ...c, url: url.href };
  } catch {
    return;
  }
}
