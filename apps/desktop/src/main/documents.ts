import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SessionStatusRow } from "@luna/client";
import { type DocumentAction, documentPath, type ProjectDocument } from "../shared/documents.ts";
import { isWithin } from "./paths.ts";

type SessionFolder = Pick<SessionStatusRow, "workdir"> & { materials?: unknown };

interface DocumentDeps {
  session(id: string): Promise<SessionFolder | undefined>;
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}

/** Корень сообщает сервер, а не окно. В «Личном» у каждого чата своя папка. */
async function scope(session: SessionFolder) {
  const { workdir, materials } = session;
  if (!isAbsolute(workdir) || /^[\\/]{2}/.test(workdir)) return null;
  const project = await realpath(workdir);
  if (!("materials" in session)) return { project, root: project, workdir };
  if (typeof materials !== "string" || !isWithin(materials, workdir)) return null;
  const root = join(project, basename(materials));
  if (!(await lstat(root)).isDirectory() || (await realpath(root)) !== root) return null;
  return { project, root, workdir };
}

async function inspect(folder: NonNullable<Awaited<ReturnType<typeof scope>>>, input: string) {
  const path = documentPath(input);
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
  if (!documentPath(local)) return null;
  // Не идём по ссылкам даже в промежуточных каталогах (включая сетевые назначения).
  let file = root;
  for (const part of local.split(sep)) {
    file = join(file, part);
    const info = await lstat(file);
    if (file !== target) {
      if (!info.isDirectory()) return null;
      continue;
    }
    if (!info.isFile() || info.nlink !== 1 || (process.platform !== "win32" && info.mode & 0o111))
      return null;
    const real = await realpath(file);
    if (real !== target || !isWithin(real, root)) return null;
    return { file: real, path: relative(root, real).split(sep).join("/"), size: info.size };
  }
  return null;
}

export function projectDocuments(deps: DocumentDeps) {
  async function folder(id: string) {
    const session = await deps.session(id);
    return session ? scope(session) : null;
  }
  return {
    async describeDocuments(id: string, paths: string[]): Promise<(ProjectDocument | null)[]> {
      const root = await folder(id).catch(() => null);
      if (!root) return paths.map(() => null);
      return Promise.all(
        paths.map(async (input) => {
          const doc = await inspect(root, input).catch(() => null);
          return doc && { path: doc.path, size: doc.size };
        }),
      );
    },
    async openDocument(id: string, input: string, action: DocumentAction): Promise<boolean> {
      try {
        const root = await folder(id);
        const doc = root && (await inspect(root, input));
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
