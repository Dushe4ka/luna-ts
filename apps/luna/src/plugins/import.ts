import { randomUUID } from "node:crypto";
import { setImmediate as yieldLoop } from "node:timers/promises";
import {
  ImportReview,
  PackageManifest,
  type PluginCard,
  type ProbeRequest,
  partId,
} from "@luna/protocol";
import { tokenKey, usesToken } from "../extensions/mcp-token.ts";
import type { ProbeDraft } from "../extensions/oauth-draft.ts";
import { type Capabilities, checkDependencies } from "./manifest.ts";
import {
  cardFor,
  check,
  type Entry,
  library,
  MIB,
  mutate,
  type PluginContext,
  project,
  readIndex,
  type Tree,
  target,
  treeDigest,
  type Version,
} from "./store.ts";

// Только в памяти до подтверждения или истечения просмотра. Не часть manifest/verified.
type Proof = { credential?: () => string };
export type StageInput = Proof & {
  draft?: ProbeDraft;
  tree: Tree;
  manifest: PackageManifest;
  origin: string;
  scope: "user" | "project";
  replaceId?: string;
  recheck?: (signal: AbortSignal) => Promise<Tree>;
};
type Checked = {
  name: string;
  url: string;
  oauth: boolean;
  tools: string[];
  fingerprint: string;
  connectionId: string;
};
type Pending = Proof & {
  drafts: ProbeDraft[];
  verified?: Checked[];
  review: ImportReview;
  manifest: PackageManifest;
  digest: string;
  owner: string;
  read: (signal: AbortSignal) => Promise<Tree>;
  timer: ReturnType<typeof setTimeout>;
  release: () => void;
};
const reviews = new Map<string, Pending>();
const ttl = 600_000;
let pendingBytes = 0;
let pendingCount = 0;

function expire(id: string) {
  const pending = reviews.get(id);
  if (!pending) return;
  clearTimeout(pending.timer);
  reviews.delete(id);
  pending.release();
}

// Один резерв на разбор, ожидание выбора, очередь lock и публикацию.
// Не выталкиваем действующий просмотр другой сессии при нехватке места.
function reserve(tree: Tree, manifest: PackageManifest) {
  const now = Date.now();
  for (const [id, r] of reviews) if (r.review.expiresAt <= now) expire(id);
  check(tree.size <= 4096 && pendingCount < 128, 413);
  const buffers = new Set<ArrayBufferLike>();
  let bytes = 16384 + 4 * JSON.stringify(manifest).length;
  for (const [path, view] of tree) {
    bytes += 256 + 2 * path.length;
    if (buffers.has(view.buffer)) continue;
    buffers.add(view.buffer);
    bytes += view.buffer.maxByteLength ?? view.buffer.byteLength;
  }
  check(pendingBytes + bytes <= 512 * MIB, 413);
  pendingBytes += bytes;
  pendingCount++;
  return () => {
    pendingCount--;
    pendingBytes -= bytes;
  };
}

function owner(ctx: PluginContext) {
  return JSON.stringify([library(ctx), project(ctx), ctx.sessionId]);
}

const secret =
  /authorization|cookie|token|password|passwd|secret|api[-_]?key|private[-_]?key|credential/i;
const reference = /^(?:Bearer )?\$\{[A-Za-z_][A-Za-z_0-9]*\}$/i;
/** Не отражать значения из конфигурации в ошибке или в карточке. */
function inspectValues(value: unknown, key = "", depth = 0) {
  check(depth < 64);
  if (typeof value === "string") {
    if (secret.test(key) && value) check(reference.test(value));
    check(!/PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_)[a-zA-Z0-9_-]{12,}/i.test(value));
    if (/^https?:\/\//i.test(value)) {
      const url = URL.parse(value);
      check(url && !url.username && !url.password && !url.hash);
      for (const param of url.searchParams.keys()) check(!secret.test(param));
    }
  } else if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      if (key === "args" && typeof item === "string" && item.startsWith("-")) {
        const [flag, arg] = item.split("=", 2);
        if (flag && secret.test(flag)) check(reference.test(arg ?? value[i + 1] ?? ""));
      }
      inspectValues(item, secret.test(key) ? key : "", depth + 1);
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value))
      inspectValues(v, secret.test(key) ? key : k, depth + 1);
  }
}

