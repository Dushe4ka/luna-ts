import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SessionStatusRow } from "@luna/client";
import {
  DOCUMENT_BATCH,
  type DocumentAction,
  documentPath,
  type ProjectDocument,
  SOURCE_TEXT,
  sourcePreview,
} from "../shared/documents.ts";
import { isWithin } from "./paths.ts";

type SessionFolder = Pick<SessionStatusRow, "workdir"> & { materials?: unknown };

interface DocumentDeps {
  session(id: string, sourceKey?: string): Promise<SessionFolder | undefined>;
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}

/** Корень сообщает сервер, а не окно. В «Личном» у каждого чата своя папка. */
async function scope(session: SessionFolder) {
  const { workdir, materials } = session;
  if (!isAbsolute(workdir) || /^[\\/]{2}/.test(workdir)) return null;
  const project = await realpath(workdir);
  if (!("materials" in session)) return { project, root: project, workdir };
  // Сервер выделяет одну непосредственную подпапку на чат. Не сводим другой путь к basename.
  if (
    typeof materials !== "string" ||
    !isAbsolute(materials) ||
    !isWithin(materials, workdir) ||
    relative(workdir, materials) !== basename(materials)
  )
    return null;
  const root = join(project, basename(materials));
  if (!(await lstat(root)).isDirectory() || (await realpath(root)) !== root) return null;
  return { project, root, workdir };
}

async function inspect(
  folder: NonNullable<Awaited<ReturnType<typeof scope>>>,
  input: string,
  preview: boolean | "source" = false,
) {
  const path = documentPath(input, preview);
  if (!path) return null;
  const { project, root, workdir } = folder;
  // Windows может вернуть другое написание диска или каталога после realpath.
  // Переносим только относительный остаток пути на проверенный корень сервера.
  const absolute = isAbsolute(path);
  const base = absolute && isWithin(path, workdir) ? workdir : project;
  const fromProject = absolute || (project !== root && path.startsWith(`${basename(root)}/`));
  if (absolute && !isWithin(path, base)) return null;
  const target = resolve(fromProject ? project : root, absolute ? relative(base, path) : path);
  if (!isWithin(target, root)) return null;
  const local = relative(root, target);
  if (!documentPath(local, preview)) return null;
  // Не идём по ссылкам даже в промежуточных каталогах (включая сетевые назначения).
  let file = root;
  for (const part of local.split(sep)) {
    file = join(file, part);
    const info = await lstat(file, { bigint: true });
    if (file !== target) {
      if (!info.isDirectory()) return null;
      continue;
    }
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      (process.platform !== "win32" &&
        info.mode & 0o111n &&
        !(preview === "source" && SOURCE_TEXT.test(local)))
    )
      return null;
    const real = await realpath(file);
    if (real !== target || !isWithin(real, root)) return null;
    return {
      file: real,
      path: relative(root, real).split(sep).join("/"),
      size: Number(info.size),
      stat: info,
    };
  }
  return null;
}

const PREVIEW_LIMIT = 25 * 1024 * 1024;
const RANGE_LIMIT = 1024 * 1024;
const BLOCK_SIZE = 256 * 1024;
const PREVIEW_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export function validProjectRange(offset: number, length: number): boolean {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(length) &&
    offset >= 0 &&
    length >= 1 &&
    length <= RANGE_LIMIT &&
    offset <= PREVIEW_LIMIT - length
  );
}

function fingerprint(stat: BigIntStats): string {
  const { dev, ino, size, mode, nlink, mtimeNs, ctimeNs } = stat;
  return [dev, ino, size, mode, nlink, mtimeNs, ctimeNs].join(":");
}

async function readBytes(handle: FileHandle, offset: number, length: number) {
  const bytes = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    const count = Math.min(RANGE_LIMIT, length - done);
    const { bytesRead } = await handle.read(bytes, done, count, offset + done);
    if (bytesRead === 0) return null;
    done += bytesRead;
  }
  return bytes;
}

