import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { lstat, mkdir, mkdtemp, open, opendir, readdir, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { canonicalPath, processAlive, userConfigDir, withFileLockAsync } from "@luna/core";
import { PackageManifest, PluginCard, ProfileRef } from "@luna/protocol";
import { writePrivate } from "../config/files.ts";
import { tokenKey, usesToken, writeToken } from "../extensions/mcp-token.ts";

export type PluginContext = {
  env: Record<string, string | undefined>;
  root: string | null;
  sessionId: string;
};
type Grant = {
  profile: ProfileRef;
  root: string | null;
  generation?: string;
  launches?: Record<string, string>;
  logins?: Record<string, string>;
};
export type InstalledPlugin = { card: PluginCard; dir: string; digest: string; grants?: Grant[] };
export function grantFor(item: InstalledPlugin, profile: ProfileRef) {
  return item.grants?.find((g) => sameProfile(g.profile, profile));
}
export type Version = { manifest: PackageManifest; origin: string; digest: string };
export type Entry = {
  id: string;
  revision: string;
  root: string | null;
  favorite: boolean;
  current: Version;
  previous?: Version;
  grants: Grant[];
};

export class PluginStoreError extends Error {
  constructor(readonly status: 400 | 403 | 409 | 413) {
    super(
      {
        400: "invalid_package",
        403: "policy_denied",
        409: "revision_conflict",
        413: "package_too_large",
      }[status],
    );
  }
}
export function check(condition: unknown, status: 400 | 403 | 409 | 413 = 400): asserts condition {
  if (!condition) throw new PluginStoreError(status);
}

export function project(ctx: PluginContext) {
  if (ctx.root === null) return null;
  check(isAbsolute(ctx.root), 403);
  try {
    const path = canonicalPath(ctx.root);
    check(lstatSync(path).isDirectory(), 403);
    return path;
  } catch {
    throw new PluginStoreError(403);
  }
}
export const library = (ctx: PluginContext) => join(userConfigDir(ctx.env), "plugins");
const objects = (ctx: PluginContext) => join(library(ctx), "objects");
const objectDir = (ctx: PluginContext, digest: string) => join(objects(ctx), digest);
const indexFile = (ctx: PluginContext) => join(library(ctx), "index.json");
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function directory(path: string, create = false) {
  const info = stat(path);
  if (info) check(info.isDirectory());
  else if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
}
function checkHome(ctx: PluginContext, create = false) {
  directory(userConfigDir(ctx.env), create);
  directory(library(ctx), create);
}
function checkIndex(path: string) {
  const info = stat(path);
  if (info) check(info.isFile() && info.nlink === 1);
  return !!info;
}
function version(v: Version): Version {
  check(typeof v.digest === "string" && /^[a-f0-9]{64}$/.test(v.digest));
  check(typeof v.origin === "string" && v.origin.length > 0 && v.origin.length <= 256);
  return { digest: v.digest, origin: v.origin, manifest: PackageManifest.parse(v.manifest) };
}
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
export function readIndex(ctx: PluginContext, isolateInvalid = false): Entry[] {
  checkHome(ctx);
  const path = indexFile(ctx);
  if (!checkIndex(path)) return [];
  const fd = openSync(path, readFlags);
  try {
    const data = JSON.parse(readFileSync(fd, "utf8"));
    check(data.version === 1 && Array.isArray(data.entries));
    const ids = new Set<string>();
    const parsed: Entry[] = [];
    for (const e of data.entries as Entry[]) {
      try {
        check(
          typeof e.id === "string" &&
            e.id.length > 0 &&
            !ids.has(e.id) &&
            typeof e.revision === "string" &&
            e.revision.length > 0 &&
            typeof e.favorite === "boolean",
        );
        ids.add(e.id);
        check(e.root === null || isAbsolute(e.root));
        const grants = e.grants.map(({ profile, root, generation, launches, logins }) => {
          const ref = ProfileRef.parse(profile);
          if (ref.scope === "project")
            check(typeof root === "string" && isAbsolute(root) && (!e.root || root === e.root));
          else check(root === e.root && (ref.scope === "user" || ref.id === "main"));
          check(
            generation === undefined || (typeof generation === "string" && generation.length > 0),
          );
          for (const stamps of [launches, logins])
            if (stamps !== undefined)
              check(
                stamps &&
                  typeof stamps === "object" &&
                  !Array.isArray(stamps) &&
                  Object.values(stamps).every(
                    (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
                  ),
              );
          return {
            profile: ref,
            root,
            ...(generation ? { generation } : {}),
            ...(launches ? { launches } : {}),
            ...(logins ? { logins } : {}),
          };
        });
        parsed.push({
          id: e.id,
          revision: e.revision,
          favorite: e.favorite,
          root: e.root,
          grants,
          current: version(e.current),
          ...(e.previous ? { previous: version(e.previous) } : {}),
        });
      } catch (err) {
        if (!isolateInvalid) throw err;
      }
    }
    return parsed;
  } catch {
    throw new PluginStoreError(400);
  } finally {
    closeSync(fd);
  }
}
export function cardFor(e: Entry, root: string | null): PluginCard {
  const profiles = e.grants.filter((g) => g.root === null || g.root === root).map((g) => g.profile);
  return PluginCard.parse({
    ...e.current.manifest,
    id: e.id,
    revision: e.revision,
    origin: e.current.origin,
    scope: e.root === null ? "user" : "project",
    favorite: e.favorite,
    installed: true,
    rollback: !!e.previous,
    profiles,
    hasOtherGrants: e.grants.length > profiles.length,
    enabled: profiles.length > 0,
  });
}
export function installed(ctx: PluginContext): InstalledPlugin[] {
  if (ctx.env.LUNA_DISABLE_PLUGINS === "1") return [];
  const root = project(ctx);
  return readIndex(ctx, true)
    .filter((e) => e.root === null || e.root === root)
    .map((e) => ({
      card: cardFor(e, root),
      grants: e.grants.filter((g) => g.root === null || g.root === root),
      dir: objectDir(ctx, e.current.digest),
      digest: e.current.digest,
    }));
}
export function target(entries: Entry[], root: string | null, id: string, revision?: string) {
  const entry = entries.find((e) => e.id === id && (e.root === null || e.root === root));
  check(entry && (revision === undefined || entry.revision === revision), 409);
  return entry;
}

export const MIB = 1024 * 1024;
export type Tree = ReadonlyMap<string, Uint8Array>;
function fingerprint(files: [string, string][]) {
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}
export async function treeDigest(tree: Tree, signal: AbortSignal) {
  const files: [string, string][] = [];
  let budget = 0;
  for (const [path, data] of tree) {
    const hash = createHash("sha256");
    for (let offset = 0; offset < data.length; offset += MIB) {
      signal.throwIfAborted();
      const chunk = data.subarray(offset, offset + MIB);
      hash.update(chunk);
      budget += chunk.length;
      if (budget >= 4 * MIB) {
        budget = 0;
        await yieldLoop();
      }
    }
    files.push([path.normalize("NFC"), hash.digest("hex")]);
  }
  return fingerprint(files);
}

/** Проверяем весь объект, включая новые файлы и подмену обычных файлов ссылками. */
export async function verifyObject(ctx: PluginContext, digest: string, signal: AbortSignal) {
  signal.throwIfAborted();
  checkHome(ctx);
  directory(objects(ctx));
  const files: [string, string][] = [];
  const buffer = Buffer.allocUnsafe(MIB);
  let total = 0;
  async function visit(dir: string, prefix: string, depth: number) {
    check(depth <= 32 && (await lstat(dir)).isDirectory(), 409);
    const children = await opendir(dir);
    for await (const child of children) {
      signal.throwIfAborted();
      const path = join(dir, child.name);
      const name = prefix + child.name.normalize("NFC");
      const info = await lstat(path);
      if (info.isDirectory()) {
        const count = files.length;
        await visit(path, `${name}/`, depth + 1);
        check(files.length > count, 409);
        continue;
      }
      total += info.size;
      check(info.isFile() && info.nlink === 1 && files.length < 4096 && total <= 256 * MIB, 409);
      const file = await open(path, readFlags);
      try {
        const hash = createHash("sha256");
        const opened = await file.stat();
        check(opened.ino === info.ino && opened.dev === info.dev && opened.isFile(), 409);
        let offset = 0;
        while (offset < info.size) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(
            buffer,
            0,
            Math.min(MIB, info.size - offset),
            offset,
          );
          check(bytesRead, 409);
          offset += bytesRead;
          hash.update(buffer.subarray(0, bytesRead));
        }
        const end = await file.stat();
        check(end.size === info.size && end.ctimeMs === info.ctimeMs && end.nlink === 1, 409);
        files.push([name, hash.digest("hex")]);
      } finally {
        await file.close();
      }
    }
  }
  await visit(objectDir(ctx, digest), "", 1);
  signal.throwIfAborted();
  check(fingerprint(files) === digest, 409);
}

// Избранное, чужие выдачи и ревизия редактора не меняют разрешённый объект.
function content(card: PluginCard) {
  const { revision, favorite, profiles, enabled, rollback, update, hasOtherGrants, ...value } =
    card;
  return JSON.stringify(value);
}
function current(ctx: PluginContext, item: InstalledPlugin, profile?: ProfileRef) {
  const found = installed(ctx).find((i) => i.card.id === item.card.id);
  check(
    found &&
      found.digest === item.digest &&
      found.dir === item.dir &&
      content(found.card) === content(item.card) &&
      (!profile ||
        JSON.stringify(grantFor(found, profile)) === JSON.stringify(grantFor(item, profile))),
    409,
  );
  return found.card;
}
export async function verifyInstalled(
  ctx: PluginContext,
  item: InstalledPlugin,
  signal = new AbortController().signal,
  profile?: ProfileRef,
) {
  current(ctx, item, profile);
  await verifyObject(ctx, item.digest, signal);
  current(ctx, item, profile);
}

async function publish(ctx: PluginContext, tree: Tree, digest: string, signal: AbortSignal) {
  checkHome(ctx);
  directory(objects(ctx));
  const dir = objectDir(ctx, digest);
  if (stat(dir)) {
    await verifyObject(ctx, digest, signal);
    return false;
  }
  const temp = await mkdtemp(join(objects(ctx), ".stage-"));
  try {
    for (const [name, data] of tree) {
      signal.throwIfAborted();
      const path = join(temp, name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const fd = await open(path, "wx", 0o600);
      try {
        await fd.writeFile(data, { signal });
        await fd.sync();
      } finally {
        await fd.close();
      }
    }
    signal.throwIfAborted();
    checkHome(ctx);
    directory(objects(ctx));
    await rename(temp, dir);
    return true;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function referenced(entries: Entry[]) {
  return new Set(
    entries.flatMap((e) =>
      e.previous ? [e.current.digest, e.previous.digest] : [e.current.digest],
    ),
  );
}
function tokenKeys(entries: Entry[]) {
  const keys = new Set<string>();
  for (const entry of entries)
    for (const part of entry.current.manifest.parts)
      if (usesToken(part)) keys.add(tokenKey(entry.id, entry.root, part));
  return keys;
}
type Mutation<T> = {
  value: T;
  object?: { tree: Tree; digest: string };
  credential?: { key: string; read?: () => string };
  logins?: ((dir: string) => () => void)[];
};
/** Все изменения перечитывают индекс под одной межпроцессной блокировкой. */
export async function mutate<T>(
  ctx: PluginContext,
  signal: AbortSignal,
  fn: (entries: Entry[], root: string | null) => Promise<Mutation<T>>,
) {
  signal.throwIfAborted();
  checkHome(ctx, true);
  const root = project(ctx);
  const path = indexFile(ctx);
  return withFileLockAsync(
    `${path}.lock`,
    async () => {
      signal.throwIfAborted();
      check(project(ctx) === root, 409);
      const entries = readIndex(ctx);
      const before = referenced(entries);
      const previousTokens = tokenKeys(entries);
      // Формат имени из writePrivate. Сторонние файлы в каталоге библиотеки не трогаем.
      for (const name of await readdir(library(ctx))) {
        if (/^\.index\.json\.\d+\.[0-9a-z]{8}\.tmp$/.test(name))
          await rm(join(library(ctx), name), { force: true });
      }
      directory(objects(ctx), true);
      for (const name of await readdir(objects(ctx))) {
        if (/^\.stage-[a-zA-Z0-9]{6}$/.test(name))
          await rm(join(objects(ctx), name), { recursive: true, force: true });
      }
      const { value, object, credential, logins } = await fn(entries, root);
      signal.throwIfAborted();
      const created = object && (await publish(ctx, object.tree, object.digest, signal));
      let added: string | undefined;
      const undoLogins: (() => void)[] = [];
      try {
        signal.throwIfAborted();
        check(project(ctx) === root, 409);
        checkHome(ctx);
        directory(objects(ctx));
        checkIndex(path);
        for (const restore of logins ?? [])
          undoLogins.push(restore(join(userConfigDir(ctx.env), "mcp-tokens")));
        const active = tokenKeys(entries);
        // У предыдущей версии нет доступа даже после отката. При сбое записи
        // индекса доступ лучше потерять, чем оставить старый токен новой версии.
        if (credential) {
          check(active.has(credential.key), 409);
          writeToken(ctx.env, credential.key, credential.read?.());
          if (!previousTokens.has(credential.key)) added = credential.key;
        }
        for (const key of previousTokens) if (!active.has(key)) writeToken(ctx.env, key);
        writePrivate(path, JSON.stringify({ version: 1, entries }));
      } catch (err) {
        for (const undo of undoLogins) undo();
        if (added) writeToken(ctx.env, added);
        if (created && object && !before.has(object.digest))
          await rm(objectDir(ctx, object.digest), { recursive: true, force: true });
        throw err;
      }
      revoke(ctx, entries);
      const after = referenced(entries);
      for (const digest of before) if (!after.has(digest)) await collect(ctx, digest);
      return value;
    },
    { staleMs: 15 * 60_000 },
  );
}

export function sameProfile(a: ProfileRef, b: ProfileRef) {
  return a.scope === b.scope && a.id === b.id;
}

type Operation = {
  home: string;
  id: string;
  digest: string;
  profile: ProfileRef;
  root: string | null;
  generation: string | undefined;
  hold: boolean;
  external: boolean;
  controller: AbortController;
};
const operations = new Set<Operation>();
export function activeOperations(ctx: PluginContext, id: string) {
  return [...operations].filter((op) => !op.hold && op.home === library(ctx) && op.id === id);
}
function revoke(ctx: PluginContext, entries: Entry[]) {
  for (const op of operations) {
    if (op.home !== library(ctx)) continue;
    const entry = entries.find((e) => e.id === op.id);
    if (
      entry?.current.digest !== op.digest ||
      !entry.grants.some(
        (g) =>
          g.generation === op.generation &&
          g.root === op.root &&
          sameProfile(g.profile, op.profile),
      )
    )
      op.controller.abort();
  }
}
// Маркер создаётся до последней проверки индекса. Удаление проверяет маркеры уже
// после публикации индекса, поэтому новый владелец не может опоздать к сборке мусора.
const leases = (ctx: PluginContext) => join(library(ctx), "leases");
const leaseName = /^([a-f0-9]{64})\.(\d+)\.[a-f0-9-]{36}$/;
async function held(ctx: PluginContext, digest: string) {
  const dir = leases(ctx);
  if (!stat(dir)) return false;
  directory(dir);
  for (const name of await readdir(dir)) {
    const match = leaseName.exec(name);
    if (match?.[1] !== digest) continue;
    if (processAlive(Number(match[2]))) return true;
    await rm(join(dir, name), { force: true });
  }
  return false;
}
async function collect(ctx: PluginContext, digest: string) {
  if ([...operations].some((op) => op.home === library(ctx) && op.digest === digest)) return;
  try {
    if (await held(ctx, digest)) return;
    await verifyObject(ctx, digest, new AbortController().signal);
    await rm(objectDir(ctx, digest), { recursive: true, force: true });
  } catch {
    /* Изменённые или занятые копии сохраняем. */
  }
}

// Изменения другого процесса. Один наблюдатель на библиотеку, пока есть владельцы.
const observers = new Map<string, ReturnType<typeof setInterval>>();
function observe(ctx: PluginContext, home: string) {
  if (observers.has(home)) return;
  const timer = setInterval(() => {
    try {
      revoke(ctx, ctx.env.LUNA_DISABLE_PLUGINS === "1" ? [] : readIndex(ctx, true));
    } catch {
      revoke(ctx, []);
    }
  }, 500);
  timer.unref();
  observers.set(home, timer);
}

/** Держать до завершения операции, даже если провайдер ещё не подтвердил отмену. */
export function acquirePlugin(
  ctx: PluginContext,
  item: InstalledPlugin,
  profile: ProfileRef,
  external = false,
  hold = false,
) {
  const card = current(ctx, item, profile);
  check(
    card.profiles.some((p) => sameProfile(p, profile)),
    403,
  );
  const op: Operation = {
    home: library(ctx),
    id: card.id,
    digest: item.digest,
    profile: { ...profile },
    root: profile.scope === "project" || card.scope === "project" ? project(ctx) : null,
    external,
    hold,
    generation: grantFor(item, profile)?.generation,
    controller: new AbortController(),
  };
  directory(leases(ctx), true);
  const marker = join(leases(ctx), `${item.digest}.${process.pid}.${randomUUID()}`);
  closeSync(openSync(marker, "wx", 0o600));
  try {
    current(ctx, item, profile);
  } catch (err) {
    unlinkSync(marker);
    throw err;
  }
  operations.add(op);
  observe(ctx, op.home);
  return {
    signal: op.controller.signal,
    async release() {
      if (!operations.delete(op)) return;
      if (![...operations].some((other) => other.home === op.home)) {
        clearInterval(observers.get(op.home));
        observers.delete(op.home);
      }
      directory(leases(ctx));
      unlinkSync(marker);
      // В аварийном режиме освобождаем маркер, не открывая потенциально повреждённый индекс.
      if (ctx.env.LUNA_DISABLE_PLUGINS === "1" || referenced(readIndex(ctx, true)).has(op.digest))
        return;
      await withFileLockAsync(`${indexFile(ctx)}.lock`, async () => {
        if (!referenced(readIndex(ctx)).has(op.digest)) await collect(ctx, op.digest);
      });
    },
  };
}