function register(names: Map<string, string>, path: string) {
  const parts = path.split("/");
  check(path.length <= 2048 && parts.length <= 32);
  let prefix = "";
  for (const component of parts) {
    check(
      component.length > 0 &&
        component.length <= 255 &&
        !/[<>:"|?*\\\p{Cc}\p{Cs}]/u.test(component) &&
        !/[. ]$/.test(component) &&
        !/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(component),
    );
    prefix = prefix ? `${prefix}/${component}` : component;
    const key = prefix.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
    const previous = names.get(key);
    check(previous === undefined || (prefix !== path && previous === prefix));
    check(previous !== undefined || names.size < 4096, 413);
    names.set(key, prefix === path ? "" : prefix);
  }
  return !parts.some((p) =>
    /^(?:\.git|\.ssh|\.gnupg|\.env(?:$|[.-].*)|\.?credentials?(?:$|[._-].*)|id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\..*)|.*\.(?:pem|key|p12|pfx|ppk)|\.npmrc|\.netrc)$/i.test(
      p,
    ),
  );
}
async function snapshot(tree: Tree, signal: AbortSignal, copy: boolean) {
  const files = new Map<string, Uint8Array>();
  const names = new Map<string, string>();
  const skipped: string[] = [];
  check(tree.size <= 4096, 413);
  let size = 0;
  let count = 0,
    budget = 0;
  for (const [path, bytes] of tree) {
    if (++count >= 64 || budget >= MIB) {
      await yieldLoop();
      count = budget = 0;
    }
    budget += bytes.length;
    signal.throwIfAborted();
    size += bytes.length;
    check(size <= 256 * MIB, 413);
    if (/(?:^|\/)(?:plugin\.json|\.?mcp\.json|\.app\.json|hooks\.json|skill\.md)$/i.test(path))
      check(bytes.length <= MIB, 413);
    if (!register(names, path)) {
      skipped.push(path);
      continue;
    }
    const data = copy ? new Uint8Array(bytes.length) : bytes;
    let sensitive = false;
    for (let i = 0; i < bytes.length; i += MIB) {
      if (i) await yieldLoop();
      signal.throwIfAborted();
      if (copy) data.set(bytes.subarray(i, i + MIB), i);
      const view = Buffer.from(
        data.buffer,
        data.byteOffset + Math.max(0, i - 64),
        Math.min(data.length, i + MIB) - Math.max(0, i - 64),
      );
      if (view.includes("PRIVATE KEY-----") || view.includes("PuTTY-User-Key-File-")) {
        sensitive = true;
        break;
      }
    }
    if (sensitive) {
      skipped.push(path);
      continue;
    }
    if (/\.json$/i.test(path)) {
      check(data.length <= MIB, 413);
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(data));
      } catch {
        check(false);
      }
      inspectValues(parsed);
    }
    files.set(path, data);
  }
  return { files, skipped, size, digest: await treeDigest(files, signal) };
}

