import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fnmatch, IGNORED_DIRS, sameSourceFile, sourceEntry, Workspace } from "@luna/core";
import type { EventRule } from "@luna/protocol";
import { sensitiveText } from "../../channels/attachment.ts";
import { EventProblem, type ScanOptions } from "./types.ts";

export type FileSource = Extract<EventRule["source"], { type: "file" }>;
export const MAX_FILES = 1024;
const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 32;
const MAX_PATH = 1024;
const blocked =
  /(?:^|[-_. ])(?:credentials?|secrets?|tokens?|auth|passwords?|passwd|(?:api[-_ ]?)?keys?|private|id_(?:rsa|dsa|ecdsa|ed25519)|kubeconfig|env|service[-_ ]?account|cookies?|shadow|keychain|keystore|pem|pfx|p12|ssh|netrc|пароли?|пароль|токены?)(?:$|[-_. ])/iu;

export function allowedName(name: string) {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name === name.trim() &&
    !/^[.~]|[.]$|[\\/:\p{Cc}\p{Cf}]/u.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) &&
    !IGNORED_DIRS.has(name.toLowerCase()) &&
    !blocked.test(name) &&
    !sensitiveText(name)
  );
}

function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

/** Замена через rename меняет inode. ctime меняется даже при chmod без записи. */
export function version(path: string, info: Stats, legacy = false) {
  const parts = [path, info.dev, info.ino, info.size, info.mtimeMs];
  if (legacy) parts.push(info.ctimeMs);
  return digest(parts);
}

export async function fileSelection(root: string, source: FileSource) {
  const folder = source.folder.replaceAll("\\", "/");
  const pattern = (source.pattern || "*").normalize("NFC");
  if (
    !isAbsolute(root) ||
    /^[\\/]{2}/.test(root) ||
    folder.length > 512 ||
    (folder !== "." && !folder.split("/").every(allowedName)) ||
    !(await lstat(root)).isDirectory()
  )
    throw new EventProblem("Выберите доступную папку внутри проекта без ссылок.");
  if (pattern.length > 128 || /[\\/:\p{Cc}]/u.test(pattern) || pattern === "." || pattern === "..")
    throw new EventProblem("Укажите шаблон имени файла без пути, до 128 символов.");

  const workspace = new Workspace(root);
  if (workspace.root !== resolve(root)) throw new EventProblem("Папка проекта изменилась.");
  const prefix = folder === "." ? "" : `${folder}/`;
  const matches = (name: string) => fnmatch(name.normalize("NFC"), pattern);
  const scope = digest([workspace.root, folder, pattern, source.recursive, source.event]);
  const pathHash = (path: string) => digest([scope, path]);

  function includes(path: string) {
    if (path.length > MAX_PATH || !path.startsWith(prefix)) return false;
    const parts = path.slice(prefix.length).split("/");
    return (
      (source.recursive || parts.length === 1) &&
      parts.length <= MAX_DEPTH + 1 &&
      parts.every(allowedName) &&
      matches(parts.at(-1) ?? "")
    );
  }

  async function collect({ signal, canRead }: ScanOptions) {
    const files = new Map<string, Stats>();
    const folders = [{ path: folder, depth: 0 }];
    let count = 0;
    // При неполном обходе нельзя принять остаток прежнего снимка за удаления.
    const limit = () =>
      new EventProblem("Слишком много файлов или подпапок. Уточните папку или шаблон.");
    for (const dir of folders) {
      signal.throwIfAborted();
      const entry = await sourceEntry(workspace, dir.path);
      if (!entry.info.isDirectory()) throw new EventProblem("Для наблюдения выберите папку.");
      for await (const child of await opendir(entry.abs)) {
        signal.throwIfAborted();
        if (++count > MAX_ENTRIES) throw limit();
        if (child.isSymbolicLink() || !allowedName(child.name)) continue;
        const path = dir.path === "." ? child.name : `${dir.path}/${child.name}`;
        if (child.isDirectory() && source.recursive) {
          if (dir.depth >= MAX_DEPTH || path.length > MAX_PATH) throw limit();
          folders.push({ path, depth: dir.depth + 1 });
        } else if (child.isFile() && matches(child.name)) {
          if (path.length > MAX_PATH) throw limit();
          if (canRead && !canRead(path)) continue;
          const info = await lstat(join(entry.abs, child.name));
          if (!info.isFile() || info.nlink !== 1) continue;
          files.set(path, info);
          if (files.size > MAX_FILES) throw limit();
        }
      }
      if (!sameSourceFile(entry.info, (await sourceEntry(workspace, dir.path)).info))
        throw new EventProblem("Папка изменилась во время проверки. Повторите проверку.");
    }
    return files;
  }

  return { workspace, scope, includes, collect, pathHash };
}

/** Отзыв доступа, замена ссылкой или ошибка чтения не означают удаление. */
export async function missing(workspace: Workspace, path: string) {
  try {
    await sourceEntry(workspace, path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
