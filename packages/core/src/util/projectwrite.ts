import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  type Stats,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { AbsPath } from "../platform/paths.ts";
import type { Workspace } from "../workspace.ts";

/** Запись не идёт через симлинк на месте файла (на Windows флага нет — там `lstat`). */
const NOFOLLOW: number | undefined = fsConstants.O_NOFOLLOW;

/**
 * Служебная запись Luna внутри проекта (`.luna/tool-output/…`, `.luna/memory/…`), путь
 * которой модель может подменить ссылками. Каталоги создаются по одному, и каждый после
 * создания разрешается через `Workspace` (симлинк `.luna` или подкаталога наружу — ошибка,
 * `mkdir` за пределами корня не идёт). Сам файл открывается без следования по симлинку
 * (`O_NOFOLLOW`; на Windows флага нет — симлинк отсекает `lstat`, между ним и `open`
 * остаётся окно гонки), с `O_NONBLOCK` (FIFO на месте файла — ENXIO, а не вечное ожидание
 * читателя) и без `O_TRUNC`: пишется, только если это обычный файл без других жёстких
 * ссылок, иначе запись пошла бы в чужой файл проекта мимо политики и /undo.
 *
 * `append` — дописать в конец; `create` — только новый файл (`O_EXCL`: существующий — ошибка
 * `EEXIST`, даже если он появился мгновение назад); `replace` — заменить целиком. Возвращает
 * путь от корня.
 * Синхронный вариант — для `appendNote` (как Python); цикл агента берёт `writeProjectFileAsync`.
 */
export function writeProjectFile(
  workspace: Workspace,
  dirParts: readonly string[],
  name: string,
  text: string,
  mode: WriteMode,
): string {
  const { target, rel } = prepare(workspace, dirParts, name);
  const fd = openSync(target, openFlags(mode), 0o644);
  try {
    checkPlain(fstatSync(fd), rel);
    if (mode === "replace") ftruncateSync(fd, 0);
    const data = Buffer.from(text, "utf8");
    for (let off = 0; off < data.length; ) off += writeSync(fd, data, off);
  } finally {
    closeSync(fd);
  }
  return rel;
}

/** То же, что `writeProjectFile`, но открытие и запись не блокируют цикл событий. */
export async function writeProjectFileAsync(
  workspace: Workspace,
  dirParts: readonly string[],
  name: string,
  text: string,
  mode: WriteMode,
): Promise<string> {
  const { target, rel } = prepare(workspace, dirParts, name);
  const handle = await open(target, openFlags(mode), 0o644);
  try {
    checkPlain(await handle.stat(), rel);
    if (mode === "replace") await handle.truncate(0);
    await handle.writeFile(text, "utf8");
  } finally {
    await handle.close();
  }
  return rel;
}

export type WriteMode = "replace" | "append" | "create";

/**
 * Создать каталоги `dirParts` под корнем по одному: каждый после `mkdir` разрешается через
 * `Workspace` (ссылка наружу — `ToolError`, следующий `mkdir` за корнем не идёт).
 * Возвращает разрешённый путь последнего каталога.
 */
export function ensureProjectDir(workspace: Workspace, dirParts: readonly string[]): AbsPath {
  let dir: AbsPath = workspace.root;
  const done: string[] = [];
  for (const part of dirParts) {
    try {
      mkdirSync(join(dir, part));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    done.push(part);
    dir = workspace.resolve(`./${done.join("/")}`);
  }
  return dir;
}

/** Каталоги по одному через `Workspace`; на Windows — отказ, если файл уже симлинк. */
function prepare(
  workspace: Workspace,
  dirParts: readonly string[],
  name: string,
): { target: string; rel: string } {
  const dir = ensureProjectDir(workspace, dirParts);
  const rel = [...dirParts, name].join("/");
  const target = join(dir, name);
  if (NOFOLLOW === undefined) {
    let link = false;
    try {
      link = lstatSync(target).isSymbolicLink();
    } catch {
      // файла ещё нет
    }
    if (link) throw new Error(`${rel} is a symbolic link`);
  }
  return { target, rel };
}

const openFlags = (mode: WriteMode): number =>
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  (mode === "append" ? fsConstants.O_APPEND : 0) |
  (mode === "create" ? fsConstants.O_EXCL : 0) |
  (NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

function checkPlain(info: Stats, rel: string): void {
  if (!info.isFile() || info.nlink > 1) throw new Error(`${rel} is not a plain file`);
}