export async function stage(
  ctx: PluginContext,
  input: StageInput,
  signal = new AbortController().signal,
): Promise<ImportReview> {
  signal.throwIfAborted();
  const who = owner(ctx);
  const root = project(ctx);
  const { scope, origin, replaceId, tree, recheck } = input;
  check(scope === "user" || root !== null, 403);
  const old = replaceId === undefined ? undefined : target(readIndex(ctx), root, replaceId);
  if (old) check(old.root === (scope === "project" ? root : null), 403);
  const parsed = PackageManifest.safeParse(input.manifest);
  check(parsed.success);
  const manifest = parsed.data;
  inspectValues(manifest);
  inspectValues(origin);
  // У прямого подключения сам адрес и конфигурация составляют содержимое объекта.
  const direct = tree.size === 0 && manifest.format === "mcp";
  function contents(files: Tree): Tree {
    if (!direct) return files;
    check(files.size === 0, 409);
    return new Map([["connection.json", new TextEncoder().encode(JSON.stringify(manifest.parts))]]);
  }
  check(tree.size <= 4096, 413);
  const initial = new Map(contents(tree));
  const release = reserve(initial, manifest);
  try {
    const snap = await snapshot(initial, signal, false);
    if (snap.skipped.length)
      manifest.issues = [
        ...manifest.issues.slice(0, 255),
        `Пропущены файлы ${snap.skipped.sort().join(", ")}`.slice(0, 2048),
      ];
    const now = Date.now();
    const result = ImportReview.safeParse({
      ...manifest,
      origin,
      scope,
      reviewId: randomUUID(),
      revision: old?.revision ?? snap.digest,
      expiresAt: now + ttl,
      ...(old ? { replacement: old.id } : {}),
    });
    check(result.success);
    signal.throwIfAborted();
    const review = result.data;
    const read = recheck
      ? async (signal: AbortSignal) => contents(await recheck(signal))
      : async () => {
          if (direct) check(tree.size === 0, 409);
          else
            check(
              tree.size === initial.size &&
                [...initial].every(([name, data]) => tree.get(name) === data),
              409,
            );
          return initial;
        };
    const timer = setTimeout(expire, ttl, review.reviewId);
    timer.unref();
    reviews.set(review.reviewId, {
      review,
      manifest,
      digest: snap.digest,
      timer,
      owner: who,
      drafts: input.draft ? [input.draft] : [],
      ...(input.credential ? { credential: input.credential } : {}),
      read,
      release,
    });
    return structuredClone(review);
  } catch (error) {
    release();
    throw error;
  }
}

/** Результат проверки меняет состав и аннулирует все предыдущие подтверждения. */
export async function verifyPart(
  ctx: PluginContext,
  id: string,
  scope: ImportReview["scope"],
  name: string,
  available: Capabilities,
  signal: AbortSignal,
  resolve: (
    url: string,
    oauth: boolean,
  ) => Pick<Checked, "tools" | "fingerprint" | "connectionId"> & Proof & { draft?: ProbeDraft },
) {
  const pending = reviews.get(id);
  check(
    pending &&
      pending.owner === owner(ctx) &&
      pending.review.expiresAt > Date.now() &&
      pending.review.scope === scope,
    409,
  );
  const part = pending.manifest.parts.find((p) => p.kind === "mcp" && p.name === name);
  const server = part?.server;
  check(
    part &&
      !part.issue &&
      server?.type === "http" &&
      server.url &&
      !Object.keys(server.headers ?? {}).length,
    403,
  );
  const previousId = part.connectionId;
  const url = server.url,
    oauth = !!server.oauth;
  const { tools, connectionId, fingerprint, credential, draft } = resolve(url, oauth);
  // Проверку с токеном нельзя присвоить импортированному двойнику карточки.
  check(usesToken(part) === !!credential, 403);
  const probes = [
    ...(pending.verified ?? []).filter((p) => p.name !== name),
    { name, url, oauth, tools, connectionId, fingerprint },
  ];
  check(probes.length <= 64 && JSON.stringify(probes).length < 256 * 1024, 413);
  const tree = await pending.read(signal);
  const snap = await snapshot(tree, signal, false);
  check(
    snap.digest === pending.digest &&
      reviews.get(id) === pending &&
      pending.review.expiresAt > Date.now(),
    409,
  );
  const manifest = checkDependencies(tree, pending.manifest, { ...available, probes });
  for (const p of manifest.parts) {
    if (p.kind !== "mcp") continue;
    const probe = probes.find((entry) => entry.name === p.name);
    if (probe) {
      p.connectionId = probe.connectionId;
      p.fingerprint = probe.fingerprint;
    }
  }
  const review = ImportReview.parse({ ...pending.review, ...manifest, reviewId: randomUUID() });
  clearTimeout(pending.timer);
  reviews.delete(id);
  const timer = setTimeout(expire, review.expiresAt - Date.now(), review.reviewId);
  timer.unref();
  reviews.set(review.reviewId, {
    ...pending,
    review,
    manifest,
    timer,
    verified: probes,
    drafts: [
      ...pending.drafts.filter((d) => d.connectionId !== previousId),
      ...(draft ? [draft] : []),
    ],
    ...(credential ? { credential } : {}),
  });
  return structuredClone(review);
}

