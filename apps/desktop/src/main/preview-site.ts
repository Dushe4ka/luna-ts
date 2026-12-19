import { type ClientRequest, get, type IncomingMessage, type RequestOptions } from "node:http";
import { MAX_PREVIEW_HTML } from "../shared/preview.ts";

// Ровно один уровень URL-кодирования. Разделители, скрытые каталоги и служебные
// маршруты запрещены и после декодирования. Разрешаем Unicode в именах файлов.
const PRIVATE_PART =
  /(?:^|[._ -])(?:api|admin|auth|oauth|credentials?|secrets?|tokens?|passwords?|private|keys?|env|config|node_modules|proxy)(?:[._ -]|$)/i;

export function safeSitePath(path: string): boolean {
  if (path.length > 4096 || !path.startsWith("/") || path.includes("//")) return false;
  try {
    return path.split("/").every((raw) => {
      if (!raw) return true;
      const part = decodeURIComponent(raw);
      return (
        /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_. -]*$/u.test(part) &&
        !/[. ]$/.test(part) &&
        !PRIVATE_PART.test(part)
      );
    });
  } catch {
    return false;
  }
}

function loopback(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
    Number(url.port) >= 1024 &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    safeSitePath(url.pathname)
  );
}

/** Только явный IPv4 loopback. Не даём URL-парсеру «исправить» другой хост в loopback. */
export function siteAddress(address: string, reserved: ReadonlySet<number>): URL | null {
  if (
    reserved.size === 0 ||
    !/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{0,4}(?:\/[^?#]*)?$/.test(address) ||
    /[\\\p{Cc}\p{Cf}]/u.test(address)
  )
    return null;
  try {
    const url = new URL(address);
    if (!loopback(url) || reserved.has(Number(url.port))) return null;
    return url;
  } catch {
    return null;
  }
}

export type ReadPage = (
  options: RequestOptions,
  receive: (response: IncomingMessage) => void,
) => ClientRequest;

interface FilePolicy {
  types: readonly string[];
  maxBytes: number;
  charge?: (bytes: number) => boolean;
}

/** GET закреплён за IPv4. Заголовки гостя, данные авторизации и ответы Set-Cookie не копируются. */
export async function readSiteFile(
  url: URL,
  signal: AbortSignal,
  policy: FilePolicy,
  read: ReadPage = get,
): Promise<Uint8Array<ArrayBuffer>> {
  signal.throwIfAborted();
  if (!loopback(url)) throw new Error("Недопустимый адрес сайта");
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const data = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const request = read(
      {
        agent: false,
        hostname: "127.0.0.1",
        port: Number(url.port),
        path: url.pathname,
        headers: { Host: url.host, Accept: policy.types.join(", "), "Accept-Encoding": "identity" },
        signal: timeout,
      },
      (response) => {
        const headers = response.headers;
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("error", reject);
        response.on("aborted", () => reject(new Error("Загрузка прервана")));
        const length = headers["content-length"];
        const type = headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
        if (
          response.statusCode !== 200 ||
          !type ||
          !policy.types.includes(type) ||
          headers["content-disposition"] !== undefined ||
          (headers["content-encoding"] && headers["content-encoding"] !== "identity") ||
          (length !== undefined && (!/^\d+$/.test(length) || Number(length) > policy.maxBytes))
        ) {
          reject(new Error("Недопустимый ответ локального сайта"));
          response.destroy();
          return;
        }
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (
            timeout.aborted ||
            size > policy.maxBytes ||
            policy.charge?.(chunk.length) === false
          ) {
            reject(new Error("Превышен лимит загрузки"));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (length !== undefined && Number(length) !== size) {
            reject(new Error("Неполный ответ локального сайта"));
            return;
          }
          resolve(Buffer.concat(chunks));
        });
      },
    );
    request.on("error", reject);
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("Смена протокола запрещена"));
    });
  });
  timeout.throwIfAborted();
  return data;
}

export async function loadSite(
  url: URL,
  signal: AbortSignal,
  read: ReadPage = get,
): Promise<string> {
  const bytes = await readSiteFile(
    url,
    signal,
    { types: ["text/html"], maxBytes: MAX_PREVIEW_HTML },
    read,
  );
  return new TextDecoder().decode(bytes);
}
