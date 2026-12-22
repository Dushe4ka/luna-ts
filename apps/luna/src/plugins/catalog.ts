import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";

import { basename, dirname, join } from "node:path";
import { type PluginPolicy, readTextBounded, withFileLock } from "@luna/core";
import {
  type PluginCard,
  PluginCatalogIndex,
  type PluginChange,
  type PluginPage,
} from "@luna/protocol";
import { writePrivate } from "../config/files.ts";
import { curatedCards } from "./curated.ts";
import { catalogUrl, download, MAX_PACKAGE, readLocal } from "./sources.ts";
import { check, installed, library, type PluginContext } from "./store.ts";

type Source = {
  id: string;
  address: string;
  remote: boolean;
  name: string;
  raw: string;
  index: PluginCatalogIndex;
  digest: string;
};
const file = (ctx: PluginContext) => join(library(ctx), "catalogs.json");
const hash = (input: string | Uint8Array) => createHash("sha256").update(input).digest("hex");
const ONE_MB = 1048576;
const MAX_INDEX = 8 * ONE_MB;
const cache = new Map<string, { stamp: string; data: Source[] }>();
function readSources(ctx: PluginContext): Source[] {
  const path = file(ctx);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return [];
  check(st.isFile() && st.nlink === 1);
  const stamp = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join("/");
  const hit = cache.get(path);
  if (hit?.stamp === stamp) return hit.data;
  const data: Source[] = JSON.parse(readTextBounded(path, MAX_INDEX));
  check(Array.isArray(data) && data.length <= 50);
  for (const source of data) {
    check(
      typeof source.address === "string" &&
        typeof source.name === "string" &&
        typeof source.remote === "boolean" &&
        source.id === hash(source.address),
    );
    check(
      typeof source.raw === "string" &&
        Buffer.byteLength(source.raw) <= ONE_MB &&
        hash(source.raw) === source.digest,
      409,
    );
    source.index = PluginCatalogIndex.parse(JSON.parse(source.raw));
    check(source.remote === source.address.startsWith("https://"), 403);
    check(
      source.name ===
        (source.index.name ??
          (source.remote ? catalogUrl(source.address).hostname : basename(source.address))),
      409,
    );
  }
  if (cache.size >= 8) cache.clear();
  cache.set(path, { stamp, data });
  return data;
}
const entryKey = (source: Source, id: string) =>
  hash(JSON.stringify([source.id, source.digest, id]));
