import { type ReadPage, readSiteFile, safeSitePath } from "./preview-site.ts";
import { APP_SCHEME } from "./window.ts";

const MIB = 1024 * 1024;
const MAX_FILE = 8 * MIB;
const MAX_TOTAL = 32 * MIB;
const MAX_REQUESTS = 128;

// Первый тип — канонический для ответа гостю. Не пересылаем произвольные заголовки сайта.
const JS = ["script", "text/javascript", "application/javascript"] as const;
const TYPES = new Map<string, readonly [string, string, ...string[]]>([
  ["js", JS],
  ["mjs", JS],
  ["css", ["stylesheet", "text/css"]],
  ["woff", ["font", "font/woff", "application/font-woff"]],
  ["woff2", ["font", "font/woff2"]],
  ["ttf", ["font", "font/ttf", "application/x-font-ttf"]],
  ["otf", ["font", "font/otf", "application/x-font-opentype"]],
  ["png", ["image", "image/png"]],
  ["jpg", ["image", "image/jpeg"]],
  ["jpeg", ["image", "image/jpeg"]],
  ["gif", ["image", "image/gif"]],
  ["webp", ["image", "image/webp"]],
  ["avif", ["image", "image/avif"]],
  ["svg", ["image", "image/svg+xml"]],
  ["ico", ["image", "image/x-icon", "image/vnd.microsoft.icon"]],
]);

export interface SiteGrant {
  site: URL;
  signal: AbortSignal;
}

/** Разовый хост для страницы. У app: в Node URL.origin равен "null". */
export function siteResource(site: URL, nonce: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(nonce))
    throw new Error("Некорректный идентификатор сайта");
  return `${APP_SCHEME}://${nonce.toLowerCase()}.preview${site.pathname}`;
}

/** Одна выдача ассета на разрешённый webRequest этого гостя. Бюджет общий для всех параллельных GET. */
export function siteAssets(resource: string, grant: SiteGrant, read?: ReadPage) {
  const site = new URL(grant.site.href);
  const nonce = new URL(resource).hostname.split(".")[0] ?? "";
  if (siteResource(site, nonce) !== resource)
    throw new Error("Адрес страницы не совпадает с разрешением");
  const origin = `${APP_SCHEME}://${nonce}.preview`;
  const pending = new Map<string, number>();
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, grant.signal]);
  let remaining = MAX_TOTAL;
  let requests = MAX_REQUESTS;

  function asset(url: string) {
    if (signal.aborted || remaining <= 0 || url === resource || !url.startsWith(`${origin}/`))
      return null;
    const path = url.slice(origin.length);
    const type = TYPES.get(/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "");
    if (!type || !safeSitePath(path)) return null;
    return { path, type };
  }

  return {
    origin,
    signal,
    allow(url: string, resourceType: string) {
      const entry = asset(url);
      if (!requests || !entry || entry.type[0] !== resourceType) return false;
      requests--;
      pending.set(url, (pending.get(url) ?? 0) + 1);
      return true;
    },
    async respond(request: Request) {
      const { url } = request;
      const count = pending.get(url);
      if (!count || request.method !== "GET") return Response.error();
      if (count === 1) pending.delete(url);
      else pending.set(url, count - 1);
      const entry = asset(url);
      if (!entry) return Response.error();
      const target = new URL(site.href);
      target.pathname = entry.path;
      const [, type, ...aliases] = entry.type;
      try {
        const data = await readSiteFile(
          target,
          AbortSignal.any([signal, request.signal]),
          {
            types: [type, ...aliases],
            maxBytes: Math.min(MAX_FILE, remaining),
            charge(bytes) {
              remaining -= bytes;
              return remaining >= 0;
            },
          },
          read,
        );
        if (signal.aborted || request.signal.aborted) return Response.error();
        return new Response(data, {
          headers: {
            "Content-Type": type,
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            // sandbox allow-scripts создаёт opaque origin для модулей и шрифтов.
            "Access-Control-Allow-Origin": "null",
            "Referrer-Policy": "no-referrer",
          },
        });
      } catch {
        return Response.error();
      }
    },
    close() {
      stop.abort();
      pending.clear();
    },
  };
}
