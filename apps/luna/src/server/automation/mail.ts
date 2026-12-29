import { TextDecoder } from "node:util";
import { LocalError } from "./failures.ts";

function invalid(): never {
  throw new LocalError("invalid_input");
}
function decode(value: string, encoding: string, charset: string) {
  const raw =
    encoding === "base64"
      ? Buffer.from(value, "base64")
      : Buffer.from(
          encoding === "quoted-printable"
            ? value
                .replace(/=\r?\n/g, "")
                .replace(/=([a-f0-9]{2})/gi, (_, code) =>
                  String.fromCharCode(Number.parseInt(code, 16)),
                )
            : value,
          "latin1",
        );
  try {
    return new TextDecoder(charset, { fatal: true }).decode(raw);
  } catch {
    throw new LocalError("unsupported");
  }
}
function header(value: string) {
  const decoded = value.replace(
    /=\?([^?\s]{1,32})\?([bq])\?([^?\r\n]{1,2048})\?=/gi,
    (_, charset, mode, data) => {
      const base = mode.toLowerCase() === "b";
      return Buffer.from(
        decode(
          base ? data : data.replaceAll("_", " "),
          base ? "base64" : "quoted-printable",
          charset,
        ),
      ).toString("latin1");
    },
  );
  return decode(decoded, "", "utf-8").slice(0, 2048);
}
function part(raw: string) {
  const end = raw.search(/\r?\n\r?\n/);
  if (end < 1 || end > 32768) invalid();
  const headers = new Map<string, string>();
  for (const line of raw
    .slice(0, end)
    .replace(/\r?\n[ \t]+/g, " ")
    .split(/\r?\n/)) {
    const first = line.indexOf(":");
    if (first < 1) invalid();
    const k = line.slice(0, first).toLowerCase();
    if (!headers.has(k)) headers.set(k, line.slice(first + 1).trim());
  }
  return {
    body: raw.slice(end + (raw[end] === "\r" ? 4 : 2)),
    type: headers.get("content-type") ?? "text/plain",
    get: (key: string) => headers.get(key) ?? "",
  };
}
/** Локальная почта из папки проекта. Не открываем ссылки, вложения и внешние изображения. */
export function readMail(bytes: Uint8Array) {
  if (bytes.byteLength > 4194304) throw new LocalError("limit");
  const root = part(Buffer.from(bytes).toString("latin1"));
  let remaining = 40;
  function plain(p: ReturnType<typeof part>, depth: number): string | undefined {
    if (depth > 5 || --remaining < 0) throw new LocalError("limit");
    if (/^attachment/i.test(p.get("content-disposition"))) return;
    if (/^multipart\//i.test(p.type)) {
      const boundary = /;\s*boundary\s*=\s*"?([^";\r\n]{1,128})/i.exec(p.type)?.[1]?.trim();
      if (!boundary) invalid();
      const delimiter = new RegExp(`^--${RegExp.escape(boundary)}(?=(?:--)?[ \\t]*\\r?$)`, "m");
      for (const section of p.body.split(delimiter, 43).slice(1)) {
        if (section.startsWith("--")) break;
        const text = plain(part(section.replace(/^[ \t]*\r?\n/, "")), depth + 1);
        if (text) return text;
      }
      return;
    }
    if (!/^text\/plain(?:;|$)/i.test(p.type)) return;
    const charset = /;\s*charset\s*=\s*"?([^";\s]{1,32})/i.exec(p.type)?.[1] ?? "utf-8";
    return decode(p.body, p.get("content-transfer-encoding").toLowerCase(), charset).trim();
  }
  const text = plain(root, 0);
  if (!text) throw new LocalError("no_text");
  if (text.length > 65536) throw new LocalError("limit");
  return {
    text,
    subject: header(root.get("subject")),
    from: header(root.get("from")),
    date: header(root.get("date")),
    messageId: header(root.get("message-id")),
  };
}
