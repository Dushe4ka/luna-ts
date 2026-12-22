import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { type ClientRequest, type IncomingMessage, type RequestOptions, request } from "node:http";
import { basename, extname, isAbsolute } from "node:path";
import type { OpenDialogOptions } from "electron";
import type { PickedSource, PluginSourceKind, ServerConnection } from "../shared/bridge.ts";

export interface PluginSourceDeps {
  server(): ServerConnection | null;
  /** Объект меняется при каждом переключении, включая возврат к прежней задаче. */
  pluginSession(): { id: string } | null;
  pluginSourceKeyPath(): string | null;
  showPluginDialog(options: OpenDialogOptions): Promise<string | null>;
  request?: (
    options: RequestOptions,
    respond: (response: IncomingMessage) => void,
  ) => ClientRequest;
}

function optionsFor(kind: PluginSourceKind): OpenDialogOptions {
  if (kind === "folder") return { title: "Выберите папку плагина", properties: ["openDirectory"] };
  const name = {
    zip: "Архив плагина",
    catalog: "Каталог плагинов (catalog.json)",
    mcp: "Настройки MCP",
  }[kind];
  return {
    title: name,
    properties: ["openFile", "showHiddenFiles"],
    filters: [{ name, extensions: [kind === "zip" ? "zip" : "json"] }],
  };
}

/** Не добавляем секрет к ServerConnection — это публичный ответ IPC.server. */
async function readSecret(path: string | null, url: string): Promise<string> {
  if (!path) throw new Error();
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 512 || (process.platform !== "win32" && stat.mode & 0o077))
      throw new Error();
    const { port, secret } = JSON.parse(await file.readFile("utf8"));
    if (
      url !== `http://127.0.0.1:${port}` ||
      typeof secret !== "string" ||
      !/^[a-f0-9]{64}$/.test(secret)
    )
      throw new Error();
    return secret;
  } finally {
    await file.close();
  }
}

/** Отдельный сокет без глобального агента, прокси и переходов по Location. */
function confirmSource(
  send: NonNullable<PluginSourceDeps["request"]>,
  port: number,
  sessionId: string,
  token: string,
  secret: string,
  body: string,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = send(
      {
        hostname: "127.0.0.1",
        port,
        agent: false,
        method: "POST",
        path: `/sessions/${sessionId}/plugins/local-source`,
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "X-Luna-Source-Secret": secret,
        },
      },
      (response) => {
        response.on("error", reject);
        if (response.statusCode !== 200) {
          response.destroy();
          reject(new Error());
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4096) {
            response.destroy();
            reject(new Error());
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export function createPluginSourcePicker(deps: PluginSourceDeps) {
  let busy = false;
  return async (
    sessionId: string,
    kind: PluginSourceKind,
    trusted: () => boolean,
  ): Promise<PickedSource | null> => {
    if (busy || !trusted()) return null;
    const session = deps.pluginSession();
    if (session?.id !== sessionId) return null;
    const conn = deps.server();
    const current = () => trusted() && deps.pluginSession() === session && deps.server() === conn;
    busy = true;
    try {
      if (!conn?.token) throw new Error();
      const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(conn.url)?.[1]);
      if (!Number.isInteger(port) || port > 65535) throw new Error();
      const path = await deps.showPluginDialog(optionsFor(kind));
      if (!path || !current()) return null;
      const name = basename(path);
      if (
        !isAbsolute(path) ||
        /^[\\/]{2}/.test(path) ||
        !name ||
        /[\\:\p{Cc}\p{Cf}]/u.test(name) ||
        (kind !== "folder" && extname(name).toLowerCase() !== (kind === "zip" ? ".zip" : ".json"))
      )
        throw new Error();
      const secret = await readSecret(deps.pluginSourceKeyPath(), conn.url);
      if (!current()) return null;
      const data = await confirmSource(
        deps.request ?? request,
        port,
        sessionId,
        conn.token,
        secret,
        JSON.stringify({ path, kind }),
      );
      if (!current()) return null;
      if (
        !data ||
        typeof data !== "object" ||
        !("ticket" in data) ||
        typeof data.ticket !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(data.ticket)
      )
        throw new Error();
      return { ticket: data.ticket, name };
    } catch {
      if (!current()) return null;
      throw new Error("Не удалось подтвердить выбор. Выберите источник заново.");
    } finally {
      busy = false;
    }
  };
}