/** После применения probeId годится только для отмены, повторный импорт запрещён. */
export function cancelReview(ctx: PluginContext, req: ProbeRequest, id: string) {
  const who = owner(ctx);
  for (const [key, pending] of reviews) {
    if (pending.owner !== who || pending.review.scope !== req.scope) continue;
    const match = pending.drafts.some(
      (draft) =>
        (key === id || draft.probeId === id) &&
        pending.manifest.parts.some(
          (part) =>
            part.connectionId === draft.connectionId &&
            part.name === req.name &&
            part.server?.url === req.url &&
            !!part.server.oauth === req.oauth,
        ),
    );
    if (match) {
      expire(key);
      return;
    }
  }
  check(false, 409);
}

export function selection(ctx: PluginContext, id: string, parts: string[]) {
  const pending = reviews.get(id);
  check(pending && pending.owner === owner(ctx), 409);
  if (pending.review.expiresAt <= Date.now()) {
    expire(id);
    check(false, 409);
  }
  const wanted = new Set(parts);
  check(parts.length > 0 && parts.length <= 128 && wanted.size === parts.length);
  const selected = pending.manifest.parts.filter((p) => wanted.has(partId(p)));
  check(selected.length === parts.length && new Set(selected.map(partId)).size === parts.length);
  for (const p of selected) check(p.requiresParts?.every((id) => wanted.has(id)) !== false, 409);
  for (const p of selected) check(p.kind === "skill" ? !!p.path : p.kind === "mcp" && !!p.server);
  if (selected.some(usesToken)) check(selected.length === 1 && pending.credential, 409);
  const version: Version = {
    manifest: { ...pending.manifest, parts: selected },
    origin: pending.review.origin,
    digest: pending.digest,
  };
  return { pending, version };
}

export async function commitImport(
  ctx: PluginContext,
  reviewId: string,
  parts: string[],
  signal = new AbortController().signal,
): Promise<PluginCard> {
  signal.throwIfAborted();
  const { pending, version } = selection(ctx, reviewId, parts);
  clearTimeout(pending.timer);
  reviews.delete(reviewId);
  const { review } = pending;
  try {
    return await mutate(ctx, signal, async (entries, root) => {
      const old = review.replacement
        ? target(entries, root, review.replacement, review.revision)
        : undefined;
      check(owner(ctx) === pending.owner && Date.now() < review.expiresAt, 409);
      const { files, digest } = await snapshot(await pending.read(signal), signal, true);
      check(
        digest === pending.digest && Date.now() < review.expiresAt && owner(ctx) === pending.owner,
        409,
      );
      for (const part of version.manifest.parts) {
        if (part.kind === "skill")
          check(part.path && (files.has(part.path) || files.has(`${part.path}/SKILL.md`)));
      }
      const bound = review.scope === "project" ? root : null;
      const same = (e: Entry) =>
        e.root === bound &&
        e.current.digest === digest &&
        e.current.origin === version.origin &&
        JSON.stringify({ ...e.current.manifest, issues: [] }) ===
          JSON.stringify({ ...version.manifest, issues: [] });
      const duplicate = old ? (same(old) ? old : undefined) : entries.find(same);
      const object = { tree: files, digest };
      if (duplicate) return { object, value: cardFor(duplicate, root) };
      const next: Entry = {
        id: old?.id ?? randomUUID(),
        revision: randomUUID(),
        root: bound,
        current: version,
        grants: [],
        favorite: old?.favorite ?? false,
        ...(old ? { previous: old.current } : {}),
      };
      if (old) entries.splice(entries.indexOf(old), 1, next);
      else entries.push(next);
      const part = version.manifest.parts.find(usesToken);
      const credential =
        part && pending.credential
          ? { key: tokenKey(next.id, bound, part), read: pending.credential }
          : undefined;
      const logins = pending.drafts.flatMap(({ connectionId, restore }) =>
        restore &&
        version.manifest.parts.some((p) => p.connectionId === connectionId && p.server?.oauth)
          ? [restore]
          : [],
      );
      return { object, value: cardFor(next, root), logins, ...(credential ? { credential } : {}) };
    });
  } finally {
    pending.release();
  }
}