export function projectDocuments(deps: DocumentDeps) {
  // Для текущих снимков держим только хеши блоков. Даже при восстановленном
  // времени записи выдаём ровно те байты, которые были сверены при открытии.
  const snapshots = new Map<string, { revision: string; blocks: string[] }>();

  async function verify(handle: FileHandle, size: number, revision: string) {
    const hash = createHash("sha256");
    const blocks: string[] = [];
    for (let offset = 0; offset < size; offset += BLOCK_SIZE) {
      const bytes = await readBytes(handle, offset, Math.min(BLOCK_SIZE, size - offset));
      if (!bytes) return null;
      hash.update(bytes);
      blocks.push(createHash("sha256").update(bytes).digest("hex"));
    }
    return hash.digest("hex") === revision ? blocks : null;
  }

  async function folder(id: string, sourceKey?: string) {
    const session = await deps.session(id, sourceKey);
    return session ? scope(session) : null;
  }

  async function withPreview<T>(
    id: string,
    input: string,
    read: (
      handle: FileHandle,
      info: { size: number; version: string; revision?: string },
    ) => Promise<T | null>,
  ): Promise<T | null> {
    try {
      const source = sourcePreview(input);
      // Сервер сопоставляет ключ только с уже разрешённой ссылкой этой сессии.
      const key = source
        ? createHash("sha256")
            .update(JSON.stringify([id, source.path, source.revision]))
            .digest("hex")
        : undefined;
      const scopeBefore = await folder(id, key);
      if (!scopeBefore) return null;
      const path = source?.path ?? input;
      const preview = source ? "source" : true;
      const doc = await inspect(scopeBefore, path, preview);
      if (!doc || doc.size > PREVIEW_LIMIT) return null;
      const snapshot = fingerprint(doc.stat);
      // Привязываем версию к задаче и файлу, не раскрывая окну путь и системные атрибуты.
      const version = createHash("sha256")
        .update(JSON.stringify([id, scopeBefore.root, doc.file, snapshot]))
        .digest("hex");
      const handle = await open(doc.file, PREVIEW_FLAGS);
      try {
        const unchanged = async () => {
          const stat = await handle.stat({ bigint: true });
          return stat.isFile() && stat.nlink === 1n && fingerprint(stat) === snapshot;
        };
        if (!(await unchanged())) return null;
        const result = await read(handle, {
          size: doc.size,
          version,
          ...(source ? { revision: source.revision } : {}),
        });
        if (result === null) return null;
        // Во время чтения могли отозвать доверие, сменить сессию или заменить файл.
        const scopeAfter = await folder(id, key);
        if (!scopeAfter || scopeAfter.root !== scopeBefore.root) return null;
        const current = await inspect(scopeAfter, path, preview);
        if (
          !current ||
          current.file !== doc.file ||
          fingerprint(current.stat) !== snapshot ||
          !(await unchanged())
        )
          return null;
        return result;
      } finally {
        await handle.close();
      }
    } catch {
      // Системные ошибки с путями не должны попадать в renderer.
      return null;
    }
  }

  return {
    async projectPreviewInfo(id: string, input: string) {
      const info = await withPreview(id, input, async (handle, { size, version, revision }) => {
        if (!revision) return { size, version, source: null };
        const blocks = await verify(handle, size, revision);
        return blocks ? { size, version, source: { revision, blocks } } : null;
      });
      if (!info) return null;
      const { size, version, source } = info;
      if (!source) return { size, version };
      snapshots.delete(version);
      const oldest = snapshots.keys().next().value;
      if (oldest !== undefined && snapshots.size >= DOCUMENT_BATCH) snapshots.delete(oldest);
      snapshots.set(version, source);
      return { size, version: source.revision };
    },
    async readProjectRange(
      id: string,
      input: string,
      version: string,
      offset: number,
      length: number,
    ): Promise<Uint8Array | null> {
      if (!validProjectRange(offset, length)) return null;
      return withPreview(id, input, async (handle, info) => {
        if (offset + length > info.size) return null;
        if (!info.revision)
          return version === info.version ? readBytes(handle, offset, length) : null;
        if (info.revision !== version) return null;
        const snapshot = snapshots.get(info.version);
        if (!snapshot || snapshot.revision !== version) return null;
        const result = new Uint8Array(length);
        for (
          let index = Math.floor(offset / BLOCK_SIZE);
          index * BLOCK_SIZE < offset + length;
          index++
        ) {
          const start = index * BLOCK_SIZE;
          const bytes = await readBytes(handle, start, Math.min(BLOCK_SIZE, info.size - start));
          if (!bytes || createHash("sha256").update(bytes).digest("hex") !== snapshot.blocks[index])
            return null;
          result.set(
            bytes.subarray(Math.max(0, offset - start), offset + length - start),
            Math.max(0, start - offset),
          );
        }
        return result;
      });
    },
    async readProjectPreview(id: string, input: string): Promise<Uint8Array | null> {
      if (sourcePreview(input)) return null;
      return withPreview(id, input, (handle, info) => readBytes(handle, 0, info.size));
    },
    async describeDocuments(
      id: string,
      paths: string[],
      preview = false,
    ): Promise<(ProjectDocument | null)[]> {
      const root = await folder(id).catch(() => null);
      if (!root) return paths.map(() => null);
      return Promise.all(
        paths.map(async (input) => {
          const doc = await inspect(root, input, preview).catch(() => null);
          return doc && { path: doc.path, size: doc.size };
        }),
      );
    },
    async openDocument(id: string, input: string, action: DocumentAction): Promise<boolean> {
      try {
        const root = await folder(id);
        const doc = root && (await inspect(root, input, action === "reveal"));
        if (!doc) return false;
        if (action === "open") return (await deps.openPath(doc.file)) === "";
        if (action !== "reveal") return false;
        deps.showItemInFolder(doc.file);
        return true;
      } catch {
        // Не передаём системные ошибки с абсолютными путями в окно.
        return false;
      }
    },
  };
}