export async function refreshSource(
  ctx: PluginContext,
  selected:
    | { path: string; verify?: () => void; identity?: string }
    | { url: string }
    | { id: string },
  policy: PluginPolicy,
  signal: AbortSignal,
): Promise<PluginChange> {
  let address: string;
  let remote: boolean;
  if ("id" in selected) {
    const old = readSources(ctx).find((s) => s.id === selected.id);
    check(old, 409);
    ({ address, remote } = old);
  } else if ("url" in selected) {
    remote = true;
    address = catalogUrl(selected.url).href;
  } else {
    remote = false;
    address = selected.path;
  }
  const bytes = remote
    ? await download(address, policy, signal, ONE_MB)
    : await readLocal(address, signal, ONE_MB, "path" in selected ? selected.identity : undefined);
  if ("path" in selected) selected.verify?.();
  const digest = hash(bytes);
  check(approved({ address, remote, digest }, policy), 403);
  const raw = bytes.toString("utf8");
  check(hash(raw) === digest);
  const index = PluginCatalogIndex.parse(JSON.parse(raw));
  const id = hash(address);
  const name = index.name ?? (remote ? new URL(address).hostname : basename(address));
  const source = { id, address, name, remote, index, digest, raw };
  mkdirSync(library(ctx), { recursive: true, mode: 0o700 });
  check(lstatSync(library(ctx)).isDirectory());
  withFileLock(file(ctx) + ".lock", () => {
    signal.throwIfAborted();
    if ("path" in selected) selected.verify?.();
    const sources = readSources(ctx).filter((s) => s.id !== id);
    sources.push(source);
    const data = JSON.stringify(sources.map(({ index: _, ...source }) => source));
    check(sources.length <= 50 && Buffer.byteLength(data) <= MAX_INDEX, 413);
    writePrivate(file(ctx), data);
    cache.delete(file(ctx));
  });
  return {
    message: `Каталог «${name}» обновлён. Доступно пакетов: ${index.entries.length}.`,
    profiles: [],
    issues: [],
  };
}
function approved(source: Pick<Source, "address" | "remote" | "digest">, policy: PluginPolicy) {
  const pin = policy.catalogDigests?.[source.address];
  if (typeof pin === "string") return source.digest === pin;
  return !source.remote || policy.mode === "online";
}
const publisher = (s: Source) => s.name.slice(0, 220) + " · " + s.id.slice(0, 24);
function supports(entry: PluginCatalogIndex["entries"][number]) {
  return (
    !entry.platforms?.length ||
    entry.platforms.includes(process.platform) ||
    entry.platforms.includes(process.platform + "-" + process.arch)
  );
}
export async function readEntry(
  ctx: PluginContext,
  id: string,
  policy: PluginPolicy,
  signal: AbortSignal,
) {
  for (const source of readSources(ctx)) {
    const item = source.index.entries.find((e) => entryKey(source, e.id) === id);
    if (!item) continue;
    check(approved(source, policy) && supports(item), 403);
    const bytes = source.remote
      ? await download(new URL(item.path, source.address).href, policy, signal)
      : await readLocal(join(dirname(source.address), item.path), signal, MAX_PACKAGE);
    check(hash(bytes) === item.sha256, 409);
    return { bytes, origin: publisher(source), item };
  }
  check(false, 409);
}
export function listLibrary(
  ctx: PluginContext,
  policy: PluginPolicy,
  query = "",
  cursor = 0,
  limit = 40,
): PluginPage {
  const q = query.toLowerCase().trim();
  const feeds = readSources(ctx).filter((source) => approved(source, policy));
  const items: PluginCard[] = [];
  let total = 0;
  const end = cursor + Math.max(1, Math.min(100, limit));
  function matches(name: string, origin: string, desc: string) {
    if (q && ![name, origin, desc].some((v) => v.toLowerCase().includes(q))) return false;
    total++;
    return total > cursor && total <= end;
  }
  const local = installed(ctx)
    .map((p) => p.card)
    .sort((a, b) => Number(b.favorite) - Number(a.favorite));
  const updates = new Map<string, PluginCard>();
  for (const p of local)
    if (matches(p.name, p.origin, p.description)) {
      items.push(p);
      updates.set(JSON.stringify([p.name, p.origin]), p);
    }
  for (const item of curatedCards(policy)) {
    const installedCopy = local.find((p) => p.name === item.name && p.origin === item.origin);
    if (installedCopy) {
      installedCopy.curated = item.curated;
      if (item.version.localeCompare(installedCopy.version, "en", { numeric: true }) > 0) {
        installedCopy.update = item.version;
        installedCopy.updateEntry = item.id;
      }
    } else if (matches(item.name, item.origin, item.description)) items.push(item);
  }
  for (const source of feeds)
    for (const e of source.index.entries) {
      const old = updates.get(JSON.stringify([e.name, publisher(source)]));
      if (
        old &&
        supports(e) &&
        e.version.localeCompare(old.update ?? old.version, "en", { numeric: true }) > 0
      ) {
        old.update = e.version;
        old.updateEntry = entryKey(source, e.id);
        if (source.remote) old.remoteUrl = new URL(e.path, source.address).href;
      }
      if (!matches(e.name, source.name, e.description ?? "")) continue;
      items.push({
        id: entryKey(source, e.id),
        origin: source.name,
        ...(source.remote ? { remoteUrl: new URL(e.path, source.address).href } : {}),
        format: "portable",
        scope: "user",
        name: e.name,
        version: e.version,
        description: e.description ?? "",
        parts: [],
        issues: supports(e) ? [] : ["Для этой системы пакет не подходит."],
        revision: e.sha256,
        installed: false,
        enabled: false,
        favorite: false,
        rollback: false,
        profiles: [],
      });
    }
  return {
    items,
    total,
    mode: policy.mode,
    sources: feeds.map(({ id, name }) => ({ id, name })),
    ...(total > end ? { next: end } : {}),
  };
}
