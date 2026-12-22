import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { canonicalPath, userConfigDir } from "@luna/core";
import { ProfileEdit, ProfileRecord, ProfileRef, type ProfileSpec } from "@luna/protocol";
import { withFileLock, writePrivate } from "../config/files.ts";
import { absolute } from "../server/trust.ts";
import { builtins } from "./presets.ts";

type Entry = { root: string | null; record: ProfileRecord };

function invalid(): never {
  throw new Error("profile_invalid");
}

/** Сервер передаёт уже доверенный корень исходного проекта или null для «Личного». */
function projectKey(root: string): string {
  if (!absolute(root)) invalid();
  try {
    const key = canonicalPath(root);
    if (!lstatSync(key).isDirectory()) invalid();
    return key;
  } catch {
    invalid();
  }
}

function writableRoot(root: string | null, scope: ProfileRef["scope"]): string | null {
  if (scope === "user") return null;
  if (scope !== "project" || root === null) invalid();
  return projectKey(root);
}

function checkDirectory(path: string): void {
  const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) invalid();
}

function regularFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) invalid();
  return true;
}

function readEntries(path: string): Entry[] {
  checkDirectory(path);
  if (!regularFile(path)) return [];
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
    const data = JSON.parse(text);
    if (data?.version !== 1 || !Array.isArray(data.entries) || Object.keys(data).length !== 2)
      invalid();
    const ids = new Set<string>();
    const entries: Entry[] = [];
    for (const entry of data.entries) {
      const record = ProfileRecord.parse(entry.record);
      const { id, scope } = record.ref;
      const root = entry.root;
      if (Object.keys(entry).length !== 2 || ids.has(id) || scope === "builtin") invalid();
      if (scope === "user" ? root !== null : typeof root !== "string" || !absolute(root)) invalid();
      ids.add(id);
      entries.push({ root, record });
    }
    return entries;
  } catch {
    // Не включаем фрагменты JSON и инструкции в ошибки.
    invalid();
  } finally {
    closeSync(fd);
  }
}

function indexFor(
  entries: Entry[],
  root: string | null,
  ref: ProfileRef,
  revision: string,
): number {
  const index = entries.findIndex(
    (e) =>
      e.root === root &&
      e.record.ref.scope === ref.scope &&
      e.record.ref.id === ref.id &&
      e.record.revision === revision,
  );
  if (index < 0) throw new Error("profile_conflict");
  return index;
}

export class ProfileStore {
  private readonly path: string;

  constructor(env: Record<string, string | undefined>) {
    this.path = join(userConfigDir(env), "profiles.json");
  }

  list(root: string | null): ProfileRecord[] {
    const key = root === null ? null : projectKey(root);
    const records = [...builtins()];
    for (const entry of readEntries(this.path)) {
      if (entry.root === null || entry.root === key) records.push(entry.record);
    }
    return records;
  }

  save(
    root: string | null,
    scope: ProfileEdit["scope"],
    spec: ProfileSpec,
    previous?: ProfileEdit["previous"],
  ): ProfileRecord {
    const edit = ProfileEdit.safeParse({ scope, spec, previous });
    if (!edit.success) invalid();
    const key = writableRoot(root, scope);
    const prior = edit.data.previous;
    return this.update((entries) => {
      const ref = { scope, id: prior?.id ?? crypto.randomUUID() };
      const index = prior ? indexFor(entries, key, ref, prior.revision) : entries.length;
      const record = { ref, revision: crypto.randomUUID(), spec: edit.data.spec };
      entries[index] = { root: key, record };
      return record;
    });
  }

  remove(root: string | null, ref: ProfileRef, revision: string): void {
    const parsed = ProfileRef.safeParse(ref);
    if (!parsed.success) invalid();
    const key = writableRoot(root, parsed.data.scope);
    this.update((entries) => {
      entries.splice(indexFor(entries, key, parsed.data, revision), 1);
    });
  }

  private update<T>(change: (entries: Entry[]) => T): T {
    const path = this.path;
    const lock = `${path}.lock`;
    checkDirectory(path);
    regularFile(lock);
    regularFile(`${lock}.break`);
    return withFileLock(lock, () => {
      const entries = readEntries(path);
      const result = change(entries);
      // writePrivate следует за ссылками. Публикуем по имени через rename.
      const tmp = `${path}.${crypto.randomUUID()}.tmp`;
      writePrivate(tmp, JSON.stringify({ version: 1, entries }));
      try {
        renameSync(tmp, path);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      return result;
    });
  }
}
