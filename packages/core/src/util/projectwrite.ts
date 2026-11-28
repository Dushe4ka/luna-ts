import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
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
 * `append` — дописать в конец, иначе файл заменяется целиком. Возвращает путь от корня.
 */
export function writeProjectFile(
  workspace: Workspace,
  dirParts: readonly string[],
  name: string,
  text: string,
  mode: "replace" | "append",
): string {
  let dir: string = workspace.root;
  const done: string[] = [];
  for (const part of dirParts) {
    try {
      mkdirSync(join(dir, part));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    done.push(part);
    dir = workspace.resolve(done.join("/"));
  }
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
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    (mode === "append" ? fsConstants.O_APPEND : 0) |
    (NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(target, flags, 0o644);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink > 1) throw new Error(`${rel} is not a plain file`);
    if (mode === "replace") ftruncateSync(fd, 0);
    const data = Buffer.from(text, "utf8");
    for (let off = 0; off < data.length; ) off += writeSync(fd, data, off);
  } finally {
    closeSync(fd);
  }
  return rel;
}
